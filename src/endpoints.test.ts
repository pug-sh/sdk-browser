import { create, fromBinary, toBinary } from '@bufbuild/protobuf'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createEndpoints, type Endpoints, noteScript } from './endpoints.js'
import {
  BatchCreateRequestSchema,
  BatchCreateResponseSchema,
  type Event,
  EventSchema,
} from './gen/sdk/events/v1/events_pb.js'
import { log } from './logger.js'
import { destroy, identify, init, optInTracking, optOutTracking, reset, setTrackingConsent, track } from './pug.js'
import { connectFetch, ONE_SHOT_TIMEOUT_MS } from './rpc.js'
import { createTransport } from './transport.js'

// The site's own address, and Pug's as the one to fall back to.
const OWN = 'https://data.example.com'
const PUG = 'https://api.example.com'
const BOTH = [OWN, PUG]

type Server = (init: RequestInit) => Response | Promise<Response>

const ACCEPTED = toBinary(BatchCreateResponseSchema, create(BatchCreateResponseSchema, { accepted: 1000 }))
const works: Server = () => new Response(ACCEPTED, { headers: { 'content-type': 'application/proto' } })
const dead: Server = () => Promise.reject(new TypeError('Failed to fetch'))
const hangs: Server = ({ signal }) =>
  new Promise((_resolve, reject) => {
    signal?.addEventListener('abort', () => reject(signal.reason))
  })
const page =
  (status: number, type = 'text/html', body = '<html>'): Server =>
  () =>
    new Response(body, { status, headers: { 'content-type': type } })
const refuses =
  (code: string, details?: unknown): Server =>
  () =>
    new Response(JSON.stringify({ code, message: 'no', details }), {
      status: 400,
      headers: { 'content-type': 'application/json' },
    })
// A google.rpc.ErrorInfo with the domain pug.sh, as the server puts it into every refusal of its own.
const NAMED = [{ type: 'google.rpc.ErrorInfo', value: 'Cg9VTkFVVEhFTlRJQ0FURUQSBnB1Zy5zaA' }]
const SOMEBODY_ELSES = [{ type: 'google.rpc.ErrorInfo', value: 'Cg9VTkFVVEhFTlRJQ0FURUQSDGFjbWUuZXhhbXBsZQ' }]

const NO_ANSWERS: [string, Server][] = [
  ['no connection', dead],
  ['no answer in time', hangs],
  ['a page', page(200)],
  ['an empty answer without a type', () => new Response(new Uint8Array())],
  ['a 404 page', page(404)],
  ['a 429 page', page(429)],
  ['a 503 page', page(503)],
  ['JSON that is not a refusal', page(404, 'application/json', '{"message":"Not Found"}')],
  ["a refusal without Pug's name", refuses('unauthenticated')],
  ["a refusal with somebody else's name", refuses('unauthenticated', SOMEBODY_ELSES)],
  ['a refusal with details that cannot be read', refuses('unauthenticated', [{ value: '%' }, null])],
]

let servers: Record<string, Server>
let endpoints: Endpoints
const fetchMock = vi.fn(async (url: string, init: RequestInit) => servers[new URL(url).origin](init))
/** The addresses asked since the last time, in order. */
const asked = () => {
  const origins = fetchMock.mock.calls.map(([url]) => new URL(url).origin)
  fetchMock.mockClear()
  return origins
}

/** What the call resolves to or rejects with, once every time-out there can be is over. */
const settled = async (call: Promise<unknown>) => {
  const result = call.catch((err: unknown) => err)
  await vi.advanceTimersByTimeAsync(2 * ONE_SHOT_TIMEOUT_MS)
  return result
}
const BODY = new Uint8Array([1, 2, 3])
const send = (more: { signal?: AbortSignal; timeoutMs?: number; path?: string } = {}) => {
  const { timeoutMs, path = 'a.v1.B/C', ...init } = more
  return settled(
    connectFetch(endpoints, 'key', path, { method: 'POST', body: BODY, ...init }, async () => 'sent', timeoutMs),
  )
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.stubGlobal('fetch', fetchMock)
  vi.spyOn(log, 'warn').mockImplementation(() => {})
  servers = { [OWN]: works, [PUG]: works }
  endpoints = createEndpoints(OWN, PUG)
})

