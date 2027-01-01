/**
 * @vitest-environment jsdom
 * @vitest-environment-options { "url": "https://app.example.test/" }
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Event as SentEvent } from '../gen/sdk/events/v1/events_pb.js'

// Only the wire is faked, so these tests see what the server would get, in the order it was sent.
const { sent } = vi.hoisted(() => ({ sent: [] as { by: 'request' | 'beacon'; events: SentEvent[] }[] }))
vi.mock('../transport.js', () => {
  const request = async (events: SentEvent[]) => {
    sent.push({ by: 'request', events })
    return { accepted: events.length, droppedByReason: {}, invalidEvents: [] }
  }
  const beacon = (events: SentEvent[]) => {
    sent.push({ by: 'beacon', events })
    return true
  }
  return { createTransport: () => ({ send: (event: SentEvent) => request([event]), sendBatch: request, beacon }) }
})

const { destroy, init, optInTracking, reset, setAutoCapture, setTrackingConsent, track } = await import('../pug.js')
const { rotate } = await import('../session.js')
const { makeStorageKey } = await import('../utils.js')

const events = () => sent.flatMap(s => s.events)
const views = () => events().filter(e => e.kind === 'page_view')
const property = (event: SentEvent, name: string) => event.autoProperties[name]?.value.value
const time = ({ occurTime }: SentEvent) => Number(occurTime!.seconds) * 1000 + occurTime!.nanos / 1e6
/** Each page view as its address and title, such as '/about About'. */
const pages = () =>
  views().map(e => `${property(e, '$url')} ${property(e, '$pageTitle')}`.replace('https://app.example.test', ''))

const start = (options = {}) =>
  init('proj', { apiKey: 'key', trackingConsent: 'granted', autoCapture: { pageView: true }, ...options })

/** Long enough for a view to get its title and for the queue to be sent. */
const settle = () => vi.advanceTimersByTimeAsync(10_000)

/** A link, in a router that sets the title right after the address. */
const link = (path: string, title: string) => {
  history.pushState(null, '', path)
  document.title = title
}

const setTitleLater = (title: string) => {
  setTimeout(() => {
    document.title = title
  }, 300)
}

/** Changes the address without the SDK, as the browser does before it fires popstate. */
const setAddress = (path: string) => History.prototype.replaceState.call(history, null, '', path)
const goBackTo = (path: string) => {
  setAddress(path)
  window.dispatchEvent(new PopStateEvent('popstate'))
}

const setVisibility = (visibility: DocumentVisibilityState) => {
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue(visibility)
  document.dispatchEvent(new Event('visibilitychange'))
}
const hideTab = () => setVisibility('hidden')
const leavePage = () => window.dispatchEvent(new Event('pagehide'))
const startLeaving = () => window.dispatchEvent(new Event('beforeunload'))

/** How far the page is. `readyState` is 'interactive' both before DOMContentLoaded and after it. */
const setLoading = (readyState: DocumentReadyState, isContentLoaded: boolean) => {
  vi.spyOn(document, 'readyState', 'get').mockReturnValue(readyState)
  const timing = { domContentLoadedEventStart: isContentLoaded ? 1 : 0 }
  Object.defineProperty(performance, 'timing', { configurable: true, value: timing })
}
const finishLoading = () => document.dispatchEvent(new Event('DOMContentLoaded', { bubbles: true }))

/** As the server sorts them: by time, then by ID. */
const inOrder = () => events().sort((a, b) => time(a) - time(b) || (a.eventId < b.eventId ? -1 : 1))

beforeEach(() => {
  vi.useFakeTimers()
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  localStorage.clear()
  sent.length = 0
  setAddress('/')
  document.title = 'Home'
})

afterEach(() => {
  destroy()
  Reflect.deleteProperty(performance, 'timing')
  vi.restoreAllMocks()
  vi.useRealTimers()
})

