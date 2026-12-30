import { randomBytes } from 'node:crypto'
import { stat } from 'node:fs/promises'
import { setFlagsFromString } from 'node:v8'
import { runInNewContext } from 'node:vm'
import { gunzipSync } from 'node:zlib'
import { fromBinary } from '@bufbuild/protobuf'
import { timestampMs } from '@bufbuild/protobuf/wkt'
import type { eventWithTime } from '@rrweb/types'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { RecordingTrigger } from '../gen/common/v1/recording_pb.js'
import { UploadRecordingChunkRequestSchema } from '../gen/sdk/recordings/v1/recordings_pb.js'
import { GrpcCode, RpcError } from '../rpc.js'
import { configureUrlRedaction, getSafeLinkTarget, scrubResolvedUrl as scrubUrl } from '../utils.js'
import { type RecordedSession, type Recorder, type ReplayHost, startRecording } from './recorder.js'
import { EventType, IncrementalSource, record } from './vendor.js'

// rrweb keeps the Date.now it finds when it loads, so the clock is faked before that, and for the whole file.
vi.hoisted(() => vi.useFakeTimers())

const START = new Date('2026-12-25T10:00:00Z').getTime()

const FIRST: RecordedSession = {
  sessionId: '00000000-0000-7000-8000-000000000001',
  startTime: START - 60_000,
  distinctId: 'anon-1',
  trigger: RecordingTrigger.SHARE,
  maskAllText: false,
}
const SECOND: RecordedSession = {
  sessionId: '00000000-0000-7000-8000-000000000002',
  startTime: START,
  distinctId: 'anon-2',
  trigger: RecordingTrigger.EVENT,
  maskAllText: false,
}

let session: RecordedSession | null
let recorder: Recorder | undefined
const upload = vi.fn((_body: Uint8Array<ArrayBuffer>, _keepalive: boolean) => Promise.resolve())
const log = { debug: vi.fn(), warn: vi.fn(), error: vi.fn() }

const start = (host: Partial<ReplayHost> = {}): void => {
  recorder = startRecording({
    session: () => session,
    upload,
    scrubUrl,
    maskPageUrl: scrubUrl,
    getSafeLinkTarget,
    log,
    leaving: { bytes: 0 },
    ...host,
  })
}

const chunks = () =>
  upload.mock.calls.map(([body, keepalive]) => {
    const message = fromBinary(UploadRecordingChunkRequestSchema, body)
    const text = gunzipSync(message.data).toString()
    return { message, keepalive, text, events: JSON.parse(text) as eventWithTime[] }
  })

const isSnapshot = ([meta, snapshot]: eventWithTime[]) =>
  meta?.type === EventType.Meta && snapshot?.type === EventType.FullSnapshot

/** Mutation observers report in a microtask, which advancing the clock lets run. */
const advance = (ms = 0) => vi.advanceTimersByTimeAsync(ms)

const changePage = async (text: string): Promise<void> => {
  ;(document.querySelector('p') as HTMLElement).textContent = text
  await advance()
}

const click = async (): Promise<void> => {
  document.querySelector('button')?.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: 1, clientY: 1 }))
  await advance()
}

const hidePage = async (): Promise<void> => {
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden')
  document.dispatchEvent(new Event('visibilitychange'))
  await advance()
}

const addStyle = (css = ''): CSSStyleSheet => {
  const style = document.head.appendChild(document.createElement('style'))
  style.textContent = css
  return style.sheet as CSSStyleSheet
}

/** Makes a property fail as only that of a page's own web component can. */
const spoil = (target: object, name: string): void => {
  Object.defineProperty(target, name, {
    configurable: true,
    get: () => {
      throw new TypeError('of the page')
    },
  })
}

/** rrweb asks a marked element for its size, and gets the field of that name. */
const breakSnapshots = (): void => {
  const form = document.body.appendChild(document.createElement('form'))
  form.setAttribute('data-pug-no-capture', '')
  Object.defineProperty(form, 'getBoundingClientRect', { value: document.createElement('input') })
}

beforeEach(() => {
  vi.setSystemTime(START)
  upload.mockReset()
  session = FIRST
  document.head.replaceChildren()
  document.body.innerHTML = '<p>first</p><button>go</button>'
})

afterEach(() => {
  recorder?.stop(true)
  recorder = undefined
  vi.restoreAllMocks()
  vi.clearAllMocks()
  vi.clearAllTimers()
  history.replaceState(null, '', '/')
})