afterEach(() => {
  fetchMock.mockClear()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

describe('a call with a second address', () => {
  it('goes to the first one as long as that answers', async () => {
    expect(await send()).toBe('sent')
    expect(await send()).toBe('sent')

    expect(asked()).toEqual([OWN, OWN])
  })

  it.each(NO_ANSWERS)(
    'goes on to the second one after %s, and the next call goes there at once',
    async (_name, own) => {
      servers[OWN] = own

      expect(await send()).toBe('sent')
      expect(asked()).toEqual(BOTH)
      expect(await send()).toBe('sent')
      expect(asked()).toEqual([PUG])
    },
  )

  it('is the same at the second one, but for a mark in its address', async () => {
    servers[OWN] = dead
    await send()

    const [first, second] = fetchMock.mock.calls
    expect(first[0]).toBe(`${OWN}/a.v1.B/C`)
    expect(second[0]).toBe(`${PUG}/a.v1.B/C?fallback=1`)
    expect({ ...second[1], signal: undefined }).toEqual({ ...first[1], signal: undefined })
    expect(second[1]).toMatchObject({ method: 'POST', body: BODY, headers: { 'x-api-key': 'key' } })
  })

  it.each(['unauthenticated', 'invalid_argument', 'not_found', 'unimplemented', 'unavailable', 'aborted'])(
    "takes %s for an answer when it names Pug, so it doesn't send twice",
    async code => {
      servers[OWN] = refuses(code, NAMED)

      expect(await send()).toMatchObject({ name: 'RpcError', message: 'no' })
      expect(asked()).toEqual([OWN])
      await send()
      expect(asked()).toEqual([OWN])
    },
  )

  it.each([
    ['refused without a name as well', refuses('invalid_argument')],
    ['did not answer', dead],
  ])("goes by the code of the second one, with Pug's name or without, when the first one %s", async (_name, own) => {
    servers = { [OWN]: own, [PUG]: refuses('failed_precondition') }

    expect(await send()).toMatchObject({ name: 'RpcError', code: 9 })
    expect(asked()).toEqual(BOTH)
  })

  describe('that begins at the second one', () => {
    beforeEach(async () => {
      servers[OWN] = dead
      await send()
      asked()
    })

    // Or a damaged batch, which Pug's server refuses before it can put its name in, would be sent forever.
    it("goes by the code there, with Pug's name or without, and does not ask the first one", async () => {
      servers[PUG] = refuses('invalid_argument')

      expect(await send()).toMatchObject({ name: 'RpcError', code: 3 })
      expect(asked()).toEqual([PUG])
    })

    it('is to be tried again when there is no answer and the first one refuses without a name', async () => {
      servers = { [OWN]: refuses('unauthenticated'), [PUG]: dead }

      expect(await send()).toMatchObject({ name: 'RpcError', code: 14 })
      expect(asked()).toEqual([PUG, OWN])
    })
  })

  it('is to be tried again when the first one refused without a name and the second one does not answer', async () => {
    servers = { [OWN]: refuses('unauthenticated'), [PUG]: dead }

    expect(await send()).toMatchObject({ name: 'RpcError', code: 14 })
  })

  it('is to be tried again when neither answers, also after two pages that say otherwise', async () => {
    servers = { [OWN]: page(404), [PUG]: page(403) }

    expect(await send()).toMatchObject({ name: 'RpcError', code: 14, cause: { code: 7, message: 'HTTP 403' } })
  })

  it('goes back to the first one when the second one fails', async () => {
    servers[OWN] = dead
    await send()
    servers = { [OWN]: works, [PUG]: dead }
    asked()

    expect(await send()).toBe('sent')
    expect(asked()).toEqual([PUG, OWN])
    await send()
    expect(asked()).toEqual([OWN])
  })

  it('says once in the console that it uses the second one', async () => {
    servers[OWN] = dead
    await send()
    servers[PUG] = dead
    await send()
    servers[PUG] = works
    await send()

    expect(log.warn).toHaveBeenCalledExactlyOnceWith(
      expect.stringMatching(`${OWN}.*${PUG}`),
      expect.objectContaining({ code: 14 }),
    )
  })
})

describe('while neither address answers', () => {
  beforeEach(async () => {
    servers = { [OWN]: dead, [PUG]: dead }
  })

  it('a call goes to one of them, in turns', async () => {
    await send()
    expect(asked()).toEqual(BOTH)

    await send()
    await send()
    await send()
    expect(asked()).toEqual([OWN, PUG, OWN])
  })

  it('two calls at once take the same turn', async () => {
    await send()
    asked()

    await Promise.all([send(), send()])
    await send()
    expect(asked()).toEqual([OWN, OWN, PUG])
  })

  it('the turns begin with the one that answered last', async () => {
    servers[PUG] = works
    await send()
    servers[PUG] = dead
    await send()
    asked()

    await send()
    await send()
    expect(asked()).toEqual([PUG, OWN])
  })

  it('a call that is never repeated goes to both', async () => {
    await send()
    asked()

    await send({ timeoutMs: ONE_SHOT_TIMEOUT_MS })
    expect(asked()).toEqual(BOTH)
  })

  it("a refusal without Pug's name leads to the other one at once", async () => {
    await send()
    asked()
    servers = { [OWN]: refuses('unauthenticated'), [PUG]: works }

    expect(await send()).toBe('sent')
    expect(asked()).toEqual(BOTH)
  })

  it('ends with an answer, after which a call goes to both again', async () => {
    await send()
    servers[OWN] = works
    await send()
    servers[OWN] = dead
    asked()

    await send()
    expect(asked()).toEqual(BOTH)
  })
})

describe('there is no second try', () => {
  it('once consent is withdrawn while the first one is under way', async () => {
    servers[OWN] = init => {
      endpoints.callOffRepeats()
      return dead(init)
    }

    expect(await send()).toMatchObject({ code: 14 })
    expect(asked()).toEqual([OWN])
    // It ends with that call: the next one may be of somebody who agrees.
    servers = { [OWN]: works, [PUG]: dead }
    expect(await send()).toBe('sent')
    expect(asked()).toEqual(BOTH.toReversed())
  })

  it.each([
    ['protobuf', 'a.v1.B/C'],
    ['JSON', 'a.v1.B/C?encoding=json'],
  ])('for a call for %s that its caller aborts, which says nothing about the address', async (_name, path) => {
    servers[OWN] = hangs
    const caller = new AbortController()
    const call = send({ signal: caller.signal, path })
    caller.abort()

    expect(await call).toMatchObject({ name: 'AbortError' })
    expect(asked()).toEqual([OWN])
    servers[OWN] = works
    await send()
    expect(asked()).toEqual([OWN])
  })

  it("for an answer of Pug's that cannot be read, which would be the same again", async () => {
    const read = () => Promise.reject(new RangeError('premature EOF'))

    expect(await settled(connectFetch(endpoints, 'key', 'a.v1.B/C', {}, read))).toBeInstanceOf(RangeError)
    expect(asked()).toEqual([OWN])
  })

  it("for an error of the page's own fetch, such as one that reads every answer as JSON, since Pug has the events", async () => {
    servers[OWN] = () => Promise.reject(new SyntaxError('Unexpected token'))

    expect(await send()).toBeInstanceOf(SyntaxError)
    expect(asked()).toEqual([OWN])
  })
})

describe('a call that asks for JSON', () => {
  const get = () =>
    settled(connectFetch(endpoints, 'key', 'a.v1.B/Get?encoding=json&message=%7B%7D', {}, res => res.json()))
  const json: Server = () => new Response('{"a":1}', { headers: { 'content-type': 'application/json' } })

  it('takes JSON for an answer', async () => {
    servers[OWN] = json

    expect(await get()).toEqual({ a: 1 })
    expect(asked()).toEqual([OWN])
  })

  it.each([
    ['a page', page(200)],
    ['an empty answer without a type', () => new Response(new Uint8Array())],
    ['a page that says it is JSON', page(200, 'application/json')],
    ['an empty answer that says it is JSON', page(200, 'application/json', '')],
    [
      'the same in Safari, which has an error of its own for it',
      () =>
        Object.assign(new Response('', { headers: { 'content-type': 'application/json' } }), {
          json: () => Promise.reject(new DOMException('The string did not match the expected pattern.', 'SyntaxError')),
        }),
    ],
  ] as [string, Server][])(
    'goes on to the second address after %s, with the mark added to its query',
    async (_n, own) => {
      servers = { [OWN]: own, [PUG]: json }

      expect(await get()).toEqual({ a: 1 })
      expect(fetchMock.mock.lastCall?.[0]).toBe(`${PUG}/a.v1.B/Get?encoding=json&message=%7B%7D&fallback=1`)
    },
  )

  it('fails for good without a second address when the JSON cannot be read, as it always has', async () => {
    endpoints = createEndpoints(OWN)
    servers[OWN] = page(200, 'application/json')

    expect(await get()).toBeInstanceOf(SyntaxError)
  })
})

describe('without a second address', () => {
  beforeEach(() => {
    endpoints = createEndpoints(`${OWN}//`)
  })

  it.each([
    ['no connection', dead, { name: 'RpcError', code: 14 }],
    ['no answer in time', hangs, { name: 'RpcError', code: 4 }],
    ['a page', page(200), { name: 'Error', message: expect.stringContaining('text/html') }],
    ['an empty answer without a type', () => new Response(new Uint8Array()), 'sent'],
    ['a 404 page', page(404), { name: 'RpcError', code: 12 }],
    ['a 503 page', page(503), { name: 'RpcError', code: 14 }],
    ["a refusal without Pug's name", refuses('unauthenticated'), { name: 'RpcError', code: 16 }],
  ] as [string, Server, unknown][])('%s means what it always has', async (_name, own, expected) => {
    servers[OWN] = own
    const result = await send()

    typeof expected === 'string' ? expect(result).toBe(expected) : expect(result).toMatchObject(expected as object)
    expect(asked()).toEqual([OWN])
    expect(log.warn).not.toHaveBeenCalled()
  })

  it('there is no mark in the address', async () => {
    await send()

    expect(fetchMock.mock.lastCall?.[0]).toBe(`${OWN}/a.v1.B/C`)
  })
})

describe('the send of a closing page', () => {
  const evt = (kind: string): Event => create(EventSchema, { kind })
  const onRejected = vi.fn()
  const farewell = async () => {
    const sent = createTransport(endpoints, 'key').beacon([evt('a')], onRejected)
    await vi.advanceTimersByTimeAsync(0)
    return sent
  }

  beforeEach(() => {
    onRejected.mockClear()
  })
  afterEach(() => noteScript(undefined))

  it('goes to the first address as long as nothing was tried', async () => {
    expect(await farewell()).toBe(true)

    expect(fetchMock.mock.lastCall?.[0]).toBe(`${OWN}/sdk.events.v1.EventsService/BatchCreate`)
    expect(asked()).toEqual([OWN])
    expect(onRejected).not.toHaveBeenCalled()
  })

  it('goes to the address that answered last', async () => {
    servers[OWN] = dead
    await send()
    asked()
    await farewell()

    expect(fetchMock.mock.lastCall?.[0]).toBe(`${PUG}/sdk.events.v1.EventsService/BatchCreate?fallback=1`)
    expect(asked()).toEqual([PUG])
  })

  it.each(NO_ANSWERS.filter(([, server]) => server !== hangs))(
    'is one try, given back after %s, and the next one goes to the other address',
    async (_name, own) => {
      servers[OWN] = own
      await farewell()
      expect(asked()).toEqual([OWN])
      expect(onRejected).toHaveBeenCalledOnce()

      await farewell()
      expect(asked()).toEqual([PUG])
      expect(onRejected).toHaveBeenCalledOnce()
    },
  )

  it("is not given back after Pug's own refusal, which would be the same again", async () => {
    servers[OWN] = refuses('unauthenticated', NAMED)
    await farewell()
    await farewell()

    expect(asked()).toEqual([OWN, OWN])
    expect(onRejected).not.toHaveBeenCalled()
  })

  it("is not given back after a refusal at the second address either, with Pug's name or without", async () => {
    servers[OWN] = dead
    await send()
    asked()
    servers[PUG] = refuses('invalid_argument')
    await farewell()
    await farewell()

    expect(asked()).toEqual([PUG, PUG])
    expect(onRejected).not.toHaveBeenCalled()
  })

  it.each(['https://cdn.pugs.dev/v0.1.17/pug.min.js', 'https://cdn.pugs.dev/v0/pug.min.js'])(
    'goes to the second address when the script had to come from %s and nothing was tried yet',
    async src => {
      noteScript(src)
      await farewell()
      expect(asked()).toEqual([PUG])

      // Only a closing page: a site may well load its script from there and send to its own address.
      endpoints = createEndpoints(OWN, PUG)
      await send()
      await farewell()
      expect(asked()).toEqual([OWN, OWN])
    },
  )

  it('stays with the second address once Pug answered there, for a page that was only hidden', async () => {
    noteScript('https://cdn.pugs.dev/v0/pug.min.js')
    await farewell()
    await send()

    expect(asked()).toEqual([PUG, PUG])
  })

  it('makes the next call ask both addresses again when it gets no answer where Pug has answered before', async () => {
    servers[OWN] = dead
    await send()
    servers[PUG] = dead
    await farewell()
    asked()

    await send()
    expect(asked()).toEqual(BOTH)
  })

  it('leaves the second address again when that gave no answer', async () => {
    noteScript('https://cdn.pugs.dev/v0/pug.min.js')
    servers[PUG] = dead
    await farewell()
    await farewell()

    expect(asked()).toEqual([PUG, OWN])
  })

  it.each([undefined, '', `${OWN}/pug.min.js`, 'https://cdn.pugs.dev.example.com/pug.min.js'])(
    'is not moved by a script from %j',
    async src => {
      noteScript(src)
      await farewell()

      expect(asked()).toEqual([OWN])
    },
  )

  it('has the mark next to the key where there is only sendBeacon', async () => {
    servers[OWN] = dead
    await send()
    vi.stubGlobal('Request', class {})
    const sendBeacon = vi.fn((_url: string) => true)
    vi.stubGlobal('navigator', { sendBeacon })
    await farewell()

    expect(sendBeacon.mock.lastCall?.[0]).toBe(`${PUG}/sdk.events.v1.EventsService/BatchCreate?api_key=key&fallback=1`)
  })

  it.each([
    ['a 404 page', page(404), 0],
    ['no connection', dead, 1],
  ] as [string, Server, number][])('means what it always has after %s without a second address', async (_n, own, n) => {
    endpoints = createEndpoints(OWN)
    noteScript('https://cdn.pugs.dev/v0/pug.min.js')
    servers[OWN] = own
    await farewell()
    await farewell()

    expect(asked()).toEqual([OWN, OWN])
    expect(onRejected).toHaveBeenCalledTimes(2 * n)
  })
})

describe('init() with fallbackEndpoint', () => {
  const start = (more = {}) =>
    init('proj', {
      apiKey: 'key',
      endpoint: OWN,
      fallbackEndpoint: PUG,
      autoCapture: false,
      trackingConsent: 'granted',
      ...more,
    })
  /** Lets this much time pass, and tells which addresses were asked during it. */
  const askedDuring = async (ms: number) => {
    await vi.advanceTimersByTimeAsync(ms)
    return asked()
  }
  const requests = () => fetchMock.mock.calls.map(([, request]) => request)
  const kinds = ({ body }: RequestInit) =>
    fromBinary(BatchCreateRequestSchema, body as Uint8Array).events.map(({ kind }) => kind)
  const leave = () => window.dispatchEvent(new window.Event('pagehide'))
  /** What the next page finds. */
  const stored = (): string[] =>
    JSON.parse(localStorage.getItem('__pug_proj_queue__') ?? '[]').map(({ kind }: Event) => kind)
  /** Properties of this size in all. A longer text would be cut. */
  const kilobytes = (n: number) =>
    Object.fromEntries(Array.from({ length: n }, (_, i) => [`text${i}`, 'x'.repeat(1000)]))

  beforeEach(() => {
    vi.spyOn(log, 'error').mockImplementation(() => {})
  })
  afterEach(() => {
    destroy()
    localStorage.clear()
  })

  describe('the first event', () => {
    it('goes out at once, in a way that outlives the page, and the next ones wait as usual', async () => {
      start()
      track('a')
      track('b')
      await vi.advanceTimersByTimeAsync(0)
      expect(requests()).toEqual([expect.objectContaining({ keepalive: true })])
      expect(kinds(requests()[0])).toEqual(['a', 'b'])
      asked()

      track('c')
      expect(await askedDuring(4999)).toEqual([])
      await vi.advanceTimersByTimeAsync(1)
      expect(requests().map(kinds)).toEqual([['c']])
      expect(requests()[0].keepalive).toBeUndefined()
    })

    it('waits as usual where the browser has no keepalive', async () => {
      vi.stubGlobal('Request', class {})
      start()
      track('a')

      expect(await askedDuring(4999)).toEqual([])
      expect(await askedDuring(1)).toEqual([OWN])
    })

    it('is not written to disk again when it fails without a second address', async () => {
      servers[OWN] = dead
      start({ fallbackEndpoint: undefined })
      track('a')
      await vi.advanceTimersByTimeAsync(1500)
      expect(stored()).toEqual(['a'])
      const set = vi.spyOn(localStorage, 'setItem')

      expect(await askedDuring(5000)).toEqual([OWN])
      expect(set).not.toHaveBeenCalled()
    })

    it('waits as usual without a second address', async () => {
      start({ fallbackEndpoint: undefined })
      track('a')

      expect(await askedDuring(4999)).toEqual([])
      await vi.advanceTimersByTimeAsync(1)
      expect(requests()[0].keepalive).toBeUndefined()
    })

    it('is kept for the next page when it is too large to outlive one that closes', async () => {
      servers[OWN] = hangs
      start()
      track('a', kilobytes(70))
      await vi.advanceTimersByTimeAsync(100)
      leave()

      expect(stored()).toEqual(['a'])
      // Or it would arrive twice.
      expect(asked()).toEqual([])
    })

    it('waits as usual when it is too large to outlive the page, and then goes without keepalive', async () => {
      start()
      track('a', kilobytes(70))

      expect(await askedDuring(4999)).toEqual([])
      await vi.advanceTimersByTimeAsync(1)
      expect(requests().map(kinds)).toEqual([['a']])
      expect(requests()[0].keepalive).toBeUndefined()
    })

    it('leaves room for a closing page again once it is answered', async () => {
      start()
      track('a', kilobytes(40))
      expect(await askedDuring(0)).toEqual([OWN])
      track('b', kilobytes(40))
      leave()

      expect(requests().map(kinds)).toEqual([['b']])
    })
  })

  it('sends the same batch to the second address, which counts it once if both got it', async () => {
    servers[OWN] = dead
    start()
    track('a')
    await vi.advanceTimersByTimeAsync(0)

    const [first, second] = requests()
    expect(second.body).toEqual(first.body)
    expect(asked()).toEqual(BOTH)
    track('b')
    expect(await askedDuring(5000)).toEqual([PUG])
  })

  it('sends each batch once with a wrong key', async () => {
    servers[OWN] = refuses('unauthenticated', NAMED)
    start()
    track('a')

    expect(await askedDuring(20_000)).toEqual([OWN])
  })

  it('sends one request for each try while both addresses are dead, and loses nothing', async () => {
    servers = { [OWN]: dead, [PUG]: dead }
    start()
    track('a')
    expect(await askedDuring(0)).toEqual(BOTH)
    expect(await askedDuring(20_000)).toEqual([OWN, PUG, OWN, PUG])

    servers[OWN] = works
    await vi.advanceTimersByTimeAsync(5000)
    expect(requests().map(kinds)).toEqual([['a']])
    expect(asked()).toEqual([OWN])
    expect(await askedDuring(20_000)).toEqual([])
  })

  it('identifies at the second address, each time', async () => {
    servers = { [OWN]: dead, [PUG]: dead }
    start()
    await identify('user-1')
    expect(asked()).toEqual(BOTH)
    await identify('user-1')

    expect(asked()).toEqual(BOTH)
  })

  it('reads the settings of session replay at the second address', async () => {
    servers = { [OWN]: page(200), [PUG]: () => new Response('{}', { headers: { 'content-type': 'application/json' } }) }
    start({ sessionReplay: true })
    track('a')
    await vi.advanceTimersByTimeAsync(0)

    const settings = fetchMock.mock.calls.map(([url]) => url).filter(url => url.includes('GetRecordingSettings'))
    expect(settings.map(url => new URL(url).origin)).toEqual(BOTH)
  })

  describe('on a page that is hidden before the first answer', () => {
    it('sends to the second address at once when the first one is dead', async () => {
      servers[OWN] = dead
      start()
      track('a')
      leave()
      expect(asked()).toEqual([OWN])

      await vi.advanceTimersByTimeAsync(0)
      expect(requests().map(kinds)).toEqual([['a']])
      expect(asked()).toEqual([PUG])
    })

    it('sends nothing twice when the first one works', async () => {
      start()
      track('a')
      leave()

      expect(await askedDuring(20_000)).toEqual([OWN])
    })
  })

  describe('a page that is left while its first batch waits for an answer', () => {
    let waitingRequests: (() => void)[]
    const waits: Server = () =>
      new Promise((_resolve, reject) => {
        waitingRequests.push(() => reject(new TypeError('Failed to fetch')))
      })
    const waiting = async (props = {}, more = {}) => {
      waitingRequests = []
      servers = { [OWN]: waits, [PUG]: hangs }
      start(more)
      track('a', props)
      // After a second the queue is on disk as well.
      await vi.advanceTimersByTimeAsync(1500)
    }
    const hide = () => {
      vi.spyOn(document, 'visibilityState', 'get').mockReturnValueOnce('hidden')
      document.dispatchEvent(new window.Event('visibilitychange'))
    }
    /** After `pagehide` Chrome ends the requests of such a page. Its scripts still run, and see it hidden last. */
    const leaveInChrome = async () => {
      const begunBefore = [...waitingRequests]
      leave()
      for (const end of begunBefore) {
        end()
      }
      await vi.advanceTimersByTimeAsync(0)
      hide()
    }

    it('leaves nothing for the next page once the batch is on its way to the second address', async () => {
      await waiting()
      expect(stored()).toEqual(['a'])
      await leaveInChrome()

      expect(requests().map(kinds)).toEqual([['a'], ['a']])
      expect(requests()[1].keepalive).toBe(true)
      expect(asked()).toEqual(BOTH)
      // The next page would send it in another batch, and it would count twice.
      expect(stored()).toEqual([])
    })

    it('leaves nothing either of what came after the batch and goes the same way', async () => {
      await waiting()
      track('b')
      await vi.advanceTimersByTimeAsync(1500)
      expect(stored()).toEqual(['a', 'b'])
      await leaveInChrome()

      expect(requests().map(kinds)).toEqual([['a'], ['b'], ['a'], ['b']])
      expect(asked()).toEqual([OWN, OWN, PUG, PUG])
      expect(stored()).toEqual([])
    })

    describe('when it is only hidden, and the request fails with what came after the batch', () => {
      beforeEach(async () => {
        await waiting()
        waitingRequests[0]()
        track('b')
        await vi.advanceTimersByTimeAsync(1500)
        expect(stored()).toEqual(['b'])
        servers[PUG] = waits
        hide()
        expect(stored()).toEqual([])
      })

      it('has that on disk again at once', async () => {
        waitingRequests[1]()
        await vi.advanceTimersByTimeAsync(0)

        expect(stored()).toEqual(['b'])
      })

      it('has nothing on disk after a withdrawal in the meantime', async () => {
        setTrackingConsent('denied')
        waitingRequests[1]()
        await vi.advanceTimersByTimeAsync(0)

        expect(localStorage.getItem('__pug_proj_queue__')).toBeNull()
      })
    })

    it('leaves everything for the next page while only the first address was asked', async () => {
      await waiting()
      track('b')
      await vi.advanceTimersByTimeAsync(1500)
      leave()

      expect(asked()).toEqual([OWN, OWN])
      expect(stored()).toEqual(['a', 'b'])
    })

    it('leaves the batch for the next page when its request ends with this one', async () => {
      await waiting(kilobytes(70))
      await vi.advanceTimersByTimeAsync(5000)
      await leaveInChrome()

      expect(asked()).toEqual(BOTH)
      expect(stored()).toEqual(['a'])
    })

    it('leaves for the next page what had no room left, and only that', async () => {
      await waiting(kilobytes(40))
      track('b', kilobytes(40))
      await leaveInChrome()

      expect(asked()).toEqual(BOTH)
      expect(stored()).toEqual(['b'])
    })

    it('sends the batch again when it comes back and the second address gave no answer either', async () => {
      await waiting()
      await leaveInChrome()
      asked()
      servers[OWN] = works
      await vi.advanceTimersByTimeAsync(5000)
      expect(stored()).toEqual(['a'])

      await vi.advanceTimersByTimeAsync(5000)
      expect(requests().map(kinds)).toEqual([['a']])
      expect(stored()).toEqual([])
    })

    it('leaves alone what another page has stored', async () => {
      await waiting()
      const [a] = JSON.parse(localStorage.getItem('__pug_proj_queue__') ?? '')
      const another = { ...a, eventId: 'another', kind: 'another' }
      localStorage.setItem('__pug_proj_queue__', JSON.stringify([a, another]))
      await leaveInChrome()

      expect(stored()).toEqual(['another'])
    })

    it('goes on to the second address when what is stored cannot be read', async () => {
      await waiting()
      localStorage.setItem('__pug_proj_queue__', '{')
      await leaveInChrome()

      expect(asked()).toEqual(BOTH)
    })

    it('touches nothing on the device without cookies', async () => {
      await waiting({}, { trackingConsent: 'cookieless' })
      const set = vi.spyOn(localStorage, 'setItem')
      const remove = vi.spyOn(localStorage, 'removeItem')
      await leaveInChrome()

      expect(asked()).toEqual(BOTH)
      expect(set).not.toHaveBeenCalled()
      expect(remove).not.toHaveBeenCalled()
    })
  })

  it('has the next batch on disk while it is under way, also after one that went to the second address', async () => {
    servers[OWN] = hangs
    start()
    track('a')
    await vi.advanceTimersByTimeAsync(5000)
    expect(asked()).toEqual(BOTH)
    expect(stored()).toEqual([])

    servers[PUG] = hangs
    track('b')
    expect(await askedDuring(5000)).toEqual([PUG])
    track('c')
    await vi.advanceTimersByTimeAsync(1500)
    expect(stored()).toEqual(['b', 'c'])
  })

  describe('when consent is withdrawn while a call is under way', () => {
    const failing = (then: () => void): Server => {
      return async request => {
        await Promise.resolve()
        then()
        return dead(request)
      }
    }

    it.each([
      ["'denied'", () => setTrackingConsent('denied')],
      ["'cookieless'", () => setTrackingConsent('cookieless')],
      ['optOutTracking()', () => optOutTracking()],
    ])('its events go nowhere else after %s', async (_name, withdraw) => {
      servers[OWN] = failing(withdraw)
      start()
      track('a')

      expect(await askedDuring(20_000)).toEqual([OWN])
    })

    it('nor when a visitor without cookies says no', async () => {
      servers[OWN] = failing(() => setTrackingConsent('denied'))
      start({ trackingConsent: 'cookieless' })
      track('a')

      expect(await askedDuring(20_000)).toEqual([OWN])
    })

    it('but they do when a banner only says again what held before', async () => {
      servers[OWN] = failing(() => setTrackingConsent('cookieless'))
      start({ trackingConsent: 'cookieless' })
      track('a')

      expect(await askedDuring(0)).toEqual(BOTH)
    })

    it('neither does who the visitor is', async () => {
      servers[OWN] = failing(() => optOutTracking())
      start()
      await identify('user-1')

      expect(asked()).toEqual([OWN])
    })

    it('what is sent after a new consent has two addresses again', async () => {
      servers[OWN] = failing(() => optOutTracking())
      start()
      track('a')
      await vi.advanceTimersByTimeAsync(0)
      asked()
      servers = { [OWN]: works, [PUG]: dead }
      optInTracking()
      track('b')

      expect(await askedDuring(0)).toEqual([PUG, OWN])
    })
  })

  it('goes on after a reset(), since what was collected was agreed to', async () => {
    servers[OWN] = async request => {
      await Promise.resolve()
      reset()
      return dead(request)
    }
    start()
    track('a')

    expect(await askedDuring(0)).toEqual(BOTH)
  })

  it.each([
    ['nothing', undefined, 0],
    ['an empty text', '', 0],
    ['null', null, 0],
    ['the same address', OWN, 1],
    ['the same address with a slash', `${OWN}/`, 1],
    ['something else than a text', { url: PUG }, 1],
  ])('has one address when it is %s', async (_name, fallbackEndpoint, warnings) => {
    servers[OWN] = dead
    start({ fallbackEndpoint })
    expect(log.warn).toHaveBeenCalledTimes(warnings)
    if (warnings) {
      expect(log.warn).toHaveBeenCalledWith(expect.stringContaining('fallbackEndpoint'))
    }
    track('a')

    expect(await askedDuring(5000)).toEqual([OWN])
  })

  it('warns about a second address that is not https, by its own name', () => {
    start({ fallbackEndpoint: 'http://api.example.com' })

    expect(log.warn).toHaveBeenCalledExactlyOnceWith(
      'fallbackEndpoint "http://api.example.com" is not https, so events will be sent unencrypted.',
    )
  })
})
