import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createHello } from './hello.js'
import { log } from './logger.js'
import { SDK_VERSION } from './version.js'

// A release that needs sdk.events.v1 minor 4, so "server behind" reads as in the spec's examples.
vi.mock('./protocol.generated.js', () => ({ REQUIRES: { 'sdk.events.v1': 4, 'sdk.profiles.v1': 1 } }))

const ENDPOINT = 'https://api.example.com'
const EVENTS = 'sdk.events.v1'
const PROFILES = 'sdk.profiles.v1'
const KEEP_EVENTS =
  'They are kept (up to 1000; cookieless ones only until the page closes) and sent once the server is upgraded.'
const KEEP_IDENTIFY = 'The latest identify is kept and sent once the server is upgraded.'

type Entry = { name: string; minor?: number; status?: string; sunsetDate?: string }
const served = (name: string, minor: number): Entry => ({ name, minor, status: 'PACKAGE_STATUS_SERVED' })

const respond = (status: number, body: unknown, contentType = 'application/json') => ({
  ok: status >= 200 && status < 300,
  status,
  headers: new Headers({ 'content-type': contentType }),
  json: async () => (typeof body === 'string' ? JSON.parse(body) : body),
})
const answer = (...packages: Entry[]) => respond(200, { packages })
const allServed = () => answer(served(EVENTS, 4), served(PROFILES, 1))
const offline = () => new TypeError('Failed to fetch')

let fetchMock: ReturnType<typeof vi.fn>
let errorSpy: ReturnType<typeof vi.spyOn>
let warnSpy: ReturnType<typeof vi.spyOn>
let infoSpy: ReturnType<typeof vi.spyOn>