describe('an address that changes on the same page sends no page view', () => {
  it.each<[string, string, () => void]>([
    ['replaceState, again and again', '/', () => [1, 2, 3].forEach(y => history.replaceState({ y }, ''))],
    ['another query, replaced', '/list', () => history.replaceState(null, '', '?sort=price')],
    ['another query, pushed', '/list', () => history.pushState(null, '', '?sort=price')],
    ['an anchor, and back from it', '/', () => ['/#plans', '/'].forEach(goBackTo)],
    ['a slash at the end', '/about', () => history.replaceState(null, '', '/about/')],
    ['a hash router that starts', '/', () => history.replaceState(null, '', '/#/')],
    ['a query in a hash route', '/#/list', () => goBackTo('/#/list?page=2')],
    ['an anchor in a hash route', '/#/about#top', () => goBackTo('/#/about#bottom')],
  ])('%s', async (_name, from, act) => {
    setAddress(from)
    start()
    act()
    await settle()

    expect(pages()).toEqual([`${from} Home`])
  })
})

describe('a move to another page sends a page view', () => {
  it('by a link, also back to a page seen before', async () => {
    start()
    link('/about', 'About')
    await settle()
    link('/', 'Home')
    await settle()

    expect(pages()).toEqual(['/ Home', '/about About', '/ Home'])
  })

  it('by back and forward', async () => {
    start()
    link('/about', 'About')
    await settle()
    goBackTo('/')
    document.title = 'Home'
    await settle()
    goBackTo('/about')
    document.title = 'About'
    await settle()

    expect(pages()).toEqual(['/ Home', '/about About', '/ Home', '/about About'])
  })

  it('by replaceState, as in a redirect', async () => {
    start()
    history.replaceState(null, '', '/login')
    document.title = 'Log in'
    await settle()

    expect(pages()).toEqual(['/ Home', '/login Log in'])
  })

  it.each(['/#/about', '/#!/about'])('to the hash route %s', async route => {
    start()
    goBackTo(route)
    document.title = 'About'
    await settle()

    expect(pages()).toEqual(['/ Home', `${route} About`])
  })

  it('once per page, however quickly they follow', async () => {
    start()
    link('/a', 'A')
    link('/b', 'B')
    goBackTo('/a')
    document.title = 'A'
    await settle()

    expect(pages()).toEqual(['/ Home', '/a A', '/b B', '/a A'])
  })

  it('unless the browser refuses the address, which stays an error of the page', async () => {
    start()

    expect(() => history.pushState(null, '', 'https://other.example.test/')).toThrow()

    await settle()
    expect(pages()).toEqual(['/ Home'])
  })
})

describe('the page view of a move', () => {
  it.each<[string, (path: string) => void]>([
    ['a link', path => history.pushState(null, '', path)],
    ['back', goBackTo],
  ])('after %s has the title that the router sets later', async (_name, move) => {
    start()
    move('/about')
    setTitleLater('About')
    await settle()

    expect(pages()).toEqual(['/ Home', '/about About'])
  })

  it.each([900, 4900])('waits a second of its own, also %d ms after another', async ms => {
    start()
    link('/a', 'A')
    await vi.advanceTimersByTimeAsync(ms)
    history.pushState(null, '', '/b')
    setTitleLater('B')
    await settle()

    expect(pages()).toEqual(['/ Home', '/a A', '/b B'])
  })

  it('has the last of the titles, not the first', async () => {
    start()
    link('/shoes', 'Loading')
    setTitleLater('Red shoes')
    await settle()

    expect(pages()).toEqual(['/ Home', '/shoes Red shoes'])
  })

  it('is sent when the title stays the same', async () => {
    start()
    history.pushState(null, '', '/about')
    await settle()

    expect(pages()).toEqual(['/ Home', '/about Home'])
  })

  it('has the time of the move', async () => {
    start()
    await settle()
    const moved = Date.now()
    link('/about', 'About')
    await settle()

    expect(time(views()[1])).toBe(moved)
  })

  it('has the address of the move, without its secrets, when the page tidies it up', async () => {
    start()
    history.pushState(null, '', '/sale?utm_source=mail&token=SECRET')
    history.replaceState(null, '', '/sale')
    document.title = 'Sale'
    await settle()

    expect(pages()).toEqual(['/ Home', '/sale?utm_source=mail&token=redacted Sale'])
    expect(property(views()[1], '$utmSource')).toBe('mail')
  })

  it('sorts before an event tracked right after the move, and still gets its title', async () => {
    start()
    history.pushState(null, '', '/thanks')
    track('bought')
    document.title = 'Thanks'
    await settle()

    expect(inOrder().map(e => e.kind)).toEqual(['page_view', 'page_view', 'bought'])
    expect(pages()).toEqual(['/ Home', '/thanks Thanks'])
  })
})

