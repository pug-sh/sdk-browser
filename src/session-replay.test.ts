import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DENIED, GRANTED } from './consent-gate.test-utils.js'
import { createEndpoints } from './endpoints.js'
import { RecordingTrigger } from './gen/common/v1/recording_pb.js'
import { log } from './logger.js'
import type { Recorder, ReplayHost } from './replay/recorder.js'
import { configureSession, currentSession, destroySession, resetIdentity, resolveSessionId, rotate } from './session.js'
import { createSessionReplay, discardStoppedRecordings, type SessionReplay } from './session-replay.js'
import type { GrantedGate } from './tracking-consent.js'
import { getSafeLinkTarget, scrubResolvedUrl } from './utils.js'

const recorder = vi.hoisted(
  () => ({ onTrack: vi.fn(), stop: vi.fn(), isDone: vi.fn(() => false) }) satisfies Record<keyof Recorder, unknown>,
)
const startRecording = vi.hoisted(() => vi.fn((_host: ReplayHost) => recorder))
const loadRecorder = vi.hoisted(() => vi.fn(async () => ({ startRecording })))
vi.mock('./replay/load.js', () => ({ loadRecorder }))
const resolveDistinctId = vi.hoisted(() => vi.fn(() => 'anon-1'))
vi.mock('./profile.js', () => ({ resolveDistinctId }))

const ENDPOINT = createEndpoints('https://api.example.com/')
const ON = { enabled: true, share: 1, maskAllText: false }

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status })
const fetchMock = vi.fn((..._args: Parameters<typeof fetch>) => Promise.resolve(json(ON)))
const answer = (settings: object) => fetchMock.mockImplementation(async () => json(settings))

const fail = () => {
  throw new Error('of the page')
}

let replay: SessionReplay

/** What `track()` does for an event with full consent. */
const track = async (kind = 'page_view'): Promise<void> => {
  await replay.onTrack(kind, resolveSessionId())
}

const host = (): ReplayHost => startRecording.mock.calls[0][0]

beforeEach(() => {
  vi.useFakeTimers()
  vi.stubGlobal('fetch', fetchMock)
  answer(ON)
  configureSession('p', undefined, undefined, GRANTED)
  replay = createSessionReplay(ENDPOINT, 'key', GRANTED)
})

