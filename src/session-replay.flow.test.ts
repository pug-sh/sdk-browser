import { gunzipSync } from 'node:zlib'
import { create, fromBinary, toBinary } from '@bufbuild/protobuf'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { RecordingTrigger } from './gen/common/v1/recording_pb.js'
import { BatchCreateRequestSchema, BatchCreateResponseSchema } from './gen/sdk/events/v1/events_pb.js'
import { UploadRecordingChunkRequestSchema } from './gen/sdk/recordings/v1/recordings_pb.js'
import { destroy, init, reset, setTrackingConsent, track } from './pug.js'
import { currentSession, rotate } from './session.js'

// From init() to the network, with nothing of the SDK's replaced. rrweb keeps the Date.now it finds when it loads.
vi.hoisted(() => vi.useFakeTimers())

let settings: object
let isDown: boolean
let isSlow: boolean
const uploads: {
  sessionId: string
  distinctId: string
  trigger: number
  pageUrl: string
  keepalive: boolean
  text: string
}[] = []
const events: { sessionId: string; distinctId: string }[] = []

const fetchMock = vi.fn(async (input: string | Request, { body, keepalive = false }: RequestInit = {}) => {
  const url = typeof input === 'string' ? input : input.url
  if (url.includes('GetRecordingSettings')) {
    return new Response(JSON.stringify(settings))
  }
  if (url.includes('UploadRecordingChunk')) {
    const chunk = fromBinary(UploadRecordingChunkRequestSchema, body as Uint8Array)
    const { sessionId, distinctId, trigger, pageUrl } = chunk
    uploads.push({ sessionId, distinctId, trigger, pageUrl, keepalive, text: gunzipSync(chunk.data).toString() })
    if (isSlow) {
      return new Promise<Response>(() => {})
    }
    return isDown ? new Response('{"code":"unavailable"}', { status: 503 }) : new Response()
  }
  const batch = fromBinary(BatchCreateRequestSchema, body as Uint8Array)
  events.push(...batch.events)
  const answer = create(BatchCreateResponseSchema, { accepted: batch.events.length })
  return new Response(toBinary(BatchCreateResponseSchema, answer) as BodyInit, {
    headers: { 'content-type': 'application/proto' },
  })
})

const advance = (ms = 0) => vi.advanceTimersByTimeAsync(ms)

/** The recorder is loaded with a real import(), which no clock advances. */
const settle = async (): Promise<void> => {
  for (let i = 0; i < 10; i++) {
    await advance()
    await vi.dynamicImportSettled()
  }
}

const changePage = async (text: string): Promise<void> => {
  ;(document.querySelector('p') as HTMLElement).textContent = text
  await advance()
}

const isInHalf = () => Number.parseInt(`${currentSession()?.sessionId}`.slice(-8), 16) < 2 ** 31
const rotateUntil = (inHalf: boolean): void => {
  do {
    rotate()
  } while (isInHalf() !== inHalf)
}

const start = (options: Partial<Parameters<typeof init>[1]> = {}): void => {
  init('p', {
    apiKey: 'k',
    endpoint: 'https://api.example.com',
    autoCapture: false,
    trackingConsent: 'granted',
    sessionReplay: true,
    ...options,
  })
}

beforeEach(() => {
  settings = { enabled: true, share: 1, maskAllText: false }
  isDown = false
  isSlow = false
  uploads.length = 0
  events.length = 0
  vi.stubGlobal('fetch', fetchMock)
  document.body.innerHTML = '<p>first</p>'
})

afterEach(() => {
  setTrackingConsent('denied')
  destroy()
  localStorage.clear()
  vi.clearAllTimers()
  vi.unstubAllGlobals()
})