describe('the first page view', () => {
  it.each([0, 900])('gives way to one that the site sends by hand %d ms after init()', async ms => {
    start()
    await vi.advanceTimersByTimeAsync(ms)
    track('page_view', { sentBy: 'hand' })
    await settle()

    expect(pages()).toEqual(['/ Home'])
    expect(views()[0].customProperties.sentBy.value.value).toBe('hand')
  })

  it('counts beside one that is sent by hand after the wait', async () => {
    start()
    await vi.advanceTimersByTimeAsync(1100)
    track('page_view')
    await settle()

    expect(pages()).toEqual(['/ Home', '/ Home'])
  })

  it('has the title that the page sets after init()', async () => {
    start()
    setTitleLater('Shop')
    await settle()

    expect(pages()).toEqual(['/ Shop'])
  })

  it('has the time of init() and its address, also when the page tidies that up', async () => {
    setAddress('/sale?utm_source=mail')
    const started = Date.now()
    start()
    history.replaceState(null, '', '/sale')
    await settle()

    expect(pages()).toEqual(['/sale?utm_source=mail Home'])
    expect(time(views()[0])).toBe(started)
  })

  it('sorts before an event tracked right after init()', async () => {
    start()
    track('signed_up')
    await settle()

    expect(inOrder().map(e => e.kind)).toEqual(['page_view', 'signed_up'])
  })

  it('is sent once when init() is called twice', async () => {
    start()
    start()
    await settle()

    expect(pages()).toEqual(['/ Home'])
  })

  it.each([
    ['cookieless', 'granted', [true]],
    ['cookieless', 'denied', []],
    ['granted', 'cookieless', [true]],
    ['granted', 'denied', []],
  ] as const)('goes by the stricter consent when that changes from %s to %s', async (from, to, cookieless) => {
    start({ trackingConsent: from })
    setTrackingConsent(to)
    await settle()

    expect(views().map(e => e.cookieless)).toEqual(cookieless)
  })
})

// The script that sets the title can still be on its way.
describe('the first page view waits a second for its title, five at most', () => {
  it.each<[string, DocumentReadyState, boolean, number | null, number]>([
    ['on a page that has loaded', 'complete', true, null, 1000],
    ['while only images load', 'interactive', true, null, 1000],
    ['from DOMContentLoaded on, while the HTML loads', 'loading', false, 300, 1300],
    ['from DOMContentLoaded on, while scripts load', 'interactive', false, 3000, 4000],
    ['less when DOMContentLoaded comes late', 'interactive', false, 4500, 5000],
    ['without DOMContentLoaded when that never comes', 'loading', false, null, 5000],
  ])('%s', async (_name, readyState, isContentLoaded, loadsAfter, sentAfter) => {
    const started = Date.now()
    setLoading(readyState, isContentLoaded)
    // Read when the view is sent, so it says when that was.
    vi.spyOn(document, 'title', 'get').mockImplementation(() => `${Date.now() - started} ms`)
    start()
    if (loadsAfter !== null) {
      setTimeout(finishLoading, loadsAfter)
    }
    await settle()

    expect(pages()).toEqual([`/ ${sentAfter} ms`])
  })

  it('and leaves nothing behind that cuts the next wait short', async () => {
    setLoading('loading', false)
    start()
    track('page_view')
    setLoading('complete', true)
    finishLoading()
    await vi.advanceTimersByTimeAsync(800)
    history.pushState(null, '', '/about')
    setTitleLater('About')
    await settle()

    expect(pages()).toEqual(['/ Home', '/about About'])
  })
})