afterEach(() => {
  replay.stop(true) // forgets the recorders stopped before
  destroySession()
  localStorage.clear()
  vi.clearAllMocks()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

describe('createSessionReplay', () => {
  it('requires the consent gate', () => {
    expect(() => createSessionReplay(ENDPOINT, 'key', undefined as unknown as GrantedGate)).toThrow(
      new TypeError('createSessionReplay requires the isGranted consent gate'),
    )
  })

  it('asks for nothing before the first event', () => {
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('reads the settings once in a session, with a GET that carries the key', async () => {
    await track()
    await track('click')

    expect(fetchMock).toHaveBeenCalledOnce()
    const [url, init] = fetchMock.mock.calls[0]
    expect(url).toBe(
      'https://api.example.com/sdk.recordings.v1.RecordingsService/GetRecordingSettings?connect=v1&encoding=json&message=%7B%7D',
    )
    expect(init?.method ?? 'GET').toBe('GET')
    expect(init?.headers).toMatchObject({ 'x-api-key': 'key' })
  })

  describe('on a page still open in the next session', () => {
    it('follows a change of the settings to mask all text', async () => {
      await track()
      expect(host().session()?.maskAllText).toBe(false)
      answer({ ...ON, maskAllText: true })
      await track()
      expect(host().session()?.maskAllText).toBe(false)

      rotate()
      await track()
      expect(host().session()).toMatchObject({ sessionId: currentSession()?.sessionId, maskAllText: true })
      expect(startRecording).toHaveBeenCalledOnce()
    })

    it('stops once replay is off for the project', async () => {
      await track()
      answer({ enabled: false })
      rotate()
      await track()

      expect(recorder.stop).toHaveBeenCalledExactlyOnceWith(false)
      expect(startRecording).toHaveBeenCalledOnce()
    })

    it.each([
      ['rotate()', rotate],
      ['resetIdentity()', resetIdentity],
    ])('records nothing between %s and the event that carries it', async (_name, end) => {
      await track()
      end()
      expect(currentSession()).not.toBeNull()
      expect(host().session()).toBeNull()

      await track()
      expect(host().session()?.sessionId).toBe(currentSession()?.sessionId)
    })
  })

  it('records the session that events carry', async () => {
    await track()

    expect(startRecording).toHaveBeenCalledOnce()
    expect(host().session()).toMatchObject({
      sessionId: resolveSessionId(),
      startTime: currentSession()?.startTime,
      distinctId: 'anon-1',
      trigger: RecordingTrigger.SHARE,
    })
    await track('click')
    expect(startRecording).toHaveBeenCalledOnce()
    expect(recorder.onTrack.mock.calls).toEqual([['page_view'], ['click']])
  })

  it.each([
    [{ enabled: false }, 'when replay is off for the project'],
    [{ enabled: true }, 'without a share or a trigger'],
    [{ enabled: true, share: 0, triggers: { rageClicked: true } }, 'before a trigger'],
  ])('downloads no recorder %s', async settings => {
    answer(settings)
    await track()
    await track('dead_click')

    expect(loadRecorder).not.toHaveBeenCalled()
  })

  it('picks the given share of sessions, the same way on every page', async () => {
    answer({ ...ON, share: 0.25 })
    let picked = 0
    for (let i = 0; i < 400; i++) {
      rotate()
      startRecording.mockClear()
      for (const _page of [1, 2]) {
        replay = createSessionReplay(ENDPOINT, 'key', GRANTED)
        await track()
      }
      const pages = startRecording.mock.calls.length
      expect([0, 2]).toContain(pages)
      picked += pages / 2
    }

    // A hundred expected; the bounds are more than four standard deviations away.
    expect(picked).toBeGreaterThan(60)
    expect(picked).toBeLessThan(140)
  })

  describe('triggers', () => {
    const triggers = { rageClicked: true, deadClicked: true, eventNames: ['checkout'] }

    it.each([
      ['rage_click', RecordingTrigger.RAGE_CLICK],
      ['dead_click', RecordingTrigger.DEAD_CLICK],
      ['checkout', RecordingTrigger.EVENT],
    ])('starts on %s', async (kind, trigger) => {
      answer({ ...ON, share: 0, triggers })
      await track()
      expect(startRecording).not.toHaveBeenCalled()

      await track(kind)
      expect(host().session()?.trigger).toBe(trigger)
      expect(recorder.onTrack.mock.calls).toEqual([[kind]])
    })

    it.each([
      ['rage_click', { deadClicked: true }],
      ['dead_click', { rageClicked: true }],
      ['checkout', { eventNames: ['signup'] }],
    ])('does not start on %s in a project that did not ask for it', async (kind, only) => {
      answer({ ...ON, share: 0, triggers: only })
      await track(kind)

      expect(loadRecorder).not.toHaveBeenCalled()
    })

    it('does not record the next visitor when a reset() follows the event', async () => {
      answer({ ...ON, share: 0, triggers })
      await track()
      const tracked = track('checkout')
      resetIdentity()
      await tracked

      expect(currentSession()?.replayTrigger).toBeUndefined()
      expect(loadRecorder).not.toHaveBeenCalled()
    })

    it('does not record the next visitor when `beforeSend` resets on the event', async () => {
      answer({ ...ON, share: 0, triggers })
      const sent = resolveSessionId()
      resetIdentity()
      await replay.onTrack('checkout', sent)

      expect(currentSession()?.replayTrigger).toBeUndefined()
      expect(loadRecorder).not.toHaveBeenCalled()
    })

    it('goes on recording the session on its next page, but not the next session', async () => {
      answer({ ...ON, share: 0, triggers })
      await track('checkout')

      startRecording.mockClear()
      replay = createSessionReplay(ENDPOINT, 'key', GRANTED)
      await track()
      expect(host().session()?.trigger).toBe(RecordingTrigger.EVENT)

      rotate()
      expect(host().session()).toBeNull()
      await track()
      expect(recorder.stop).toHaveBeenCalledExactlyOnceWith(false)
    })

    it('leaves a session the share picked as it is', async () => {
      answer({ ...ON, triggers })
      await track('checkout')

      expect(host().session()?.trigger).toBe(RecordingTrigger.SHARE)
      expect(currentSession()?.replayTrigger).toBeUndefined()
    })
  })

  it('does not count an event in the session that a reset() began after it', async () => {
    await track()
    const tracked = track('rage_click')
    resetIdentity()
    await tracked

    expect(recorder.onTrack.mock.calls).toEqual([['page_view']])
  })

  it('does not start on an event whose session ended while the recorder was loading', async () => {
    let arrive = (): void => {}
    loadRecorder.mockImplementationOnce(async () => {
      await new Promise<void>(resolve => {
        arrive = resolve
      })
      return { startRecording }
    })
    const tracked = track('rage_click')
    await vi.advanceTimersByTimeAsync(0)
    expect(loadRecorder).toHaveBeenCalledOnce()
    resetIdentity()
    resolveSessionId()
    arrive()
    await tracked
    expect(startRecording).not.toHaveBeenCalled()

    await track()
    expect(recorder.onTrack.mock.calls).toEqual([['page_view']])
  })

  it('has no session to record once consent is gone, and looks up no id, which would store one', async () => {
    let granted = true
    replay = createSessionReplay(ENDPOINT, 'key', (() => granted) as typeof GRANTED)
    await track()
    expect(host().session()).not.toBeNull()

    granted = false
    resolveDistinctId.mockClear()
    expect(host().session()).toBeNull()
    expect(resolveDistinctId).not.toHaveBeenCalled()
  })

  it('does not take a page that a proxy answers with for a success', async () => {
    await track()
    fetchMock.mockResolvedValueOnce(new Response('<html>', { headers: { 'content-type': 'text/html' } }))

    await expect(host().upload(new Uint8Array(1), false)).rejects.toThrow('text/html')
  })

  it('uploads nothing once consent is gone', async () => {
    let granted = true
    replay = createSessionReplay(ENDPOINT, 'key', (() => granted) as typeof GRANTED)
    await track()
    granted = false
    fetchMock.mockClear()

    await expect(host().upload(new Uint8Array(1), false)).rejects.toThrow('consent was withdrawn')
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('has all recorders share the limit on what is sent as the page closes', async () => {
    await track()
    replay.destroy()
    replay = createSessionReplay(ENDPOINT, 'key', GRANTED)
    await track()

    const [first, second] = startRecording.mock.calls.map(([{ leaving }]) => leaving)
    expect(first).toEqual({ bytes: 0 })
    expect(second).toBe(first)
  })

  it("hands the recorder the SDK's own redaction and log", async () => {
    await track()

    expect(host()).toMatchObject({ scrubUrl: scrubResolvedUrl, getSafeLinkTarget, log })
  })

  describe('the address of a page', () => {
    const PAGE = 'https://a.test/people/jane?token=abc'
    const withMask = async (maskUrl: unknown) => {
      replay = createSessionReplay(ENDPOINT, 'key', GRANTED, maskUrl as (url: string) => string)
      await track()
      return host().maskPageUrl
    }

    it('has its sensitive params redacted', async () => {
      expect((await withMask(undefined))(PAGE)).toBe('https://a.test/people/jane?token=redacted')
    })

    it('goes through maskUrl after that', async () => {
      const maskUrl = vi.fn((url: string) => url.replace('jane', ':id'))

      expect((await withMask(maskUrl))(PAGE)).toBe('https://a.test/people/:id?token=redacted')
      expect(maskUrl).toHaveBeenCalledExactlyOnceWith('https://a.test/people/jane?token=redacted')
    })

    it('can be left out', async () => {
      expect((await withMask(() => ''))(PAGE)).toBe('')
    })

    it('ends the recording when maskUrl fails, without repeating it', async () => {
      const maskPageUrl = await withMask((url: string) => {
        throw new RangeError(`cannot mask ${url}`)
      })

      expect(() => maskPageUrl(PAGE)).toThrow(new Error('sessionReplay.maskUrl threw a RangeError'))
    })

    it.each([undefined, null, 7, Promise.resolve('a')])('ends it when maskUrl returns %s', async value => {
      const maskPageUrl = await withMask(() => value)

      expect(() => maskPageUrl(PAGE)).toThrow(new Error('sessionReplay.maskUrl did not return a string'))
    })

    it('ends it when maskUrl is async, and keeps its error from the page', async () => {
      const onUnhandled = vi.fn()
      process.on('unhandledRejection', onUnhandled)
      const maskPageUrl = await withMask(async (url: string) => {
        throw new RangeError(`cannot mask ${url}`)
      })

      expect(() => maskPageUrl(PAGE)).toThrow(new Error('sessionReplay.maskUrl did not return a string'))
      await vi.advanceTimersByTimeAsync(0)
      process.off('unhandledRejection', onUnhandled)
      expect(onUnhandled).not.toHaveBeenCalled()
    })

    it.each<[string, () => void]>([
      ['throws', fail],
      ['returns nothing', () => {}],
    ])('has nothing recorded any more once maskUrl %s, until the next init()', async (_name, maskUrl) => {
      answer({ ...ON, share: 0, triggers: { eventNames: ['checkout'] } })
      const recordAgain = async () => {
        startRecording.mockClear()
        rotate()
        await track() // of a session that is not recorded, which lets go of the recorder
        await track('checkout')
        replay.stop(true) // as when consent is withdrawn
        await track('checkout')
        return startRecording.mock.calls.length
      }
      replay = createSessionReplay(ENDPOINT, 'key', GRANTED, maskUrl as (url: string) => string)
      await track('checkout')
      const { maskPageUrl } = host()
      expect(await recordAgain()).toBe(2)

      expect(() => maskPageUrl(PAGE)).toThrow()
      expect(await recordAgain()).toBe(0)
      expect(currentSession()?.replayTrigger).toBe(RecordingTrigger.EVENT) // for the session's next page

      replay = createSessionReplay(ENDPOINT, 'key', GRANTED, maskUrl as (url: string) => string)
      expect(await recordAgain()).toBe(2)
    })
  })

  it('does not start when consent went away while the recorder was loading', async () => {
    let granted = true
    replay = createSessionReplay(ENDPOINT, 'key', (() => granted) as typeof GRANTED)
    loadRecorder.mockImplementationOnce(async () => {
      granted = false
      return { startRecording }
    })
    await track()

    expect(startRecording).not.toHaveBeenCalled()
  })

  it('never records without consent', async () => {
    replay = createSessionReplay(ENDPOINT, 'key', DENIED)
    await track()

    expect(loadRecorder).not.toHaveBeenCalled()
  })

  it.each([undefined, null])('masks all text when the settings do not say (%s)', async maskAllText => {
    answer({ ...ON, maskAllText })
    await track()

    expect(host().session()?.maskAllText).toBe(true)
  })

  it('uploads with the key, as a keepalive when asked', async () => {
    await track()
    const body = new Uint8Array([1, 2])
    fetchMock.mockImplementation(async () => new Response())
    await host().upload(body, true)

    const [url, init] = fetchMock.mock.calls[1]
    expect(url).toBe('https://api.example.com/sdk.recordings.v1.RecordingsService/UploadRecordingChunk')
    expect(init).toMatchObject({ method: 'POST', body, keepalive: true })
    expect(init?.headers).toMatchObject({ 'x-api-key': 'key', 'content-type': 'application/proto' })
  })

  it('uploads to the second address what gets no answer at the first, but nothing withdrawn meanwhile', async () => {
    const endpoints = createEndpoints('https://data.example.com', 'https://api.example.com')
    replay = createSessionReplay(endpoints, 'key', GRANTED)
    fetchMock.mockImplementation(async () => Response.json(ON))
    await track()
    fetchMock.mockClear()
    const ok = () => Promise.resolve(new Response(null, { headers: { 'content-type': 'application/proto' } }))
    const fail = () => Promise.reject(new TypeError('Failed to fetch'))
    const { upload } = host()

    fetchMock.mockImplementationOnce(fail).mockImplementationOnce(ok)
    await upload(new Uint8Array([7]), false)
    const [first, second] = fetchMock.mock.calls
    expect([first[0], second[0]]).toEqual([
      'https://data.example.com/sdk.recordings.v1.RecordingsService/UploadRecordingChunk',
      'https://api.example.com/sdk.recordings.v1.RecordingsService/UploadRecordingChunk?fallback=1',
    ])
    expect(second[1]?.body).toBe(first[1]?.body)

    fetchMock.mockClear()
    fetchMock.mockImplementation(async (_url, init) => {
      discardStoppedRecordings()
      init?.signal?.throwIfAborted()
      return ok()
    })
    await expect(upload(new Uint8Array([7]), false)).rejects.toMatchObject({ name: 'AbortError' })
    expect(fetchMock).toHaveBeenCalledOnce()
  })

  it('gives an upload half a minute, since a chunk can be a megabyte', async () => {
    await track()
    fetchMock.mockImplementation(
      (_url, init) =>
        new Promise((resolve, reject) => {
          setTimeout(() => resolve(new Response()), 29_000)
          init?.signal?.addEventListener('abort', () => reject(init.signal?.reason))
        }),
    )
    const uploaded = expect(host().upload(new Uint8Array(1), false)).resolves.toBeUndefined()
    await vi.advanceTimersByTimeAsync(29_000)
    await uploaded
  })

  it('stops, and starts a new recorder when told of another event', async () => {
    await track()
    replay.stop(true)
    expect(recorder.stop).toHaveBeenCalledExactlyOnceWith(true)

    await track()
    expect(startRecording).toHaveBeenCalledTimes(2)
    expect(loadRecorder).toHaveBeenCalledOnce()
  })

  describe('withdrawn consent', () => {
    it('reaches a recorder stopped earlier, whose last chunks may not be uploaded yet', async () => {
      answer({ ...ON, share: 0, triggers: { eventNames: ['checkout'] } })
      await track('checkout')
      resetIdentity()
      await track()
      expect(recorder.stop.mock.calls).toEqual([[false]])

      replay.stop(true)
      expect(recorder.stop.mock.calls).toEqual([[false], [true]])
      replay.stop(true)
      expect(recorder.stop).toHaveBeenCalledTimes(2)
    })

    it('reaches it after destroy() and another init() too', async () => {
      await track()
      replay.destroy()
      replay = createSessionReplay(ENDPOINT, 'key', GRANTED)
      replay.stop(true)

      expect(recorder.stop.mock.calls).toEqual([[false], [true]])
    })

    it('does not reach one that had uploaded everything when the next was stopped', async () => {
      const recorders = [true, false, true].map(isDone => ({ ...recorder, stop: vi.fn(), isDone: () => isDone }))
      for (const each of recorders) {
        startRecording.mockReturnValueOnce(each)
        await track()
        replay.destroy()
        replay = createSessionReplay(ENDPOINT, 'key', GRANTED)
      }
      discardStoppedRecordings()

      expect(recorders.map(({ stop }) => stop.mock.calls)).toEqual([[[false]], [[false], [true]], [[false], [true]]])
    })

    it.each([
      ['on the page', () => replay.stop(true)],
      [
        'after a destroy(), which alone lets it finish',
        () => {
          replay.destroy()
          expect(fetchMock.mock.lastCall?.[1]?.signal?.aborted).toBe(false)
          discardStoppedRecordings()
        },
      ],
    ])('cuts off an upload under way when withdrawn %s, but not a later one', async (_name, withdraw) => {
      await track()
      const { upload } = host()
      fetchMock.mockImplementation(
        (_url, init) =>
          new Promise((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => reject(init.signal?.reason))
          }),
      )
      const uploaded = expect(upload(new Uint8Array(1), false)).rejects.toMatchObject({ name: 'AbortError' })
      withdraw()
      await uploaded

      void upload(new Uint8Array(1), false).catch(() => {})
      expect(fetchMock.mock.lastCall?.[1]?.signal?.aborted).toBe(false)
    })
  })

  it('stays stopped once destroyed', async () => {
    await track()
    replay.destroy()
    expect(recorder.stop).toHaveBeenCalledExactlyOnceWith(false)
    expect(host().session()).toBeNull()

    await track()
    expect(startRecording).toHaveBeenCalledOnce()
  })

  describe('says why nothing is recorded, at debug level', () => {
    const debug = vi.fn()
    beforeEach(() => {
      debug.mockClear()
      vi.spyOn(log, 'debug').mockImplementation(debug)
    })

    it('without consent', () => {
      createSessionReplay(ENDPOINT, 'key', GRANTED)
      expect(debug).not.toHaveBeenCalled()

      createSessionReplay(ENDPOINT, 'key', DENIED)
      expect(debug).toHaveBeenCalledExactlyOnceWith("Session replay is waiting for 'granted' consent.")
    })

    it('when it is off for the project', async () => {
      answer({ enabled: false })
      await track()
      await track('click')

      expect(debug).toHaveBeenCalledExactlyOnceWith('Session replay is off for this project.')
    })

    it('once for each session left out', async () => {
      answer({ ...ON, share: 0 })
      await track()
      await track('click')
      expect(debug).toHaveBeenCalledExactlyOnceWith(expect.stringContaining(`leaves out session ${resolveSessionId()}`))

      rotate()
      await track()
      expect(debug).toHaveBeenCalledTimes(2)
      expect(debug).toHaveBeenLastCalledWith(expect.stringContaining(`leaves out session ${resolveSessionId()}`))
    })

    it('but blames nothing on the share once consent is gone', async () => {
      let granted = true
      answer({ ...ON, share: 0 })
      replay = createSessionReplay(ENDPOINT, 'key', (() => granted) as typeof GRANTED)
      const tracked = track()
      granted = false
      await tracked

      expect(debug).not.toHaveBeenCalled()
    })
  })

  describe('failures', () => {
    it('reads the settings again a minute after they could not be reached', async () => {
      const warn = vi.spyOn(log, 'warn').mockImplementation(() => {})
      fetchMock.mockRejectedValueOnce(new TypeError('Failed to fetch'))
      await track()
      await vi.advanceTimersByTimeAsync(59_999)
      await track()
      expect(fetchMock).toHaveBeenCalledOnce()

      await vi.advanceTimersByTimeAsync(1)
      await track()
      expect(startRecording).toHaveBeenCalledOnce()
      expect(warn).not.toHaveBeenCalled()
    })

    it('does not read those of the next session twice because the last ones failed', async () => {
      fetchMock.mockRejectedValueOnce(new TypeError('Failed to fetch'))
      await track()
      rotate()
      await track()
      await vi.advanceTimersByTimeAsync(60_000)
      await track()

      expect(fetchMock).toHaveBeenCalledTimes(2)
    })

    it.each([
      ['a server without replay', () => json({ code: 'unimplemented' }, 404)],
      ['an answer that is not JSON', () => new Response('<html>')],
    ])('warns once about %s, and stays off', async (_name, response) => {
      const warn = vi.spyOn(log, 'warn').mockImplementation(() => {})
      fetchMock.mockImplementation(async () => response())
      await track()
      await vi.advanceTimersByTimeAsync(120_000)
      await track()

      expect(fetchMock).toHaveBeenCalledOnce()
      expect(warn).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('Session replay is off'), expect.any(Error))
      expect(loadRecorder).not.toHaveBeenCalled()
    })

    it('warns once when the recorder cannot be loaded', async () => {
      const warn = vi.spyOn(log, 'warn').mockImplementation(() => {})
      loadRecorder.mockRejectedValueOnce(new Error('blocked'))
      await track()
      await track('click')

      expect(loadRecorder).toHaveBeenCalledOnce()
      expect(warn).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('could not be loaded'), new Error('blocked'))
    })
  })
})