describe('session replay, from init() to the network', () => {
  it('files a recording under the ids that its events carry', async () => {
    start()
    track('page_view')
    await settle()
    await advance(10_000)

    expect(events).toHaveLength(1)
    const { sessionId, distinctId } = events[0]
    expect(uploads).toEqual([expect.objectContaining({ sessionId, distinctId, trigger: RecordingTrigger.SHARE })])
    expect(uploads[0].text).toContain('first')
  })

  it("follows the SDK's redactUrlParams and the project's masking", async () => {
    settings = { enabled: true, share: 1, maskAllText: true }
    document.body.innerHTML = '<p>SECRET-text</p><img src="https://e.com/a.png?ref=SECRET-ref">'
    start({ redactUrlParams: ['ref'] })
    track('page_view')
    await settle()

    expect(uploads[0].text).toContain('?ref=redacted')
    expect(uploads[0].text).not.toContain('SECRET')
  })

  it('masks the address of the page, and of the links on it, with maskUrl', async () => {
    history.replaceState(null, '', '/people/SECRET-page?ref=SECRET-ref')
    document.body.innerHTML = '<p>first</p><a href="/people/SECRET-link">next</a>'
    start({
      redactUrlParams: ['ref'],
      sessionReplay: { maskUrl: url => url.replace(/people\/[^?]+/, 'people/:id') },
    })
    track('page_view')
    await settle()
    history.replaceState(null, '', '/')

    expect(uploads[0].pageUrl).toBe('http://localhost:3000/people/:id?ref=redacted')
    expect(uploads[0].text).toContain('"href":"http://localhost:3000/people/:id"')
    expect(uploads[0].text).not.toContain('SECRET')
  })

  it('records nothing when maskUrl throws, and goes on tracking', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    start({
      sessionReplay: {
        maskUrl: url => {
          throw new TypeError(`SECRET ${url}`)
        },
      },
    })
    track('page_view')
    await settle()
    await changePage('later')
    track('click')
    await advance(10_000)
    const warnings = warn.mock.calls.map(args => args.map(String).join(' '))
    warn.mockRestore()

    expect(uploads).toEqual([])
    expect(events).toHaveLength(2)
    expect(warnings).toEqual([expect.stringContaining('sessionReplay.maskUrl threw a TypeError')])
    expect(warnings[0]).not.toContain('SECRET')
  })

  it('records nothing more of the page once maskUrl has failed, even if it would work again', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    settings = { enabled: true, share: 0, triggers: { eventNames: ['checkout'] }, maskAllText: false }
    let isBroken = true
    start({
      sessionReplay: {
        maskUrl: url => {
          if (isBroken) {
            throw new TypeError('not yet')
          }
          return url
        },
      },
    })
    track('checkout')
    await settle()
    isBroken = false
    rotate()
    track('page_view') // of a session that is not recorded
    await settle()
    track('checkout')
    await settle()

    expect(warn).toHaveBeenCalledOnce()
    warn.mockRestore()
    expect(uploads).toEqual([])
  })

  it('still uploads what an earlier session recorded while maskUrl worked', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    settings = { enabled: true, share: 0, triggers: { eventNames: ['checkout'] }, maskAllText: false }
    let isBroken = false
    start({ sessionReplay: { maskUrl: () => (isBroken ? (undefined as never) : 'masked') } })
    const sessions = []
    isDown = true
    for (const isLast of [false, true]) {
      isBroken = isLast
      track('checkout')
      await settle()
      sessions.push(currentSession()?.sessionId)
      rotate()
      track('page_view') // of a session that is not recorded
      await settle()
    }
    isDown = false
    uploads.length = 0
    await advance(60_000)

    expect(warn).toHaveBeenCalledOnce()
    warn.mockRestore()
    expect(uploads).toEqual([expect.objectContaining({ sessionId: sessions[0], pageUrl: 'masked' })])
  })

  it.each(['denied', 'cookieless'] as const)('sends nothing of any session once consent is %s', async consent => {
    settings = { enabled: true, share: 0.5, maskAllText: false }
    start()
    rotateUntil(true)
    track('page_view')
    await settle()
    isDown = true
    await changePage('SECRET')
    await advance(10_000)
    expect(uploads).toHaveLength(2)

    // This session is not recorded, but the last one still waits to be sent again.
    rotateUntil(false)
    track('page_view')
    await settle()
    const sent = uploads.length
    setTrackingConsent(consent)
    isDown = false
    await advance(10 * 60_000)

    expect(uploads).toHaveLength(sent)
  })

  it.each([
    ['replay off, then denied', { sessionReplay: false }, 'denied'],
    ['dryRun, then denied', { dryRun: true }, 'denied'],
    ['consent denied', { trackingConsent: 'denied' }, undefined],
    ['the default consent', { trackingConsent: undefined }, undefined],
  ] as const)(
    'sends nothing of before a destroy() once init() is called again with %s',
    async (_name, options, consent) => {
      start()
      track('page_view')
      await settle()
      isDown = true
      await changePage('SECRET')
      await advance(10_000)
      destroy()
      start(options)
      if (consent) {
        setTrackingConsent(consent)
      }
      const sent = uploads.length
      isDown = false
      await advance(10 * 60_000)

      expect(uploads).toHaveLength(sent)
    },
  )

  it.each([
    ['setTrackingConsent()', () => setTrackingConsent('denied')],
    [
      'an init() without consent after a destroy()',
      () => {
        destroy()
        start({ trackingConsent: 'denied', sessionReplay: false })
      },
    ],
  ])('cuts off an upload under way on %s', async (_name, withdraw) => {
    start()
    track('page_view')
    await settle()
    isSlow = true
    await changePage('SECRET')
    await advance(10_000)
    const request = fetchMock.mock.lastCall?.[1]
    expect(uploads).toHaveLength(2)
    expect(request?.signal?.aborted).toBe(false)

    withdraw()
    expect(request?.signal?.aborted).toBe(true)
  })

  it('records nothing of a session until an event has carried it', async () => {
    start()
    track('page_view')
    await settle()
    reset()
    await changePage('SECRET')
    await advance(10_000)
    expect(uploads).toHaveLength(1)

    await changePage('next visitor')
    track('page_view')
    await settle()
    await changePage('and what they do')
    await advance(10_000)
    const { sessionId, distinctId } = events[1]
    expect(sessionId).not.toBe(events[0].sessionId)
    expect(uploads[1]).toMatchObject({ sessionId, distinctId, text: expect.stringContaining('next visitor') })
    expect(uploads[2]).toMatchObject({ sessionId, distinctId, text: expect.stringContaining('and what they do') })
    expect(uploads.some(({ text }) => text.includes('SECRET'))).toBe(false)
  })

  it('does not record the next visitor when `beforeSend` resets on the event that asked for it', async () => {
    settings = { enabled: true, share: 0, triggers: { eventNames: ['signed_out'] }, maskAllText: false }
    start({
      beforeSend: event => {
        if (event.kind === 'signed_out') {
          reset()
        }
      },
    })
    track('signed_out')
    await settle()
    track('page_view')
    await settle()
    await changePage('next visitor')
    await advance(10_000)

    expect(uploads).toEqual([])
  })

  it('does not record the visitor after the one whose event asked for it', async () => {
    settings = { enabled: true, share: 0, triggers: { eventNames: ['signed_out'] }, maskAllText: false }
    start()
    track('page_view')
    await settle()
    track('signed_out')
    reset()
    await settle()
    track('page_view')
    await changePage('next visitor')
    await settle()

    expect(uploads).toEqual([])
  })

  it('records the next page in the same tab too, once an event has asked for the session', async () => {
    settings = { enabled: true, share: 0, triggers: { eventNames: ['asked_for_help'] }, maskAllText: false }
    start()
    track('asked_for_help')
    await settle()
    window.dispatchEvent(new Event('pagehide'))
    destroy()
    await settle()
    uploads.length = 0

    document.body.innerHTML = '<p>second</p>'
    start()
    track('page_view')
    await settle()

    const { sessionId } = events[0]
    expect(uploads).toEqual([
      expect.objectContaining({ sessionId, trigger: RecordingTrigger.EVENT, text: expect.stringContaining('second') }),
    ])
  })

  it('sends the last of it when the SDK is destroyed, and nothing after', async () => {
    start()
    track('page_view')
    await settle()
    await changePage('last')
    destroy()
    await settle()
    await changePage('after')
    await advance(60_000)

    expect(uploads.map(({ keepalive }) => keepalive)).toEqual([false, true])
    expect(uploads[1].text).toContain('last')
  })
})