const create = () => createHello(ENDPOINT, () => 1000)
const answered = async (response: unknown) => {
  fetchMock.mockResolvedValueOnce(response)
  const hello = create()
  await hello.ready()
  return hello
}
const asked = (call: number) => {
  const [url, init] = fetchMock.mock.calls[call]
  return { url: new URL(url), init }
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.spyOn(Math, 'random').mockReturnValue(0.5)
  fetchMock = vi.fn()
  vi.stubGlobal('fetch', fetchMock)
  errorSpy = vi.spyOn(log, 'error').mockImplementation(() => {})
  warnSpy = vi.spyOn(log, 'warn').mockImplementation(() => {})
  infoSpy = vi.spyOn(log, 'info').mockImplementation(() => {})
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('the request', () => {
  it('asks Hello with a GET carrying the SDK, its version and REQUIRES, through the HTTP cache', async () => {
    await answered(allServed())

    const { url, init } = asked(0)
    expect(`${url.origin}${url.pathname}`).toBe(`${ENDPOINT}/public.protocol.v1.ProtocolService/CheckCompatibility`)
    expect(JSON.parse(url.searchParams.get('message') ?? '')).toEqual({
      sdk: 'sdk-browser',
      sdkVersion: SDK_VERSION,
      requiredMinors: { 'sdk.events.v1': 4, 'sdk.profiles.v1': 1 },
    })
    expect(init.cache).toBe('default')
  })

  it('asks once however often start() is called', async () => {
    fetchMock.mockResolvedValue(allServed())
    const hello = create()

    hello.start()
    hello.start()
    await hello.ready()

    expect(fetchMock).toHaveBeenCalledOnce()
  })
})

describe('the decision', () => {
  it('runs a package served at the needed minor or later', async () => {
    const hello = await answered(answer(served(EVENTS, 5), served(PROFILES, 1)))

    expect(hello.may(EVENTS)).toBe(true)
    expect(hello.may(PROFILES)).toBe(true)
    expect(errorSpy).not.toHaveBeenCalled()
  })

  it('runs a deprecated package and warns once, naming its sunset', async () => {
    const hello = await answered(
      answer(
        { name: EVENTS, minor: 4, status: 'PACKAGE_STATUS_DEPRECATED', sunsetDate: '2027-06-01' },
        served(PROFILES, 1),
      ),
    )

    expect(hello.may(EVENTS)).toBe(true)
    expect(hello.may(EVENTS)).toBe(true)
    expect(warnSpy).toHaveBeenCalledExactlyOnceWith(
      'pug releases from 2027-06-01 may stop serving sdk.events.v1; upgrade sdk-browser. https://compat.pugs.dev/#sdk.events.v1',
    )
  })

  it('warns about a deprecated package without a sunset without naming a date', async () => {
    const hello = await answered(
      answer({ name: EVENTS, minor: 4, status: 'PACKAGE_STATUS_DEPRECATED' }, served(PROFILES, 1)),
    )

    hello.may(EVENTS)

    expect(warnSpy).toHaveBeenCalledExactlyOnceWith(
      'this server has deprecated sdk.events.v1; upgrade sdk-browser. https://compat.pugs.dev/#sdk.events.v1',
    )
  })

  it('holds a package served below the needed minor', async () => {
    const hello = await answered(answer(served(EVENTS, 3), served(PROFILES, 1)))

    expect(hello.may(EVENTS)).toBe(false)
    expect(errorSpy).toHaveBeenCalledExactlyOnceWith(
      `holding events: this server serves sdk.events.v1 minor 3, and sdk-browser ${SDK_VERSION} needs minor 4 or later. ${KEEP_EVENTS} https://compat.pugs.dev/#sdk-browser`,
    )
  })

  it('holds a package the server does not list', async () => {
    const hello = await answered(answer(served(PROFILES, 1)))

    expect(hello.may(EVENTS)).toBe(false)
    expect(errorSpy).toHaveBeenCalledExactlyOnceWith(
      `holding events: this server doesn't serve sdk.events.v1 yet, and sdk-browser ${SDK_VERSION} needs minor 4 or later. ${KEEP_EVENTS} https://compat.pugs.dev/#sdk-browser`,
    )
  })

  it('holds identify with its own keep sentence', async () => {
    const hello = await answered(answer(served(EVENTS, 4)))

    expect(hello.may(PROFILES)).toBe(false)
    expect(errorSpy).toHaveBeenCalledExactlyOnceWith(
      `holding identify: this server doesn't serve sdk.profiles.v1 yet, and sdk-browser ${SDK_VERSION} needs minor 1 or later. ${KEEP_IDENTIFY} https://compat.pugs.dev/#sdk-browser`,
    )
  })

  it('holds a package the server has turned off', async () => {
    const hello = await answered(
      answer({ name: EVENTS, minor: 4, status: 'PACKAGE_STATUS_DISABLED' }, served(PROFILES, 1)),
    )

    expect(hello.may(EVENTS)).toBe(false)
    expect(errorSpy).toHaveBeenCalledExactlyOnceWith(
      'holding events: this server has sdk.events.v1 turned off. https://compat.pugs.dev/#sdk.events.v1',
    )
  })

  it('holds a package the server no longer serves', async () => {
    const hello = await answered(
      answer({ name: EVENTS, minor: 4, status: 'PACKAGE_STATUS_REMOVED' }, served(PROFILES, 1)),
    )

    expect(hello.may(EVENTS)).toBe(false)
    expect(errorSpy).toHaveBeenCalledExactlyOnceWith(
      `holding events: this server no longer serves sdk.events.v1; upgrade sdk-browser past ${SDK_VERSION}. https://compat.pugs.dev/#sdk.events.v1`,
    )
  })

  it.each([['PACKAGE_STATUS_SOMETHING_NEW'], ['PACKAGE_STATUS_UNSPECIFIED'], [undefined]])(
    'holds a package whose status it does not know (%s)',
    async status => {
      const hello = await answered(answer({ name: EVENTS, minor: 4, status }, served(PROFILES, 1)))

      expect(hello.may(EVENTS)).toBe(false)
      expect(errorSpy).toHaveBeenCalledExactlyOnceWith(
        `holding events: this server marks sdk.events.v1 with a status sdk-browser ${SDK_VERSION} doesn't know; upgrade sdk-browser. https://compat.pugs.dev/#sdk.events.v1`,
      )
    },
  )

  it('a readable 404 holds as older than CheckCompatibility', async () => {
    const hello = await answered(respond(404, '404 page not found', 'text/plain'))

    expect(hello.may(EVENTS)).toBe(false)
    expect(hello.mayBeacon(EVENTS)).toBe(false)
    expect(errorSpy).toHaveBeenCalledExactlyOnceWith(
      `holding events: this server doesn't answer CheckCompatibility, so it is older than sdk-browser ${SDK_VERSION} supports. ${KEEP_EVENTS} https://compat.pugs.dev/#sdk-browser`,
    )
  })
})

describe('the messages', () => {
  it('logs a hold again only when its text changes', async () => {
    const hello = await answered(answer(served(EVENTS, 3), served(PROFILES, 1)))
    hello.may(EVENTS)
    hello.may(EVENTS)

    fetchMock.mockResolvedValueOnce(answer(served(EVENTS, 3), served(PROFILES, 1)))
    await hello.recheck()
    hello.may(EVENTS)
    expect(errorSpy).toHaveBeenCalledOnce()

    fetchMock.mockResolvedValueOnce(
      answer({ name: EVENTS, minor: 4, status: 'PACKAGE_STATUS_DISABLED' }, served(PROFILES, 1)),
    )
    await hello.recheck()
    expect(errorSpy).toHaveBeenCalledTimes(2)
    expect(errorSpy).toHaveBeenLastCalledWith(
      'holding events: this server has sdk.events.v1 turned off. https://compat.pugs.dev/#sdk.events.v1',
    )
  })

  it('says nothing about an operation that never ran', async () => {
    const hello = await answered(answer(served(EVENTS, 4)))

    hello.may(EVENTS)

    expect(errorSpy).not.toHaveBeenCalled()
  })

  it('logs one info line when a hold ends', async () => {
    const hello = await answered(answer(served(EVENTS, 3), served(PROFILES, 1)))
    hello.may(EVENTS)

    fetchMock.mockResolvedValueOnce(answer(served(EVENTS, 4), served(PROFILES, 1)))
    await hello.recheck()
    hello.may(EVENTS)

    expect(infoSpy).toHaveBeenCalledExactlyOnceWith('the server now serves sdk.events.v1 minor 4; sending held events.')
    expect(hello.may(EVENTS)).toBe(true)
  })
})

describe('failures', () => {
  it('holds with the beacon closed after a failure with no answer', async () => {
    const hello = await answered(Promise.reject(offline()))

    expect(hello.may(EVENTS)).toBe(false)
    expect(hello.mayBeacon(EVENTS)).toBe(false)
  })

  it('opens the beacon while the first ask is in flight, then follows the answer', async () => {
    fetchMock.mockReturnValueOnce(new Promise(() => {}))
    const inFlight = create()
    inFlight.start()
    expect(inFlight.may(EVENTS)).toBe(false)
    expect(inFlight.mayBeacon(EVENTS)).toBe(true)

    const holding = await answered(answer(served(EVENTS, 3), served(PROFILES, 1)))
    expect(holding.mayBeacon(EVENTS)).toBe(false)
    const running = await answered(allServed())
    expect(running.mayBeacon(EVENTS)).toBe(true)
  })

  it('logs unreachable only from the third failure in a row, and once', async () => {
    fetchMock.mockRejectedValue(offline())
    const hello = create()
    hello.may(EVENTS)
    await hello.ready()
    await vi.advanceTimersByTimeAsync(5000)
    expect(errorSpy).not.toHaveBeenCalled()

    await vi.advanceTimersByTimeAsync(10_000)
    await vi.advanceTimersByTimeAsync(20_000)

    expect(fetchMock).toHaveBeenCalledTimes(4)
    expect(errorSpy).toHaveBeenCalledExactlyOnceWith(
      `holding events: no answer from https://api.example.com; the server is unreachable or older than sdk-browser ${SDK_VERSION} supports. Retrying. https://compat.pugs.dev/#sdk-browser`,
    )
  })

  it('retries a failure at 5 s doubling to 5 min, past the cache', async () => {
    fetchMock.mockRejectedValue(offline())
    const hello = create()
    await hello.ready()

    for (const [index, delay] of [5000, 10_000, 20_000, 40_000, 80_000, 160_000, 300_000, 300_000].entries()) {
      await vi.advanceTimersByTimeAsync(delay - 1)
      expect(fetchMock).toHaveBeenCalledTimes(index + 1)
      await vi.advanceTimersByTimeAsync(1)
      expect(fetchMock).toHaveBeenCalledTimes(index + 2)
      expect(asked(index + 1).init.cache).toBe('no-cache')
    }
  })

  it.each([
    [0, 4000],
    [1, 6000],
  ])('jitters a retry by up to 20%% either way (random %d: %d ms)', async (random, delay) => {
    vi.mocked(Math.random).mockReturnValue(random)
    fetchMock.mockRejectedValue(offline())
    await create().ready()

    await vi.advanceTimersByTimeAsync(delay - 1)
    expect(fetchMock).toHaveBeenCalledOnce()
    await vi.advanceTimersByTimeAsync(1)
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('a 2xx HTML body is a failure, not an answer', async () => {
    const hello = await answered(respond(200, '<html>captive portal</html>', 'text/html'))

    expect(hello.may(EVENTS)).toBe(false)
    expect(hello.mayBeacon(EVENTS)).toBe(false)
    fetchMock.mockResolvedValueOnce(allServed())
    await vi.advanceTimersByTimeAsync(5000)
    expect(hello.may(EVENTS)).toBe(true)
  })

  it('a JSON 2xx that is not an answer is a failure', async () => {
    const hello = await answered(respond(200, { error: 'not found' }))

    expect(hello.may(EVENTS)).toBe(false)
    expect(hello.mayBeacon(EVENTS)).toBe(false)
    expect(errorSpy).not.toHaveBeenCalled()
  })

  it('keeps the last answer when a refresh fails', async () => {
    const hello = await answered(allServed())
    fetchMock.mockRejectedValueOnce(offline())

    await hello.recheck()

    expect(hello.may(EVENTS)).toBe(true)
    expect(errorSpy).not.toHaveBeenCalled()
  })
})

describe('timing', () => {
  it.each([
    [0, 240_000],
    [1, 360_000],
  ])('rechecks a hold every 5 min, jittered, past the cache (random %d: %d ms)', async (random, delay) => {
    vi.mocked(Math.random).mockReturnValue(random)
    await answered(answer(served(EVENTS, 3), served(PROFILES, 1)))
    fetchMock.mockResolvedValue(answer(served(EVENTS, 3), served(PROFILES, 1)))

    await vi.advanceTimersByTimeAsync(delay - 1)
    expect(fetchMock).toHaveBeenCalledOnce()
    await vi.advanceTimersByTimeAsync(1)
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(asked(1).init.cache).toBe('no-cache')
  })

  it('asks nothing more while every package may run', async () => {
    await answered(allServed())

    await vi.advanceTimersByTimeAsync(2 * 60 * 60_000)

    expect(fetchMock).toHaveBeenCalledOnce()
  })

  it('may() re-asks in the background once the answer is over an hour old', async () => {
    const hello = await answered(allServed())
    fetchMock.mockResolvedValue(allServed())

    await vi.advanceTimersByTimeAsync(60 * 60_000 - 1)
    hello.may(EVENTS)
    expect(fetchMock).toHaveBeenCalledOnce()

    await vi.advanceTimersByTimeAsync(1)
    expect(hello.may(EVENTS)).toBe(true)
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(asked(1).init.cache).toBe('no-cache')
  })

  it('recheck() asks again past the cache, sharing an ask in flight', async () => {
    const hello = await answered(allServed())
    fetchMock.mockResolvedValue(allServed())

    // Each caller learns that the shared ask brought a fresh answer.
    await expect(Promise.all([hello.recheck(), hello.recheck()])).resolves.toEqual([true, true])

    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(asked(1).init.cache).toBe('no-cache')
  })

  it('recheck() reports whether it brought a fresh answer', async () => {
    const hello = await answered(allServed())

    fetchMock.mockResolvedValueOnce(allServed())
    await expect(hello.recheck()).resolves.toBe(true)
    // A failed re-ask keeps the last answer, which it does not make fresh.
    fetchMock.mockRejectedValueOnce(offline())
    await expect(hello.recheck()).resolves.toBe(false)
    expect(hello.may(EVENTS)).toBe(true)
    // No Hello at all is an answer.
    fetchMock.mockResolvedValueOnce(respond(404, '404 page not found', 'text/plain'))
    await expect(hello.recheck()).resolves.toBe(true)
    expect(hello.may(EVENTS)).toBe(false)
  })

  it('ready() starts the first ask and settles once it has failed', async () => {
    fetchMock.mockRejectedValueOnce(offline())

    await create().ready()

    expect(fetchMock).toHaveBeenCalledOnce()
  })

  it('calls onChange after every settled ask', async () => {
    fetchMock.mockResolvedValueOnce(allServed())
    const hello = create()
    const changed = vi.fn()
    hello.onChange(changed)

    await hello.ready()
    expect(changed).toHaveBeenCalledOnce()
    fetchMock.mockRejectedValueOnce(offline())
    await hello.recheck()
    expect(changed).toHaveBeenCalledTimes(2)
  })
})

describe('pause()', () => {
  it('stops the hold rechecks until start(), which asks again at once past the cache', async () => {
    const hello = await answered(answer(served(EVENTS, 3), served(PROFILES, 1)))
    fetchMock.mockResolvedValue(allServed())

    hello.pause()
    await vi.advanceTimersByTimeAsync(60 * 60_000)
    expect(fetchMock).toHaveBeenCalledOnce()

    hello.start()
    await vi.advanceTimersByTimeAsync(0)
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(asked(1).init.cache).toBe('no-cache')
    expect(hello.may(EVENTS)).toBe(true)
  })

  it('start() after pause() brings the hold rechecks back', async () => {
    const holding = () => answer(served(EVENTS, 3), served(PROFILES, 1))
    const hello = await answered(holding())
    fetchMock.mockResolvedValue(holding())

    hello.pause()
    hello.start()
    await vi.advanceTimersByTimeAsync(0)
    expect(fetchMock).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(300_000)

    expect(fetchMock).toHaveBeenCalledTimes(3)
  })

  it('stops the failure retries', async () => {
    fetchMock.mockRejectedValue(offline())
    const hello = create()
    await hello.ready()

    hello.pause()
    await vi.advanceTimersByTimeAsync(60 * 60_000)

    expect(fetchMock).toHaveBeenCalledOnce()
  })

  it('schedules nothing after an ask that was in flight when it paused', async () => {
    let deliver: (response: unknown) => void = () => {}
    fetchMock.mockReturnValueOnce(
      new Promise(resolve => {
        deliver = resolve
      }),
    )
    const hello = create()
    hello.start()

    hello.pause()
    deliver(answer(served(EVENTS, 3), served(PROFILES, 1)))
    await vi.advanceTimersByTimeAsync(60 * 60_000)

    expect(fetchMock).toHaveBeenCalledOnce()
  })

  it('keeps may() from re-asking an hour-old answer', async () => {
    const hello = await answered(allServed())

    hello.pause()
    await vi.advanceTimersByTimeAsync(60 * 60_000)

    expect(hello.may(EVENTS)).toBe(true)
    expect(fetchMock).toHaveBeenCalledOnce()
  })

  it('makes recheck() ask nothing', async () => {
    const hello = await answered(allServed())

    hello.pause()

    await expect(hello.recheck()).resolves.toBe(false)
    expect(fetchMock).toHaveBeenCalledOnce()
  })
})

describe('destroy()', () => {
  it('stops the timers', async () => {
    const hello = await answered(answer(served(EVENTS, 3), served(PROFILES, 1)))

    hello.destroy()
    await vi.advanceTimersByTimeAsync(60 * 60_000)

    expect(fetchMock).toHaveBeenCalledOnce()
  })

  it('ignores an answer that arrives afterwards', async () => {
    let deliver: (response: unknown) => void = () => {}
    fetchMock.mockReturnValueOnce(
      new Promise(resolve => {
        deliver = resolve
      }),
    )
    const hello = create()
    const changed = vi.fn()
    hello.onChange(changed)
    hello.may(EVENTS)
    hello.start()

    hello.destroy()
    deliver(answer(served(EVENTS, 3), served(PROFILES, 1)))
    await vi.advanceTimersByTimeAsync(0)

    expect(changed).not.toHaveBeenCalled()
    expect(errorSpy).not.toHaveBeenCalled()
    expect(hello.may(EVENTS)).toBe(false)
    expect(hello.mayBeacon(EVENTS)).toBe(false)
  })

  it('answers a recheck waiting on the ask in flight with no fresh answer', async () => {
    const hello = await answered(allServed())
    let deliver: (response: unknown) => void = () => {}
    fetchMock.mockReturnValueOnce(
      new Promise(resolve => {
        deliver = resolve
      }),
    )
    const recheck = hello.recheck()

    hello.destroy()
    deliver(allServed())

    await expect(recheck).resolves.toBe(false)
  })

  it('settles a pending ready()', async () => {
    fetchMock.mockReturnValueOnce(new Promise(() => {}))
    const hello = create()
    const ready = hello.ready()

    hello.destroy()

    await expect(ready).resolves.toBeUndefined()
  })
})