describe('startRecording', () => {
  it('uploads the page at once, as the first chunk of a stream', async () => {
    history.replaceState(null, '', '/cart?token=abc')
    start()
    await advance()

    expect(upload).toHaveBeenCalledOnce()
    const [{ message, events, keepalive }] = chunks()
    expect(isSnapshot(events)).toBe(true)
    expect(keepalive).toBe(false)
    expect(message).toMatchObject({
      sessionId: FIRST.sessionId,
      sequenceNumber: 0,
      distinctId: FIRST.distinctId,
      trigger: FIRST.trigger,
      pageUrl: 'http://localhost:3000/cart?token=redacted',
    })
    expect(message.sessionStartTime && timestampMs(message.sessionStartTime)).toBe(FIRST.startTime)
    expect(message.streamStartTime).toEqual(message.firstEventTime)
  })

  it('waits for the DOM of a page that is still loading, but not for its images', async () => {
    const readyState = vi.spyOn(document, 'readyState', 'get').mockReturnValue('loading')
    start()
    recorder?.onTrack('page_view')
    await advance()
    expect(upload).not.toHaveBeenCalled()

    readyState.mockReturnValue('interactive')
    document.dispatchEvent(new Event('DOMContentLoaded'))
    await advance()
    expect(chunks()[0].events.map(({ type }) => type)).toEqual([EventType.Meta, EventType.FullSnapshot])
  })

  it('gives the page address as the integrator masks it', async () => {
    history.replaceState(null, '', '/people/jane')
    start({ maskPageUrl: url => url.replace('jane', ':id') })
    await advance()

    const [{ message, text }] = chunks()
    expect(message.pageUrl).toBe('http://localhost:3000/people/:id')
    expect(text).not.toContain('jane')
  })

  it('cuts the page address to what the server takes', async () => {
    history.replaceState(null, '', `/?q=${'a'.repeat(3000)}`)
    start()
    await advance()

    expect(chunks()[0].message.pageUrl).toHaveLength(2048)
  })

  it('names each session it records in the debug log', async () => {
    start()
    await changePage('a')
    session = SECOND
    await changePage('b')
    await changePage('c')

    expect(log.debug.mock.calls).toEqual([
      [`Session replay is recording session ${FIRST.sessionId}.`],
      [`Session replay is recording session ${SECOND.sessionId}.`],
    ])
  })

  it('leaves out what the <head> has for others than the visitor', async () => {
    document.head.innerHTML = `<title>first</title><script>1</script><link rel="shortcut icon">
      <meta name="description"><meta property="og:title"><meta name="robots"><meta http-equiv="refresh">
      <meta name="author"><meta name="csrf-token">`
    start()
    await advance()
    document.title = 'second'
    await advance(10_000)

    expect(chunks()).toHaveLength(1)
    expect(chunks()[0].text.match(/(?<="tagName":")\w+/g)).toEqual(['html', 'head', 'title', 'body', 'p', 'button'])
  })

  it('then uploads what happens in ten-second chunks', async () => {
    start()
    await advance(1000)
    await changePage('second')
    await advance(9999)
    expect(upload).toHaveBeenCalledOnce()

    await advance(1)
    const [first, second] = chunks()
    expect(second.text).toContain('second')
    expect(second.message).toMatchObject({ streamId: first.message.streamId, sequenceNumber: 1, pageUrl: '' })
    expect(second.message.streamStartTime).toEqual(first.message.streamStartTime)

    await advance(60_000)
    expect(upload).toHaveBeenCalledTimes(2)
  })

  it('cuts a chunk early once it holds four million characters', async () => {
    start()
    await advance()
    await changePage('a'.repeat(4_000_001))

    expect(upload).toHaveBeenCalledTimes(2)

    await changePage('b')
    await changePage('c')
    expect(upload).toHaveBeenCalledTimes(2)
  })

  it('files what happened before a new session under the old one', async () => {
    start()
    await advance()
    await changePage('before')
    session = SECOND
    await changePage('after')

    const [first, old, fresh] = chunks()
    expect(old.message).toMatchObject({ sessionId: FIRST.sessionId, distinctId: FIRST.distinctId, sequenceNumber: 1 })
    expect(old.text).toContain('before')
    expect(old.text).not.toContain('after')
    expect(fresh.message).toMatchObject({
      sessionId: SECOND.sessionId,
      distinctId: SECOND.distinctId,
      trigger: SECOND.trigger,
      sequenceNumber: 0,
      pageUrl: 'http://localhost:3000/',
    })
    expect(fresh.message.streamId).not.toBe(first.message.streamId)
    expect(isSnapshot(fresh.events)).toBe(true)
    expect(fresh.text).toContain('after')

    // The snapshot shows the change already.
    await advance(10_000)
    expect(fresh.events).toHaveLength(2)
    expect(upload).toHaveBeenCalledTimes(3)
  })

  it('masks all text in the sessions that ask for it, and in no other', async () => {
    start()
    session = { ...SECOND, maskAllText: true }
    await changePage('SECRET')
    await advance(1000)
    session = FIRST
    await changePage('shown')
    await advance(1000)

    const texts = chunks().map(({ message, text }) => [message.sessionId, /first|SECRET|shown/.exec(text)?.[0]])
    expect(texts).toEqual([
      [FIRST.sessionId, 'first'],
      [SECOND.sessionId, undefined],
      [FIRST.sessionId, 'shown'],
    ])
  })

  it('begins a new session with the rule that its first event inserted', async () => {
    const sheet = addStyle('.a { color: red }')
    start()
    await advance()
    session = SECOND
    sheet.insertRule('.b { color: blue }')
    await advance()

    const fresh = chunks()[1]
    expect(fresh.message.sessionId).toBe(SECOND.sessionId)
    expect(fresh.text).toContain('.b { color: blue; }')
  })

  it('records a new session on a page where nothing happens but its first event', async () => {
    start()
    recorder?.onTrack('page_view')
    await advance()
    session = SECOND
    recorder?.onTrack('signed_in')
    recorder?.onTrack('page_view')
    await advance()

    expect(chunks().map(({ message }) => message.sessionId)).toEqual([FIRST.sessionId, SECOND.sessionId])
    for (const { events } of chunks()) {
      expect(events).toHaveLength(2)
      expect(isSnapshot(events)).toBe(true)
    }
  })

  it('keeps the distinct id that a chunk was started under', async () => {
    start()
    await advance()
    await changePage('anonymous')
    session = { ...FIRST, distinctId: 'user-7' }
    await changePage('known')
    await advance(10_000)
    await changePage('later')
    await advance(10_000)

    expect(chunks().map(({ message }) => [message.sequenceNumber, message.distinctId])).toEqual([
      [0, 'anon-1'],
      [1, 'anon-1'],
      [2, 'user-7'],
    ])
  })

  it('records nothing while there is no session, and picks the stream up again when it is back', async () => {
    start()
    await advance()
    session = null
    await changePage('unseen')
    await advance(20_000)
    expect(upload).toHaveBeenCalledOnce()

    session = FIRST
    await changePage('seen')
    const [first, second] = chunks()
    expect(second.message).toMatchObject({ streamId: first.message.streamId, sequenceNumber: 1 })
    expect(isSnapshot(second.events)).toBe(true)
    expect(upload.mock.calls.length).toBe(2)
    expect(chunks().some(({ text }) => text.includes('unseen'))).toBe(false)
  })

  it('starts with the first session when there was none yet', async () => {
    session = null
    start()
    await advance(1000)
    expect(upload).not.toHaveBeenCalled()

    session = FIRST
    await changePage('now')
    expect(isSnapshot(chunks()[0].events)).toBe(true)
  })

  it('pauses after five minutes without input, and resumes with a snapshot', async () => {
    start()
    await advance(1000)
    await click()
    await advance(5 * 60_000 + 1)
    await changePage('nobody is looking')
    await advance(20_000)
    const before = upload.mock.calls.length
    expect(chunks().some(({ text }) => text.includes('nobody'))).toBe(false)

    await click()
    const [resumed] = chunks().slice(before)
    expect(isSnapshot(resumed.events)).toBe(true)
    expect(resumed.text).toContain('nobody is looking')
    expect(resumed.message.streamId).toBe(chunks()[0].message.streamId)
  })

  it('takes no snapshot for an event that a page sends while the visitor is away', async () => {
    start()
    await advance(5 * 60_000 + 1)
    const takeFullSnapshot = vi.spyOn(record, 'takeFullSnapshot')
    session = SECOND
    recorder?.onTrack('heartbeat')
    await advance()
    expect(takeFullSnapshot).not.toHaveBeenCalled()

    await click()
    await advance()
    expect(chunks().map(({ message }) => message.sessionId)).toEqual([FIRST.sessionId, SECOND.sessionId])
  })

  it('is not still paused in the session that the next input begins', async () => {
    start()
    await advance(5 * 60_000 + 1)
    session = null
    await click() // whose session is there only once the project's settings are read
    session = SECOND
    await changePage('opened by the click')
    await advance(1000)

    const { message, text } = chunks()[1]
    expect(message.sessionId).toBe(SECOND.sessionId)
    expect(text).toContain('opened by the click')
  })

  it.each([
    ['moving the mouse', () => document.body.dispatchEvent(new MouseEvent('mousemove', { bubbles: true })), true],
    ['scrolling', () => document.dispatchEvent(new Event('scroll')), true],
    [
      'typing',
      () => {
        const field = document.querySelector('input') as HTMLInputElement
        field.value += 'a'
        field.dispatchEvent(new Event('input', { bubbles: true }))
      },
      true,
    ],
    ['a video starting over', () => document.querySelector('video')?.dispatchEvent(new Event('play')), false],
  ])('takes %s for input: %#', async (_name, act, isInput) => {
    document.body.innerHTML = '<p>first</p><input><video></video>'
    start()
    for (let minute = 0; minute < 6; minute++) {
      await advance(60_000)
      act()
      await advance(1000)
    }
    await changePage('watched')
    await advance(10_000)

    expect(chunks().some(({ text }) => text.includes('watched'))).toBe(isInput)
  })

  it.each(['visibilitychange', 'pagehide'])('sends the rest as a keepalive on %s', async type => {
    start()
    await advance()
    await changePage('last')
    if (type === 'pagehide') {
      window.dispatchEvent(new Event('pagehide'))
    } else {
      void hidePage()
    }

    // By the time the listener returns: a page that closes runs nothing more.
    expect(chunks().map(({ keepalive }) => keepalive)).toEqual([false, true])
    expect(chunks()[1].text).toContain('last')
  })

  it('counts rage and dead clicks in the chunk they happen in', async () => {
    start()
    await advance()
    await click()
    recorder?.onTrack('click')
    recorder?.onTrack('rage_click')
    recorder?.onTrack('dead_click')
    recorder?.onTrack('dead_click')
    await advance(10_000)
    await click()
    await advance(10_000)

    expect(chunks().map(({ message }) => [message.rageClickCount, message.deadClickCount])).toEqual([
      [0, 0],
      [1, 2],
      [0, 0],
    ])
  })

  it('does not carry a click over to the next session', async () => {
    start()
    await advance()
    recorder?.onTrack('rage_click')
    session = SECOND
    recorder?.onTrack('dead_click')
    await changePage('after')

    const { message } = chunks()[1]
    expect(message).toMatchObject({ sessionId: SECOND.sessionId, rageClickCount: 0, deadClickCount: 1 })
  })

  describe('stop', () => {
    it('sends what is left, then records nothing', async () => {
      start()
      await advance()
      await changePage('last')
      recorder?.stop(false)
      await changePage('gone')
      await hidePage()
      await advance(20_000)

      expect(chunks().map(({ keepalive }) => keepalive)).toEqual([false, true])
      expect(chunks()[1].text).toContain('last')
    })

    it('drops what is left when told to discard it', async () => {
      start()
      await advance()
      await changePage('last')
      recorder?.stop(true)
      recorder?.stop(false)
      await hidePage()
      await advance(20_000)

      expect(upload).toHaveBeenCalledOnce()
    })

    it.each([[[true]], [[false, true]]])('drops what waits to be sent again, stopped with %j', async calls => {
      upload.mockRejectedValue(new RpcError('down', GrpcCode.Unavailable))
      start()
      await advance()
      await changePage('last')
      for (const discard of calls) {
        recorder?.stop(discard)
      }
      const sent = upload.mock.calls.length
      await advance(120_000)

      expect(upload).toHaveBeenCalledTimes(sent)
      expect(log.warn).not.toHaveBeenCalled()
    })

    it('is done once the rest is uploaded', async () => {
      start()
      await advance()
      await changePage('last')
      let arrive = () => {}
      upload.mockReturnValueOnce(
        new Promise(resolve => {
          arrive = resolve
        }),
      )
      recorder?.stop(false)
      await advance()
      expect(recorder?.isDone()).toBe(false)

      arrive()
      await advance()
      expect(recorder?.isDone()).toBe(true)
    })

    it('lets go of the page', async () => {
      const stringify = vi.spyOn(JSON, 'stringify')
      start()
      await advance()
      const id = record.mirror.getId(document.body)
      expect(record.mirror.getNode(id)).toBe(document.body)
      recorder?.stop(false)

      expect(record.mirror.getNode(id)).toBeNull()
      const snapshots = stringify.mock.calls
        .map(([event]) => event)
        .filter(({ type }) => type === EventType.FullSnapshot)
      expect(snapshots).toHaveLength(1)
      expect(snapshots[0]).not.toHaveProperty('data')
    })

    it('puts back the DOM methods it wrapped', () => {
      const { insertRule } = CSSStyleSheet.prototype
      start()
      expect(CSSStyleSheet.prototype.insertRule).not.toBe(insertRule)

      recorder?.stop(false)
      expect(CSSStyleSheet.prototype.insertRule).toBe(insertRule)
    })

    it('does so, and says what is left behind, when it cannot remove its own listener', () => {
      const { insertRule } = CSSStyleSheet.prototype
      const { removeEventListener } = document
      vi.spyOn(document, 'removeEventListener').mockImplementation((type, ...rest) => {
        removeEventListener.call(document, type, ...rest)
        if (type === 'visibilitychange') {
          throw new TypeError('an element has that name')
        }
      })
      start()
      recorder?.stop(true)

      expect(CSSStyleSheet.prototype.insertRule).toBe(insertRule)
      expect(log.warn).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('detach'), expect.any(TypeError))
    })

    it('never starts on a page that was still loading', async () => {
      vi.spyOn(document, 'readyState', 'get').mockReturnValue('loading')
      start()
      recorder?.stop(false)
      const listen = vi.spyOn(document, 'addEventListener')
      document.dispatchEvent(new Event('DOMContentLoaded'))
      await advance()

      expect(upload).not.toHaveBeenCalled()
      expect(listen).not.toHaveBeenCalled()
    })
  })

  describe('giving up', () => {
    it.each([
      ['quietly when the server refuses', GrpcCode.FailedPrecondition, 'debug'],
      ['with a warning when the upload is at fault', GrpcCode.InvalidArgument, 'warn'],
    ] as const)('stops %s', async (_name, code, level) => {
      upload.mockRejectedValue(new RpcError('no', code))
      start()
      await advance()
      await changePage('more')
      await hidePage()
      await advance(20_000)

      expect(upload).toHaveBeenCalledOnce()
      expect(log[level]).toHaveBeenLastCalledWith(expect.stringContaining('stopped'), expect.any(RpcError))
      expect(log.debug).toHaveBeenCalledTimes(level === 'debug' ? 2 : 1) // the first says what is recorded
      expect(log.warn).toHaveBeenCalledTimes(level === 'warn' ? 1 : 0)
    })

    it('says once that uploads are failing', async () => {
      const failure = new RpcError('no storage', GrpcCode.Unavailable)
      upload.mockRejectedValue(failure)
      start()
      await advance(5000)

      expect(upload.mock.calls.length).toBeGreaterThan(1)
      expect(log.debug.mock.calls.filter(([, reason]) => reason === failure)).toHaveLength(1)
    })

    it('stops on a page too large to upload, sending none of it', async () => {
      start()
      await advance()
      await changePage(randomBytes(800_000).toString('base64'))
      await hidePage()
      expect(upload).toHaveBeenCalledTimes(2)

      await changePage(randomBytes(1_100_000).toString('base64'))
      await changePage('after')
      await hidePage()
      expect(upload).toHaveBeenCalledTimes(2)
      expect(log.warn).toHaveBeenCalledExactlyOnceWith(expect.any(String), new Error('it is too large'))
    })

    it('does not claim to record the next session once it has given up on this one', async () => {
      let isBroken = false
      start({
        maskPageUrl: url => {
          if (isBroken) {
            throw new Error('boom')
          }
          return url
        },
      })
      isBroken = true
      session = SECOND
      await changePage('next')

      expect(log.warn).toHaveBeenCalledOnce()
      expect(log.debug.mock.calls.flat().join()).not.toContain(SECOND.sessionId)
    })

    it('does not let its own failure reach the page', async () => {
      start({
        maskPageUrl: () => {
          throw new Error('boom')
        },
      })
      await changePage('fine')

      expect(upload).not.toHaveBeenCalled()
      expect(log.warn).toHaveBeenCalledExactlyOnceWith(expect.any(String), new Error('boom'))
    })

    it('does so without an error of the page as the visitor leaves', async () => {
      start()
      await advance()
      vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => {
        throw new Error('boom')
      })
      document.dispatchEvent(new Event('visibilitychange'))

      expect(log.warn).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('stopped'), new Error('boom'))
    })

    it('lets go of a page whose first snapshot it cannot redact', () => {
      const { insertRule } = CSSStyleSheet.prototype
      start({
        maskPageUrl: () => {
          throw new Error('boom')
        },
      })

      expect(log.warn).toHaveBeenCalledOnce()
      expect(CSSStyleSheet.prototype.insertRule).toBe(insertRule)
    })

    it.each(['loading', 'complete'] as const)('says so when rrweb cannot take a snapshot of a %s page', state => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      const onError = vi.fn()
      window.addEventListener('error', onError)
      const readyState = vi.spyOn(document, 'readyState', 'get').mockReturnValue(state)
      breakSnapshots()
      start()
      readyState.mockReturnValue('interactive')
      document.dispatchEvent(new Event('DOMContentLoaded'))
      window.removeEventListener('error', onError)

      expect(warn).toHaveBeenCalledOnce()
      expect(log.warn).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('stopped'), expect.any(Error))
      expect(onError).not.toHaveBeenCalled()
    })

    it('gives up when a later snapshot fails', async () => {
      start()
      await advance()
      session = SECOND
      breakSnapshots()
      await advance()
      await changePage('after')

      expect(upload).toHaveBeenCalledOnce()
      expect(log.warn).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('stopped'), expect.any(TypeError))
    })

    it('gives up quietly once uploads have not got through for too long', async () => {
      start()
      await advance()
      upload.mockImplementation(() => new Promise(() => {}))
      for (let i = 0; i < 6; i++) {
        await changePage(randomBytes(700_000).toString('base64'))
        await advance(10_000)
      }
      const sent = upload.mock.calls.length
      await changePage('after')
      await hidePage()

      expect(upload).toHaveBeenCalledTimes(sent)
      expect(log.debug).toHaveBeenLastCalledWith(
        'Session replay stopped recording this page:',
        new Error('uploads are not getting through'),
      )
      expect(log.warn).not.toHaveBeenCalled()
    })

    it('says that the end is lost when it was stopped before', async () => {
      upload.mockRejectedValue(new RpcError('no', GrpcCode.InvalidArgument))
      start()
      recorder?.stop(false)
      await advance()

      expect(log.warn).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('lost the end'), expect.any(RpcError))
    })
  })

  describe("the page's own calls", () => {
    it('are left to catch what they throw', async () => {
      const page = document.body.appendChild(document.createElement('iframe')).contentDocument as Document
      page.head.innerHTML = '<style></style>'
      const sheet = addStyle()
      start()
      await advance()

      for (const own of [sheet, page.styleSheets[0]]) {
        expect(() => own.deleteRule(99)).toThrow('99')
      }
      expect(log.debug).toHaveBeenCalledOnce() // says what is recorded
    })

    it('are carried out even when recording them fails', async () => {
      const sheet = addStyle()
      let isBroken = false
      start({
        scrubUrl: url => {
          if (isBroken) {
            throw new Error('boom')
          }
          return url
        },
      })
      await advance()
      isBroken = true
      sheet.insertRule('.a { background: url(/a.png) }')

      expect(sheet.cssRules).toHaveLength(1)
      expect(log.warn).toHaveBeenCalledExactlyOnceWith(expect.any(String), new Error('boom'))
    })

    it('do not see an error of rrweb, which a new snapshot makes up for, once a minute at most', async () => {
      const sheet = addStyle()
      start()
      await advance()
      const getId = vi.spyOn(record.mirror, 'getId')
      const missChange = async () => {
        getId.mockImplementationOnce(() => {
          throw new TypeError('rrweb')
        })
        expect(() => sheet.insertRule('.a { color: red }')).not.toThrow()
        await advance()
      }
      const snapshots = () => chunks().filter(({ events }) => isSnapshot(events)).length

      await missChange()
      expect(log.debug).toHaveBeenLastCalledWith(expect.stringContaining('missed a change'), new TypeError('rrweb'))
      expect(snapshots()).toBe(2)
      await missChange()
      await missChange()
      await advance(59_000)
      expect(snapshots()).toBe(2)
      await advance(2000)
      expect(snapshots()).toBe(3)
      await advance(120_000)
      expect(snapshots()).toBe(3)
      expect(log.warn).not.toHaveBeenCalled()
    })

    // By the patch in patches/, without which rrweb leaves these to the page.
    it('are not followed by an error of rrweb in the listener for a click', async () => {
      start()
      await advance()
      Object.defineProperty(document.querySelector('button'), 'matches', { value: 'a field of that name' })
      await click()

      expect(log.debug).toHaveBeenLastCalledWith(expect.stringContaining('missed a change'), expect.any(TypeError))
    })

    it('are not followed by an error of rrweb in what it puts off until after a stop', async () => {
      start()
      await advance()
      const button = document.querySelector('button') as HTMLElement
      button.dispatchEvent(new Event('scroll', { bubbles: true }))
      button.dispatchEvent(new Event('scroll', { bubbles: true }))
      Object.defineProperty(button, 'matches', { value: 'a field of that name' })
      recorder?.stop(false)
      await advance(1000)

      expect(log.debug).toHaveBeenLastCalledWith(expect.stringContaining('missed a change'), expect.any(TypeError))
    })

    it.each<[string, (el: Element, root: ShadowRoot, frame: Document) => void, (el: Element) => void]>([
      ['a frame that has loaded', (_el, _root, frame) => spoil(frame.body, 'attributes'), () => {}],
      [
        'a style sheet that has loaded',
        () => {
          document.head.innerHTML = '<link rel="stylesheet" href="/a.css">'
        },
        () => {
          const link = document.querySelector('link') as Element
          spoil(link, 'attributes')
          link.dispatchEvent(new Event('load'))
        },
      ],
      ['the style sheets of a web component', (_el, root) => spoil(root, 'adoptedStyleSheets'), () => {}],
      [
        'a new shadow root',
        () => {},
        () => {
          vi.spyOn(EventTarget.prototype, 'addEventListener').mockImplementationOnce(() => {
            throw new TypeError('of the page')
          })
          const root = document.body.appendChild(document.createElement('x-new')).attachShadow({ mode: 'open' })
          expect(root.mode).toBe('open')
        },
      ],
    ])(
      'do not see an error of rrweb from reading %s, for which it takes no new snapshot',
      async (_what, before, after) => {
        const el = document.body.appendChild(document.createElement('x-host'))
        const root = el.attachShadow({ mode: 'open' })
        const frame = document.body.appendChild(document.createElement('iframe'))
        before(el, root, frame.contentDocument as Document)
        start()
        await advance()
        after(el)
        await advance(150_000)
        recorder?.onTrack('page_view')
        await changePage('after')
        await hidePage()

        expect(log.debug).toHaveBeenCalledWith(
          expect.stringContaining('missed a change'),
          expect.objectContaining({ message: 'of the page' }),
        )
        expect(log.warn).not.toHaveBeenCalled()
        expect(chunks().filter(({ events }) => isSnapshot(events))).toHaveLength(1)
        expect(chunks().at(-1)?.text).toContain('after')
      },
    )
  })

  it.each<[string, (sheet: CSSStyleSheet, host: Element, root: ShadowRoot) => void]>([
    [
      'hides its shadow roots',
      (_sheet, _host, root) => {
        vi.spyOn(Element.prototype, 'shadowRoot', 'get').mockReturnValue(null)
        root.adoptedStyleSheets = [new CSSStyleSheet()]
      },
    ],
    [
      'has an element named adoptedStyleSheets',
      sheet => {
        Object.defineProperty(document, 'adoptedStyleSheets', { value: document.body, configurable: true })
        sheet.insertRule('.b { color: red }')
      },
    ],
    [
      'moves a web component whose shadowRoot fails',
      (_sheet, host) => {
        Object.defineProperty(host, 'shadowRoot', {
          get: () => {
            throw new Error('of the page')
          },
        })
        document.body.prepend(host)
      },
    ],
  ])('goes on with a page that %s', async (_name, act) => {
    const host = document.body.appendChild(document.createElement('x-host'))
    const root = host.attachShadow({ mode: 'open' })
    const sheet = new CSSStyleSheet()
    document.adoptedStyleSheets = [sheet]
    start()
    await advance()
    act(sheet, host, root)
    await advance()
    await changePage('after')
    await hidePage()
    recorder?.stop(true)
    Reflect.deleteProperty(document, 'adoptedStyleSheets')
    document.adoptedStyleSheets = []

    expect(log.warn).not.toHaveBeenCalled()
    expect(chunks().at(-1)?.text).toContain('after')
  })

  it('shows a place in full once its marker is taken off, once a minute at most', async () => {
    document.body.innerHTML = `<section data-pug-no-capture><b>SECRET</b></section>
      <x-frame><i data-pug-no-capture></i></x-frame>`
    const [section, b, frame, i] = document.querySelectorAll('section, b, x-frame, i')
    frame.attachShadow({ mode: 'open' }).innerHTML = '<div data-pug-no-capture><slot></slot></div>'
    start()
    await advance()
    const snapshots = () =>
      chunks().flatMap(({ events }) => events.filter(({ type }) => type === EventType.FullSnapshot))
    const showAgain = async (text: string) => {
      section.setAttribute('data-pug-no-capture', '')
      await advance()
      b.textContent = text
      section.removeAttribute('data-pug-no-capture')
      await advance()
    }
    i.removeAttribute('data-pug-no-capture')
    await advance()
    expect(snapshots()).toHaveLength(1)

    await showAgain('first')
    expect(snapshots()).toHaveLength(2)
    expect(JSON.stringify(snapshots()[1])).toContain('first')
    await showAgain('second')
    expect(snapshots()).toHaveLength(2)
    await advance(61_000)
    expect(snapshots()).toHaveLength(3)
    expect(JSON.stringify(snapshots()[2])).toContain('second')
    expect(
      chunks()
        .map(({ text }) => text)
        .join(),
    ).not.toContain('SECRET')
  })

  it('takes a new snapshot of a place whose marker comes to mask it only, or is taken off after that', async () => {
    document.body.innerHTML = '<section data-pug-no-capture><b>name</b></section>'
    const section = document.querySelector('section') as HTMLElement
    start()
    await advance()
    const last = () =>
      JSON.stringify(
        chunks()
          .at(-1)
          ?.events.find(({ type }) => type === EventType.FullSnapshot),
      )
    expect(last()).not.toContain('****')

    section.setAttribute('data-pug-no-capture', 'mask')
    await advance()
    expect(last()).toContain('"****"')

    section.removeAttribute('data-pug-no-capture')
    await advance(61_000)
    expect(last()).toContain('"name"')
  })

  it('lets go of the style sheets of the page once it has stopped', async () => {
    setFlagsFromString('--expose-gc')
    const collectGarbage = runInNewContext('gc') as () => void
    const adopt = () => {
      const sheet = new CSSStyleSheet()
      sheet.replaceSync('.a { color: red }')
      document.adoptedStyleSheets = [sheet]
      return new WeakRef(sheet)
    }
    const sheet = adopt()
    start()
    await advance()
    expect(chunks()[0].text).toContain('.a { color: red; }')
    recorder?.stop(false)
    document.adoptedStyleSheets = []
    await stat('.') // a WeakRef keeps its target until the running task ends, and the timers are fake
    collectGarbage()

    expect(sheet.deref()).toBeUndefined()
  })

  it('reports the style sheets of a web component again once it was moved, but not those of a new one twice', async () => {
    document.body.innerHTML = '<main></main><aside></aside>'
    const [main, aside] = document.querySelectorAll('main, aside')
    const assign = vi.spyOn(ShadowRoot.prototype, 'adoptedStyleSheets', 'set')
    const sheet = new CSSStyleSheet()
    sheet.replaceSync('.a { color: red }')
    const add = (name: string) => {
      const host = document.createElement(name)
      host.attachShadow({ mode: 'open' }).adoptedStyleSheets = [sheet]
      main.append(host)
      return host
    }
    const first = add('x-first')
    start()
    await advance()
    const second = add('x-second')
    aside.append(document.createElement('div'), first)
    await advance()
    await hidePage()

    const id = record.mirror.getId(first)
    const events = chunks().flatMap(({ events }) => events.map(({ data }) => data as Record<string, unknown>))
    const lists = events.filter(({ source }) => source === IncrementalSource.AdoptedStyleSheet)
    expect(lists.map(list => [list.id === id, list.styleIds])).toEqual([
      [true, [1]],
      [true, [1]],
      [false, [1]],
    ])
    expect(events.indexOf(lists[1])).toBeGreaterThan(events.findIndex(({ source }) => source === 0))
    expect(assign.mock.contexts.filter(root => root === second.shadowRoot)).toHaveLength(1)
  })

  it('splits a chunk that compresses to more than the server takes', async () => {
    start()
    await advance()
    const [a, b] = [randomBytes(600_000).toString('base64'), randomBytes(600_000).toString('base64')]
    await changePage(a)
    await changePage(b)
    await hidePage()

    const [, first, second] = chunks()
    expect([first.text.includes(a), second.text.includes(b)]).toEqual([true, true])
    expect([first.message.sequenceNumber, second.message.sequenceNumber]).toEqual([1, 2])
    expect(upload).toHaveBeenCalledTimes(3)
  })

  it('drops small inline images too when a snapshot would not fit otherwise', async () => {
    for (let i = 0; i < 60; i++) {
      const image = new Image()
      image.src = `data:image/png;base64,${randomBytes(20_000).toString('base64')}`
      document.body.append(image)
    }
    start()
    await advance()

    const snapshot = chunks().flatMap(({ events }) => events)[1]
    expect(snapshot.type).toBe(EventType.FullSnapshot)
    expect(JSON.stringify(snapshot).match(/data:image\/gif/g)).toHaveLength(60)
  })

  it('leaves out a large inline file, such as the preview of a photo just picked', async () => {
    start()
    await advance()
    const photo = randomBytes(30_000).toString('base64')
    document.body.append(Object.assign(new Image(), { src: `data:image/jpeg;base64,${photo}` }))
    await advance(10_000)

    expect(chunks()[1].text).toContain('data:image/gif')
    expect(chunks()[1].text).not.toContain(photo)
  })

  it('takes the earliest and the latest time in a chunk, as the clock can be set back', async () => {
    start()
    await advance(5000)
    await changePage('one')
    vi.setSystemTime(START + 1000)
    await changePage('two')
    await hidePage()

    const { message } = chunks()[1]
    expect(message.firstEventTime && timestampMs(message.firstEventTime)).toBe(START + 1000)
    expect(message.lastEventTime && timestampMs(message.lastEventTime)).toBe(START + 5000)
  })

  it('leaves out marked regions, hidden and file inputs, and what is typed', async () => {
    document.body.innerHTML = `<p>shown</p><div data-pug-no-capture><i>SECRET-marked</i></div>
      <input type="hidden" value="SECRET-hidden"><input type="file"><input id="name"><input id="card" type="password">`
    start()
    await advance()
    const file = document.querySelector('[type="file"]') as HTMLInputElement
    Object.defineProperty(file, 'value', { value: 'SECRET-file' })
    for (const field of document.querySelectorAll<HTMLInputElement>('#name, #card, [type="hidden"]')) {
      field.value = 'SECRET-typed'
    }
    for (const field of document.querySelectorAll('input')) {
      field.dispatchEvent(new Event('input', { bubbles: true }))
    }
    // Not even read: the redactor would hide it as well, but only once rrweb has gone through all of it.
    expect(record.mirror.hasNode(document.querySelector('i') as Element)).toBe(false)
    await advance()
    await hidePage()

    const text = chunks()
      .map(chunk => chunk.text)
      .join()
    expect(text).toContain('shown')
    expect(text).not.toContain('SECRET')
    const typed = chunks()
      .flatMap(({ events }) => events)
      .filter(({ type, data }) => type === EventType.IncrementalSnapshot && data.source === IncrementalSource.Input)
    expect(typed).toHaveLength(2)
  })
})