describe('a page that loads in the background, in a tab behind or before the visitor asks for it', () => {
  it.each([500, 60_000])('counts once when it is shown %d ms after init()', async ms => {
    hideTab()
    start()
    await vi.advanceTimersByTimeAsync(ms)
    setVisibility('visible')
    await settle()
    leavePage()

    expect(pages()).toEqual(['/ Home'])
  })

  it('counts once when it is closed unseen', () => {
    hideTab()
    start()
    leavePage()

    expect(pages()).toEqual(['/ Home'])
  })
})

describe('a page view that still waits for its title', () => {
  it('gives way to one that the site sends by hand for the same page', async () => {
    start()
    link('/about', 'About')
    track('page_view', { sentBy: 'hand' })
    await settle()

    expect(pages()).toEqual(['/ Home', '/about About'])
    expect(views()[1].customProperties.sentBy.value.value).toBe('hand')
  })

  it('does not give way to one for the next page', async () => {
    const sendByHand = () => track('page_view')
    window.addEventListener('popstate', sendByHand) // ahead of the SDK's own listener
    start()
    link('/about', 'About')
    goBackTo('/')
    window.removeEventListener('popstate', sendByHand)
    await settle()

    expect(pages()).toContain('/about About')
  })

  it.each([
    ['about to be left', startLeaving],
    ['closed', leavePage],
    ['hidden', hideTab],
  ])('goes with the page when it is %s', async (_name, leave) => {
    start()
    await settle()
    link('/about', 'About')
    leave()

    expect(sent.at(-1)).toMatchObject({ by: 'beacon', events: [{ kind: 'page_view' }] })
    expect(pages()).toEqual(['/ Home', '/about About'])
  })

  // A request that starts while the page closes is cut off, and only the beacon gets through.
  it('leaves by beacon with the whole queue, also when it fills that up', () => {
    start({ batch: { maxSize: 3 } })
    track('viewed')
    link('/about', 'About')
    leavePage()

    expect(sent.map(s => s.by)).toEqual(['beacon'])
    expect(inOrder().map(e => e.kind)).toEqual(['page_view', 'viewed', 'page_view'])
  })

  it.each<[string, () => void]>([
    ['destroy()', destroy],
    ['page views being switched off', () => setAutoCapture({ click: true })],
  ])('is sent once at %s', async (_name, stop) => {
    start()
    link('/about', 'About')
    stop()
    await settle()

    expect(pages()).toEqual(['/ Home', '/about About'])
  })

  it.each([
    ['cookieless', 'granted', [true, true]],
    ['cookieless', 'denied', [true]],
    ['granted', 'cookieless', [false, true]],
    ['granted', 'denied', [false]],
  ] as const)('goes by the stricter consent when that changes from %s to %s', async (from, to, cookieless) => {
    start({ trackingConsent: from })
    await settle()
    link('/about', 'About')
    setTrackingConsent(to)
    await settle()

    expect(views().map(e => e.cookieless)).toEqual(cookieless)
  })

  it.each(['granted', 'cookieless'] as const)('waits on when consent is set to %s again', async consent => {
    start({ trackingConsent: consent })
    history.pushState(null, '', '/about')
    setTrackingConsent(consent)
    document.title = 'About'
    await settle()

    expect(pages()).toEqual(['/ Home', '/about About'])
  })

  it.each<[string, () => void]>([
    ['reset()', reset],
    ['rotate()', rotate],
  ])('belongs to the visitor and session before %s', async (_name, change) => {
    start()
    link('/about', 'About')
    change()
    track('later')
    await settle()

    const [first, second, later] = events()
    expect(pages()).toEqual(['/ Home', '/about About'])
    expect([second.distinctId, second.sessionId]).toEqual([first.distinctId, first.sessionId])
    expect([later.distinctId, later.sessionId]).not.toEqual([first.distinctId, first.sessionId])
  })
})

// It ends 30 minutes after the last activity.
describe('a session that would end while a page view waits', () => {
  const HALF_A_SECOND_BEFORE = 30 * 60_000 - 500

  const moveHalfASecondBefore = async () => {
    await vi.advanceTimersByTimeAsync(1000) // until the first page view, the last activity so far
    await vi.advanceTimersByTimeAsync(HALF_A_SECOND_BEFORE)
    link('/about', 'About')
    await settle()
  }

  it('is kept alive by the move', async () => {
    start()
    await moveHalfASecondBefore()

    expect(pages()).toEqual(['/ Home', '/about About'])
    expect(views()[1].sessionId).toBe(views()[0].sessionId)
  })

  // Shared between subdomains, since the page load of a single tab starts a new session otherwise.
  it('is kept alive by a page load', async () => {
    start({ crossSubdomainTracking: true })
    destroy()
    await vi.advanceTimersByTimeAsync(HALF_A_SECOND_BEFORE)
    start({ crossSubdomainTracking: true })
    await settle()
    setTrackingConsent('denied') // takes the cookie away again

    expect(pages()).toEqual(['/ Home', '/ Home'])
    expect(views()[1].sessionId).toBe(views()[0].sessionId)
  })

  it('is neither read nor written without consent', async () => {
    start({ trackingConsent: 'cookieless' })
    // Not on Storage.prototype, whose spies jsdom never calls.
    const spies = (['getItem', 'setItem', 'removeItem'] as const).map(method => vi.spyOn(localStorage, method))
    await moveHalfASecondBefore()

    expect(views().map(e => e.sessionId)).toEqual(['', ''])
    expect(spies.flatMap(spy => spy.mock.calls.map(([key]) => key))).not.toContain(makeStorageKey('proj', 'session'))
  })
})

describe('tracking that starts sends a page view', () => {
  it('at init()', () => {
    start()
    leavePage()

    expect(pages()).toEqual(['/ Home'])
  })

  it.each<[string, object, () => void]>([
    ['after destroy() and init()', {}, () => [destroy, start].forEach(f => f())],
    ['after consent was given', { trackingConsent: 'denied' }, optInTracking],
    ['without identity', { trackingConsent: 'denied' }, () => setTrackingConsent('cookieless')],
    ['after setAutoCapture()', {}, () => [{}, { pageView: true } as const].forEach(setAutoCapture)],
  ])('%s, also on a page that was sent before', async (_name, options, restart) => {
    start(options)
    await settle()
    const before = views().length
    restart()
    leavePage()

    expect(pages().slice(before)).toEqual(['/ Home'])
  })
})

describe('when another library has patched the history on top of the SDK', () => {
  afterEach(() => {
    destroy()
    Reflect.deleteProperty(history, 'pushState')
    Reflect.deleteProperty(history, 'replaceState')
  })

  it.each<[string, () => void, () => void]>([
    ['destroy() and init()', destroy, start],
    ['page views off and on', () => setAutoCapture({ click: true }), () => setAutoCapture({ pageView: true })],
  ])('%s: the wrappers left behind are silent in between, and count each move once after', async (_name, stop, go) => {
    start()
    for (const method of ['pushState', 'replaceState'] as const) {
      const below = history[method]
      history[method] = function (this: History, ...args: Parameters<typeof history.pushState>) {
        below.apply(this, args)
      }
    }
    stop()
    link('/unseen', 'Unseen')
    await settle()
    expect(pages()).toEqual(['/ Home'])

    go()
    link('/about', 'About')
    await settle()
    expect(pages()).toEqual(['/ Home', '/unseen Unseen', '/about About'])
  })
})