describe('what rrweb does not record by itself', () => {
  const sheetOf = (css: string): CSSStyleSheet => {
    const sheet = new CSSStyleSheet()
    sheet.replaceSync(css)
    return sheet
  }

  const changesFrom = async (source: IncrementalSource) => {
    await advance(10_000)
    return chunks()
      .flatMap(({ events }) => events)
      .filter(
        ({ type, data }) => type === EventType.IncrementalSnapshot && (data as { source: number }).source === source,
      )
      .map(({ data }) => data as unknown as Record<string, unknown>)
  }

  afterEach(() => {
    document.adoptedStyleSheets = []
  })

  it('is a style sheet that the page pushes to its list, or takes out of it again', async () => {
    start()
    await advance()
    document.adoptedStyleSheets.push(sheetOf('.pushed { color: red }'))
    await changePage('a')
    document.adoptedStyleSheets.push(sheetOf('.next { color: red }'))
    const list = [...document.adoptedStyleSheets]
    await changePage('b')
    expect([...document.adoptedStyleSheets].map(sheet => list.indexOf(sheet))).toEqual([0, 1])
    document.adoptedStyleSheets[0] = sheetOf('.other { color: red }')
    await changePage('b2')
    document.adoptedStyleSheets.length = 0
    await changePage('c')
    await changePage('d')

    const changes = await changesFrom(IncrementalSource.AdoptedStyleSheet)
    expect(changes.map(({ styleIds }) => (styleIds as number[]).length)).toEqual([1, 2, 2, 0])
    expect(new Set(changes.map(({ id }) => id))).toEqual(new Set([record.mirror.getId(document)]))
    expect(JSON.stringify(changes[2])).toContain('.other')
    expect(JSON.stringify(changes[0])).toContain('.pushed')
    expect(JSON.stringify(changes[1])).toContain('.next')
  })

  it('is not recorded twice when rrweb does see it', async () => {
    document.adoptedStyleSheets = [sheetOf('.first { color: red }')]
    start()
    await changePage('a')
    document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheetOf('.second { color: red }')]
    await changePage('b')
    document.adoptedStyleSheets.push(sheetOf('.third { color: red }'))
    session = SECOND // begins with a snapshot, after which rrweb records the list by itself
    await changePage('c')

    const changes = await changesFrom(IncrementalSource.AdoptedStyleSheet)
    expect(changes.map(({ styleIds }) => (styleIds as number[]).length)).toEqual([1, 2, 3])
  })

  it('does not end the recording in a browser without such a list', async () => {
    vi.spyOn(Document.prototype, 'adoptedStyleSheets', 'get').mockReturnValue(undefined as never)
    start()
    await changePage('a')

    expect((await changesFrom(IncrementalSource.Mutation)).length).toBe(1)
    expect(log.warn).not.toHaveBeenCalled()
  })

  it('is a style sheet pushed just before a shadow root gets its own', async () => {
    const root = (document.querySelector('p') as HTMLElement).attachShadow({ mode: 'open' })
    start()
    await advance()
    document.adoptedStyleSheets.push(sheetOf('.pushed { color: red }'))
    root.adoptedStyleSheets = [sheetOf('.inside { color: red }')]
    await advance()

    expect(JSON.stringify(await changesFrom(IncrementalSource.AdoptedStyleSheet))).toContain('.pushed')
  })

  it('is what a form reset does when a field is named elements', async () => {
    document.body.innerHTML = '<form><input></form>'
    const form = document.querySelector('form') as HTMLFormElement
    const input = document.querySelector('input') as HTMLInputElement
    Object.defineProperty(form, 'elements', { value: input }) // what the name does in a browser, but not in jsdom
    start()
    await advance()
    input.value = 'typed'
    await advance()
    form.reset()

    expect((await changesFrom(IncrementalSource.Input)).map(({ text }) => text)).toEqual(['*****', ''])
  })

  it('is what a form reset does in a frame', async () => {
    const page = document.body.appendChild(document.createElement('iframe')).contentDocument as Document
    page.body.innerHTML = '<form><input></form>'
    start()
    await advance()
    ;(page.querySelector('input') as HTMLInputElement).value = 'typed'
    await advance()
    page.querySelector('form')?.reset()

    expect((await changesFrom(IncrementalSource.Input)).map(({ text }) => text)).toEqual(['*****', ''])
  })

  it('is what a form reset does to the fields', async () => {
    document.body.innerHTML = `<form><input id="text"><input id="box" type="checkbox"><textarea></textarea>
      <select><option>a</option></select><input type="hidden" value="SECRET"></form>`
    const [text, box] = document.querySelectorAll('input')
    document.querySelector('form')?.addEventListener('reset', event => event.stopPropagation())
    start()
    await advance()
    text.value = 'typed'
    box.checked = true
    await advance()
    document.querySelector('form')?.reset()
    await advance()

    const fields = (await changesFrom(IncrementalSource.Input)).map(({ id, text: value, isChecked }) => {
      const { id: name, localName } = record.mirror.getNode(id as number) as Element
      return [name || localName, value, isChecked]
    })
    expect(fields).toEqual([
      ['text', '*****', false],
      ['box', 'on', true],
      ['text', '', false],
      ['box', 'on', false],
      ['textarea', '', false],
    ])
  })

  // Once one is ticked, rrweb says so of all others of its name, also of those in another form, which stay ticked.
  describe('is when a radio button is no longer ticked, which', () => {
    const pick = async (id: string): Promise<void> => {
      ;(document.querySelector(`#${id}`) as HTMLInputElement).click()
      await advance()
    }

    const ticksOf = async (id: string) =>
      (await changesFrom(IncrementalSource.Input))
        .filter(change => (record.mirror.getNode(change.id as number) as Element).id === id)
        .map(({ isChecked }) => isChecked)

    beforeEach(async () => {
      document.body.innerHTML = `<p></p><form><input type="radio" name="size" id="a"><input type="radio" name="size" id="b" checked></form>
        <form><input type="radio" name="size" id="c"></form>`
      start()
      await advance()
    })

    it('is recorded of one in the same form, and not of one in another', async () => {
      await pick('c')
      await pick('a')
      expect(await ticksOf('b')).toEqual([false])
      document.querySelector('form')?.reset()

      expect(await ticksOf('b')).toEqual([false, true])
      expect(await ticksOf('c')).toEqual([true])
    })

    it.each<[string, () => void]>([
      ['its form is reset', () => document.querySelectorAll('form')[1].reset()],
      [
        'a script clears it',
        () => {
          ;(document.querySelector('#c') as HTMLInputElement).checked = false
        },
      ],
    ])('is recorded of one in another form once %s', async (_name, clear) => {
      await pick('c')
      await pick('a')
      clear()
      await changePage('later')

      expect(await ticksOf('c')).toEqual([true, false])
    })

    it('is no sign that the visitor is back', async () => {
      await pick('c')
      await pick('a')
      await advance(6 * 60_000)
      upload.mockClear()
      document.querySelectorAll('form')[1].reset()
      await changePage('while away')
      await advance(10_000)

      expect(upload).not.toHaveBeenCalled()
    })

    it('is recorded even when nothing else happens before the visitor leaves', async () => {
      await pick('c')
      await pick('a')
      document.querySelectorAll('form')[1].reset()
      await advance(5000)
      await hidePage()

      expect(chunks().at(-1)?.events.at(-1)?.timestamp).toBe(Date.now())
      expect(await ticksOf('c')).toEqual([true, false])
    })
  })

  it('does not take an event of the page for a form reset', async () => {
    start()
    await advance()
    document.querySelector('p')?.dispatchEvent(new CustomEvent('reset', { bubbles: true }))
    await changePage('a')

    expect((await changesFrom(IncrementalSource.Mutation)).length).toBe(1)
    expect(log.warn).not.toHaveBeenCalled()
  })

  // Such a field says that it is ticked.
  it('leaves what is typed into a text field with a checked attribute to rrweb', async () => {
    document.body.innerHTML = '<input checked>'
    start()
    await advance()
    const input = document.querySelector('input') as HTMLInputElement
    input.value = 'four'
    input.dispatchEvent(new Event('input', { bubbles: true }))

    expect((await changesFrom(IncrementalSource.Input)).map(({ text }) => text)).toEqual(['****'])
  })

  it('is a <style> added while a file that it imports is loading', async () => {
    const add = (text: string) => {
      const style = document.head.appendChild(document.createElement('style'))
      style.textContent = text
      return style
    }
    const load = ({ sheet }: HTMLStyleElement) => {
      Object.defineProperty(sheet?.cssRules[0], 'styleSheet', { value: null })
    }
    const addWithoutSheet = (text: string) => Object.defineProperty(add(text), 'sheet', { value: null })
    start()
    await advance()
    load(add('@import "font.css";.own { color: red; }'))
    addWithoutSheet('@import "firefox.css";.own { color: red; }')
    const inserted = add('')
    inserted.sheet?.insertRule('@import "inserted.css"')
    load(inserted)
    addWithoutSheet('.forbidden-by-csp { color: red; }')
    add('')

    const [{ adds }] = (await changesFrom(IncrementalSource.Mutation)) as {
      adds: { node: { attributes?: object } }[]
    }[]
    expect(adds.flatMap(({ node }) => node.attributes ?? []).reverse()).toEqual([
      { _cssText: '@import url("http://localhost:3000/font.css");.own { color: red; }' },
      { _cssText: '@import "http://localhost:3000/firefox.css";.own { color: red; }' },
      { _cssText: '@import url("http://localhost:3000/inserted.css");' },
      {},
      {}, // or the player would drop the text that the page puts into it later
    ])
  })

  describe('is what a <link> loses, which', () => {
    const css = '.hero { background: var(--photo); background-size: cover; }'
    let link: HTMLLinkElement
    let load: () => void
    let fail: () => void

    beforeEach(() => {
      const request = new Promise((resolve, reject) => {
        load = () => resolve(new Response(css))
        fail = () => reject(new TypeError('Failed to fetch'))
      })
      vi.stubGlobal('fetch', () => request)
      link = document.head.appendChild(document.createElement('link'))
      link.href = 'https://a.test/app.css'
      link.media = 'print'
      const sheet = sheetOf(css)
      Object.defineProperty(sheet, 'href', { value: link.href })
      Object.defineProperty(link, 'sheet', { value: sheet })
      Object.defineProperty(document, 'styleSheets', { value: [sheet], configurable: true })
    })

    afterEach(() => {
      Reflect.deleteProperty(document, 'styleSheets')
      vi.unstubAllGlobals()
    })

    it('is uploaded as soon as its file is there', async () => {
      start()
      await advance()
      expect(chunks()[0].text).not.toContain('var(--photo)')
      await advance(1000)
      load()
      await advance()

      expect(upload).toHaveBeenCalledTimes(2)
      expect(chunks()[1].text).toContain('background: var(--photo)')
      expect(chunks()[1].events[0].timestamp).toBe(Date.now())
    })

    it('is uploaded with the media that the page has set meanwhile', async () => {
      start()
      await advance()
      link.media = 'all'
      await advance()
      load()
      await advance()

      expect(chunks()[2].events.map(({ data }) => data)).toEqual([
        expect.objectContaining({
          attributes: [{ id: record.mirror.getId(link), attributes: { _cssText: css, media: 'all' } }],
        }),
      ])
    })

    // The player leaves one empty that gets its CSS in an attribute.
    it('is uploaded as the text of a <style> that imports the file', async () => {
      const style = document.head.appendChild(document.createElement('style'))
      style.textContent = '@import "https://a.test/app.css";.own { color: red; }'
      Object.defineProperty(style.sheet?.cssRules[0], 'styleSheet', { value: link.sheet })
      link.remove()
      start()
      await advance()
      load()
      await advance()

      expect(chunks()[1].events.map(({ data }) => data)).toEqual([
        expect.objectContaining({
          attributes: [],
          texts: [{ id: record.mirror.getId(style.firstChild), value: `${css}.own { color: red; }` }],
        }),
      ])
    })

    it('does not hold up what the visitor does before leaving', async () => {
      start()
      await advance()
      upload.mockReturnValue(new Promise(() => {}))
      await changePage('before')
      load()
      await advance()
      await changePage('after')
      await hidePage()

      const kept = chunks().filter(({ keepalive }) => keepalive)
      expect(kept.map(({ text }) => text.match(/before|after|--photo/g))).toEqual([['before'], ['after']])
    })

    it('does not take along the clicks to count, as it can get lost', async () => {
      start()
      await advance()
      recorder?.onTrack('rage_click')
      recorder?.onTrack('dead_click')
      load()
      await advance()
      await changePage('after')
      await hidePage()

      expect(chunks().map(({ message }) => [message.rageClickCount, message.deadClickCount])).toEqual([
        [0, 0],
        [0, 0],
        [1, 1],
      ])
    })

    it('ends the recording, not in an error of the page, when it cannot be recorded', async () => {
      start()
      await advance()
      vi.spyOn(record.mirror, 'getId').mockImplementationOnce(() => {
        throw new Error('boom')
      })
      load()
      await advance()

      expect(log.warn).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('stopped'), new Error('boom'))
    })

    it('stays lost when its file cannot be loaded, which only a debug log tells', async () => {
      start()
      await advance()
      fail()
      await advance(10_000)

      expect(upload).toHaveBeenCalledOnce()
      expect(log.debug).toHaveBeenCalledWith(expect.stringContaining('could not record'), expect.any(TypeError))
      expect(log.warn).not.toHaveBeenCalled()
    })

    it('goes to the session that began while the file was loading', async () => {
      start()
      await advance()
      session = SECOND
      await changePage('a')
      load()
      await advance()

      const { message, events } = chunks()[2]
      expect(message.sessionId).toBe(SECOND.sessionId)
      expect(events.map(({ data }) => data)).toEqual([
        expect.objectContaining({
          attributes: [{ id: record.mirror.getId(link), attributes: { _cssText: css, media: 'print' } }],
        }),
      ])
    })

    it.each<[string, () => void]>([
      ['the recording is stopped', () => recorder?.stop(true)],
      ['the page takes the <link> out', () => link.remove()],
    ])('is not recorded when %s first', async (_name, change) => {
      start()
      await advance()
      change()
      load()
      await advance(10_000)

      for (const { text } of chunks()) {
        expect(text).not.toContain('var(--photo)')
      }
      expect(log.warn).not.toHaveBeenCalled()
    })
  })

  describe('is another file that a <link> is given, which', () => {
    const DARK = '.dark { color: blue; }'
    let link: HTMLLinkElement

    const addLink = (href: string): HTMLLinkElement => {
      const added = document.head.appendChild(document.createElement('link'))
      added.rel = 'stylesheet'
      added.href = href
      return added
    }

    const show = (css: string | null, on = link): void => {
      const sheet = css === null ? null : Object.defineProperty(sheetOf(css), 'href', { value: on.href })
      Object.defineProperty(on, 'sheet', { value: sheet, configurable: true })
      Object.defineProperty(document, 'styleSheets', { value: sheet ? [sheet] : [], configurable: true })
    }

    const uploadedCss = async () =>
      (await changesFrom(IncrementalSource.Mutation))
        .flatMap(({ attributes }) => attributes as { id: number; attributes: Record<string, unknown> }[])
        .filter(({ attributes }) => '_cssText' in attributes)

    beforeEach(async () => {
      link = addLink('https://a.test/light.css')
      show('.light { color: red; }')
      start()
      await advance()
      expect(chunks()[0].text).toContain('.light')
    })

    afterEach(() => {
      Reflect.deleteProperty(document, 'styleSheets')
    })

    // With an empty title, or the player would go on showing the style sheet that it has shown first.
    it('is uploaded once it has loaded, though no event tells', async () => {
      link.href = 'https://a.test/dark.css'
      link.title = 'dark'
      await advance(3000)
      show(DARK)

      expect(await uploadedCss()).toEqual([
        { id: record.mirror.getId(link), attributes: { _cssText: DARK, media: '', title: '' } },
      ])
    })

    // As when the visitor changes the theme. While the file loads, Firefox gives no sheet at all.
    it('is uploaded when the page switches it minutes later, after a blank', async () => {
      await advance(120_000)
      link.href = 'https://a.test/dark.css'
      show(null)
      await advance(1000)
      show(DARK)

      expect((await uploadedCss()).map(({ attributes }) => attributes._cssText)).toEqual([' ', DARK])
    })

    it('is left out when it is too large to upload, and the recording goes on', async () => {
      link.href = 'https://a.test/dark.css'
      show(`.dark { content: "${randomBytes(1_100_000).toString('base64')}"; }`)
      await advance(1000)
      await changePage('after')

      expect(await uploadedCss()).toEqual([])
      expect(chunks().at(-1)?.text).toContain('after')
      expect(log.debug).toHaveBeenCalledWith(expect.stringContaining('could not record'), new Error('it is too large'))
      expect(log.warn).not.toHaveBeenCalled()
    })

    it('is uploaded as blank when the page switches it off', async () => {
      link.setAttribute('disabled', '')
      show(null)

      expect((await uploadedCss()).map(({ attributes }) => attributes._cssText)).toEqual([' '])
    })

    it('is not uploaded again when rrweb has noticed it', async () => {
      const added = addLink('https://a.test/added.css')
      await advance()
      for (const css of ['.added { color: red; }', DARK]) {
        added.href = `https://a.test/${css.length}.css`
        show(css, added)
        added.dispatchEvent(new Event('load'))
        await advance(1000)
      }

      // Ours would have a media and a title.
      expect((await uploadedCss()).map(({ attributes }) => attributes)).toEqual([
        { _cssText: '.added { color: red; }' },
        { _cssText: DARK },
      ])
    })

    it('is followed in a snapshot that is taken while it loads', async () => {
      session = SECOND
      link.href = 'https://a.test/dark.css'
      await advance()
      const [, snapshot] = chunks()
      expect(snapshot.message.sessionId).toBe(SECOND.sessionId)
      expect(snapshot.text).toContain('.light')
      show(DARK)

      expect((await uploadedCss()).map(({ attributes }) => attributes._cssText)).toEqual([DARK])
    })

    it('is not uploaded after a stop', async () => {
      link.href = 'https://a.test/dark.css'
      await advance()
      recorder?.stop(false)
      upload.mockClear()
      show(DARK)
      await advance(60_000)

      expect(upload).not.toHaveBeenCalled()
    })
  })
})

describe('the recorder as the second file it is on the CDN', () => {
  it("redacts by the SDK's settings, not by those of its own copy of the modules", async () => {
    vi.resetModules()
    const copy = await import('./recorder.js')
    configureUrlRedaction(['voucher'])
    history.replaceState(null, '', '/?voucher=SECRET-page')
    document.body.innerHTML = '<p>shown</p><img src="/a.png?voucher=SECRET-image">'
    recorder = copy.startRecording({
      session: () => session,
      upload,
      scrubUrl,
      maskPageUrl: scrubUrl,
      getSafeLinkTarget,
      log,
      leaving: { bytes: 0 },
    })
    await advance()
    configureUrlRedaction(undefined)

    const [{ message, text }] = chunks()
    expect(message.pageUrl).toBe('http://localhost:3000/?voucher=redacted')
    expect(text).toContain('shown')
    expect(text).not.toContain('SECRET')
  })
})
