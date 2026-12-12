import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createBatchedTransport } from './batch.js'
import { createHello } from './hello.js'
import { initUserAgentData } from './parsers.js'
import {
  clearProfile,
  configureProfile,
  getAnonymousId,
  isIdentified,
  markIdentified,
  resolveDistinctId,
} from './profile.js'
import {
  clearSession,
  configureSession,
  currentTabId,
  isTabLive,
  onConsentGranted,
  onTabHeartbeat,
  resetIdentity,
  resolveSessionId,
} from './session.js'
import { expiryOf, persisted, storedValue } from './storage-envelope.test-utils.js'
import { makeStorageKey, scrubUrl } from './utils.js'

const logSpies = {
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
}

const setDebugLoggingSpy = vi.fn()

vi.mock('./logger.js', () => ({
  log: logSpies,
  setDebugLogging: setDebugLoggingSpy,
}))

const cleanupSpies = {
  pageView: vi.fn(),
  click: vi.fn(),
  scroll: vi.fn(),
  form: vi.fn(),
  rageClick: vi.fn(),
  deadClick: vi.fn(),
}

const transportSpies = {
  send: vi.fn(() => Promise.resolve()),
  destroy: vi.fn(),
  // Consent teardown drops the persisted event queue too. Omitting it here made every consent
  // transition in this file throw a swallowed TypeError and silently report failure.
  purgeQueue: vi.fn(() => ({ ok: true, destroyed: 0 })),
  resume: vi.fn(),
  maxQueueSize: 1000,
}

const unaryCallSpy = vi.fn(() => Promise.resolve({}))

// A stand-in for Hello. Tests set what it answers per package, hold its first answer back with
// holdFirstHello(), and fire its change listeners with helloChanged(). Unlike the real one it keeps
// its listeners after destroy(), so a test can check that pug ignores a destroyed instance's.
const helloAnswer: Record<string, boolean> = {}
const helloListeners: Array<() => void> = []
let firstHello = Promise.resolve()
let answerFirstHello = () => {}
const holdFirstHello = () => {
  firstHello = new Promise<void>(resolve => {
    answerFirstHello = resolve
  })
}
const helloChanged = () => {
  for (const fn of helloListeners) {
    fn()
  }
}
const helloSpies = {
  start: vi.fn(),
  may: vi.fn((pkg: string) => helloAnswer[pkg] ?? false),
  mayBeacon: vi.fn((pkg: string) => helloAnswer[pkg] ?? false),
  ready: vi.fn(() => firstHello),
  recheck: vi.fn(() => Promise.resolve(true)),
  pause: vi.fn(),
  onChange: vi.fn((fn: () => void) => {
    helloListeners.push(fn)
  }),
  destroy: vi.fn(),
}

const trackerSpies = {
  pageView: vi.fn(() => cleanupSpies.pageView),
  click: vi.fn(() => cleanupSpies.click),
  scroll: vi.fn(() => cleanupSpies.scroll),
  form: vi.fn(() => cleanupSpies.form),
  rageClick: vi.fn(() => cleanupSpies.rageClick),
  deadClick: vi.fn(() => cleanupSpies.deadClick),
}

vi.mock('./batch.js', () => ({
  createBatchedTransport: vi.fn(() => transportSpies),
}))

vi.mock('./hello.js', () => ({
  createHello: vi.fn(() => helloSpies),
}))

// The real RpcError and GrpcCode, so identify()'s unimplemented check sees the class it imports.
// Tests reach them through a dynamic import: rpc.ts imports the logger, whose mock reads top-level
// spies, so a hoisted static import would run that factory before they exist.
vi.mock('./rpc.js', async importOriginal => ({
  ...(await importOriginal<typeof import('./rpc.js')>()),
  unaryCall: unaryCallSpy,
}))

vi.mock('./events/page_view.js', () => ({
  setupPageViewTracking: trackerSpies.pageView,
}))

vi.mock('./events/click.js', () => ({
  setupClickTracking: trackerSpies.click,
}))

vi.mock('./events/scroll.js', () => ({
  setupScrollTracking: trackerSpies.scroll,
}))

vi.mock('./events/form.js', () => ({
  setupFormTracking: trackerSpies.form,
}))

vi.mock('./events/frustration.js', () => ({
  setupRageClickTracking: trackerSpies.rageClick,
  setupDeadClickTracking: trackerSpies.deadClick,
}))

// onConsentGranted was missing here while pug.ts imports and calls it. Vitest throws on access to an
// undefined mock export, and that call sits inside a try/catch that only warns, so every
// optInTracking() in this file threw, warned, and passed anyway. Ten tests were green while the
// grant-time side effect failed on every run. Same trap CLAUDE.md documents for setDebugLogging.
vi.mock('./session.js', () => ({
  clearSession: vi.fn(() => true),
  configureSession: vi.fn(),
  currentTabId: vi.fn(() => 'tab-1'),
  isTabLive: vi.fn(() => false),
  onTabHeartbeat: vi.fn(),
  touchTab: vi.fn(),
  destroySession: vi.fn(),
  onConsentGranted: vi.fn(),
  resetIdentity: vi.fn(() => true),
  resolveSessionId: vi.fn(() => '01234567-0123-7123-8123-012345678901'),
}))

vi.mock('./profile.js', () => ({
  clearProfile: vi.fn(() => true),
  configureProfile: vi.fn(),
  destroyProfile: vi.fn(),
  getAnonymousId: vi.fn(() => 'anonymous-id'),
  isIdentified: vi.fn(() => false),
  landedInStore: vi.fn(() => false),
  markIdentified: vi.fn(),
  resolveDistinctId: vi.fn(() => 'distinct-id'),
}))

vi.mock('./parsers.js', () => ({
  initUserAgentData: vi.fn(),
  parseUserAgentData: vi.fn(() => ({})),
  parseUtmParams: vi.fn(() => ({})),
}))

const importPug = async () => import('./pug.js')

beforeEach(() => {
  vi.clearAllMocks()
  trackerSpies.pageView.mockImplementation(() => cleanupSpies.pageView)
  trackerSpies.click.mockImplementation(() => cleanupSpies.click)
  trackerSpies.scroll.mockImplementation(() => cleanupSpies.scroll)
  trackerSpies.form.mockImplementation(() => cleanupSpies.form)
  trackerSpies.rageClick.mockImplementation(() => cleanupSpies.rageClick)
  trackerSpies.deadClick.mockImplementation(() => cleanupSpies.deadClick)
  transportSpies.send.mockImplementation(() => Promise.resolve())
  unaryCallSpy.mockImplementation(() => Promise.resolve({}))
  vi.mocked(isIdentified).mockReturnValue(false)
  helloAnswer['sdk.events.v1'] = true
  helloAnswer['sdk.profiles.v1'] = true
  helloListeners.length = 0
  firstHello = Promise.resolve()
  helloSpies.recheck.mockReset().mockImplementation(() => Promise.resolve(true))
  localStorage.clear()
})

afterEach(async () => {
  const { destroy } = await importPug()
  destroy()
})

// Persisted values carry an absolute expiry: `<epoch ms>|<value>`.

describe('init debug logging', () => {
  it('leaves debug logging off by default', async () => {
    const { init } = await importPug()

    init('project-id', { apiKey: 'api-key', autoCapture: false })

    expect(setDebugLoggingSpy).toHaveBeenCalledWith(false)
  })

  it('enables debug logging when the debug option is set', async () => {
    const { init } = await importPug()

    init('project-id', { apiKey: 'api-key', autoCapture: false, debug: true })

    expect(setDebugLoggingSpy).toHaveBeenCalledWith(true)
  })

  it('turns debug logging back off on destroy', async () => {
    const { destroy, init } = await importPug()

    init('project-id', { apiKey: 'api-key', autoCapture: false, debug: true })
    setDebugLoggingSpy.mockClear()
    destroy()

    expect(setDebugLoggingSpy).toHaveBeenCalledWith(false)
  })
})

describe('init autoCapture', () => {
  it('initializes all trackers by default', async () => {
    const { init } = await importPug()

    init('project-id', { apiKey: 'api-key' })

    expect(trackerSpies.pageView).toHaveBeenCalledOnce()
    expect(trackerSpies.click).toHaveBeenCalledOnce()
    expect(trackerSpies.scroll).toHaveBeenCalledOnce()
    expect(trackerSpies.form).toHaveBeenCalledOnce()
    expect(trackerSpies.rageClick).toHaveBeenCalledOnce()
    expect(trackerSpies.deadClick).toHaveBeenCalledOnce()
  })

  it('supports selective tracker enablement', async () => {
    const { destroy, init } = await importPug()

    init('project-id', {
      apiKey: 'api-key',
      autoCapture: { pageView: true, click: true },
    })

    expect(trackerSpies.pageView).toHaveBeenCalledOnce()
    expect(trackerSpies.click).toHaveBeenCalledOnce()
    expect(trackerSpies.scroll).not.toHaveBeenCalled()
    expect(trackerSpies.form).not.toHaveBeenCalled()
    expect(trackerSpies.rageClick).not.toHaveBeenCalled()
    expect(trackerSpies.deadClick).not.toHaveBeenCalled()

    destroy()
    expect(cleanupSpies.pageView).toHaveBeenCalledOnce()
    expect(cleanupSpies.click).toHaveBeenCalledOnce()
    expect(cleanupSpies.scroll).not.toHaveBeenCalled()
    expect(cleanupSpies.form).not.toHaveBeenCalled()
    expect(cleanupSpies.rageClick).not.toHaveBeenCalled()
    expect(cleanupSpies.deadClick).not.toHaveBeenCalled()
  })

  it('treats omitted keys as disabled in object mode', async () => {
    const { init } = await importPug()

    init('project-id', {
      apiKey: 'api-key',
      autoCapture: { scroll: true },
    })

    expect(trackerSpies.pageView).not.toHaveBeenCalled()
    expect(trackerSpies.click).not.toHaveBeenCalled()
    expect(trackerSpies.scroll).toHaveBeenCalledOnce()
    expect(trackerSpies.form).not.toHaveBeenCalled()
    expect(trackerSpies.rageClick).not.toHaveBeenCalled()
    expect(trackerSpies.deadClick).not.toHaveBeenCalled()
  })

  it('disables all trackers when autoCapture is false', async () => {
    const { init } = await importPug()

    init('project-id', { apiKey: 'api-key', autoCapture: false })

    expect(trackerSpies.pageView).not.toHaveBeenCalled()
    expect(trackerSpies.click).not.toHaveBeenCalled()
    // `false` is the deliberate spelling of "capture nothing", so it must not draw the allowlist warning.
    expect(logSpies.warn).not.toHaveBeenCalledWith(expect.stringContaining('autoCapture is an allowlist'))
  })

  it('defaults to all trackers for invalid autoCapture shapes', async () => {
    const { init } = await importPug()

    init('project-id', { apiKey: 'api-key', autoCapture: 'yes' as never })

    expect(trackerSpies.pageView).toHaveBeenCalledOnce()
    expect(trackerSpies.click).toHaveBeenCalledOnce()
    expect(logSpies.warn).toHaveBeenCalledWith(expect.stringContaining('autoCapture must be a boolean or object'))
  })

  it('warns and ignores unknown and invalid autoCapture object values', async () => {
    const { init } = await importPug()

    init('project-id', {
      apiKey: 'api-key',
      autoCapture: { click: 'yes' as never, scroll: true, madeUp: true } as never,
    })

    expect(trackerSpies.click).not.toHaveBeenCalled()
    expect(trackerSpies.scroll).toHaveBeenCalledOnce()
    expect(logSpies.warn).toHaveBeenCalledWith(expect.stringContaining('Unknown autoCapture keys: madeUp'))
    expect(logSpies.warn).toHaveBeenCalledWith(
      expect.stringContaining('autoCapture values must be `true` for keys: click'),
    )
  })

  // The allowlist misread as a denylist: "everything except dead clicks" actually captures nothing.
  // AutoCaptureSelection types its values `true` so TS callers cannot write this, but JS callers and
  // the CDN's data-options JSON still can, and losing all capture must not be a silent debug line.
  it('warns that a selection enabling nothing disables all capture', async () => {
    const { init } = await importPug()

    init('project-id', { apiKey: 'api-key', autoCapture: { deadClick: false } as never })

    expect(trackerSpies.pageView).not.toHaveBeenCalled()
    expect(trackerSpies.click).not.toHaveBeenCalled()
    expect(trackerSpies.deadClick).not.toHaveBeenCalled()
    expect(logSpies.warn).toHaveBeenCalledWith(expect.stringContaining('autoCapture is an allowlist'))
  })

  it('does not warn about the allowlist for a selection that only enables', async () => {
    const { init } = await importPug()

    init('project-id', { apiKey: 'api-key', autoCapture: { scroll: true } })

    expect(logSpies.warn).not.toHaveBeenCalledWith(expect.stringContaining('autoCapture is an allowlist'))
  })

  // The quieter half of the denylist misread: this one still enables something, so a check keyed on
  // "enables nothing" stays silent while click, form, rageClick and deadClick are all lost.
  it('warns about the allowlist when a selection mixes `true` with an explicit `false`', async () => {
    const { init } = await importPug()

    init('project-id', { apiKey: 'api-key', autoCapture: { pageView: true, scroll: false } as never })

    expect(trackerSpies.pageView).toHaveBeenCalledOnce()
    expect(trackerSpies.click).not.toHaveBeenCalled()
    expect(trackerSpies.deadClick).not.toHaveBeenCalled()
    expect(logSpies.warn).toHaveBeenCalledWith(expect.stringContaining('autoCapture is an allowlist'))
    // The message must name what survived, since that is what reveals the loss.
    expect(logSpies.warn).toHaveBeenCalledWith(expect.stringContaining('This selection enables pageView.'))
  })

  // Validation lives in setDesired, not reconcile, so consent-first integrations hear about a bad
  // selection at init() rather than whenever the user eventually opts in.
  it('validates the selection at init even while tracking consent is denied', async () => {
    const { init } = await importPug()

    init('project-id', {
      apiKey: 'api-key',
      trackingConsent: 'denied',
      autoCapture: { deadClick: false } as never,
    })

    expect(trackerSpies.deadClick).not.toHaveBeenCalled()
    expect(logSpies.warn).toHaveBeenCalledWith(expect.stringContaining('autoCapture is an allowlist'))
  })

  it('logs an aggregate error when tracker setup fails', async () => {
    trackerSpies.click.mockImplementation(() => {
      throw new Error('boom')
    })
    const { init } = await importPug()

    init('project-id', { apiKey: 'api-key', autoCapture: { click: true, scroll: true } })

    expect(trackerSpies.scroll).toHaveBeenCalledOnce()
    expect(logSpies.error).toHaveBeenCalledWith('1/2 trackers failed to initialize.')
  })
})

describe('runtime autoCapture', () => {
  it('enables and disables trackers after init', async () => {
    const { init, setAutoCapture } = await importPug()

    init('project-id', { apiKey: 'api-key', autoCapture: false })
    setAutoCapture({ click: true, form: true })

    expect(trackerSpies.click).toHaveBeenCalledOnce()
    expect(trackerSpies.form).toHaveBeenCalledOnce()

    setAutoCapture({ form: true })

    expect(cleanupSpies.click).toHaveBeenCalledOnce()
    expect(cleanupSpies.form).not.toHaveBeenCalled()
  })

  it('warns when setAutoCapture is called before init', async () => {
    const { setAutoCapture } = await importPug()

    setAutoCapture({ click: true })

    expect(trackerSpies.click).not.toHaveBeenCalled()
    expect(logSpies.warn).toHaveBeenCalledWith('setAutoCapture() called before init().')
  })

  it('cleans up runtime-enabled trackers on destroy', async () => {
    const { destroy, init, setAutoCapture } = await importPug()

    init('project-id', { apiKey: 'api-key', autoCapture: false })
    setAutoCapture({ click: true, form: true })
    destroy()

    expect(cleanupSpies.click).toHaveBeenCalledOnce()
    expect(cleanupSpies.form).toHaveBeenCalledOnce()
  })

  it('does not tear down a tracker that stays enabled across setAutoCapture calls', async () => {
    const { init, setAutoCapture } = await importPug()

    init('project-id', { apiKey: 'api-key', autoCapture: { click: true } })
    expect(trackerSpies.click).toHaveBeenCalledOnce()

    setAutoCapture({ click: true, form: true })

    expect(trackerSpies.click).toHaveBeenCalledOnce()
    expect(cleanupSpies.click).not.toHaveBeenCalled()
    expect(trackerSpies.form).toHaveBeenCalledOnce()
  })
})

describe('tracking consent', () => {
  it('starts opted in by default', async () => {
    const { init, isTrackingEnabled } = await importPug()

    init('project-id', { apiKey: 'api-key', autoCapture: false })

    expect(isTrackingEnabled()).toBe(true)
  })

  it('can start opted out by default', async () => {
    const { getTrackingConsent, init, isTrackingEnabled } = await importPug()

    init('project-id', { apiKey: 'api-key', autoCapture: false, trackingConsent: 'denied' })

    expect(isTrackingEnabled()).toBe(false)
    expect(getTrackingConsent()).toBe('denied')
  })

  it('does not attach auto-capture listeners while opted out', async () => {
    const { init } = await importPug()

    init('project-id', {
      apiKey: 'api-key',
      trackingConsent: 'denied',
      autoCapture: { pageView: true, click: true },
    })

    expect(trackerSpies.pageView).not.toHaveBeenCalled()
    expect(trackerSpies.click).not.toHaveBeenCalled()
  })

  it('defers setAutoCapture until opt in while opted out', async () => {
    const { init, optInTracking, setAutoCapture } = await importPug()

    init('project-id', { apiKey: 'api-key', trackingConsent: 'denied', autoCapture: false })
    setAutoCapture({ click: true })

    expect(trackerSpies.click).not.toHaveBeenCalled()
    expect(logSpies.debug).toHaveBeenCalledWith('setAutoCapture() stored selection; listeners activate after opt-in.')

    optInTracking()

    expect(trackerSpies.click).toHaveBeenCalledOnce()
  })

  it('drops manual track calls while opted out', async () => {
    const { init, track } = await importPug()

    init('project-id', { apiKey: 'api-key', autoCapture: false, trackingConsent: 'denied' })
    track('signup', { plan: 'pro' })

    expect(transportSpies.send).not.toHaveBeenCalled()
  })

  it('resumes manual track calls after opt in', async () => {
    const { init, optInTracking, track } = await importPug()

    init('project-id', { apiKey: 'api-key', autoCapture: false, trackingConsent: 'denied' })
    optInTracking()
    track('signup', { plan: 'pro' })

    expect(transportSpies.send).toHaveBeenCalledOnce()
  })

  it('drops identify calls while opted out', async () => {
    const { identify, init } = await importPug()

    init('project-id', { apiKey: 'api-key', autoCapture: false, trackingConsent: 'denied' })

    await expect(identify('user-1')).resolves.toBeUndefined()
    expect(unaryCallSpy).not.toHaveBeenCalled()
    expect(markIdentified).not.toHaveBeenCalled()
  })

  it('runtime opt out blocks later track calls', async () => {
    const { init, optOutTracking, track } = await importPug()

    init('project-id', { apiKey: 'api-key', autoCapture: false })
    optOutTracking()
    track('signup', { plan: 'pro' })

    expect(transportSpies.send).not.toHaveBeenCalled()
  })

  it('opt out tears down active auto-capture listeners', async () => {
    const { init, optOutTracking, setAutoCapture } = await importPug()

    init('project-id', { apiKey: 'api-key', autoCapture: { click: true } })
    setAutoCapture({ click: true, form: true })
    optOutTracking()

    expect(cleanupSpies.click).toHaveBeenCalledOnce()
    expect(cleanupSpies.form).toHaveBeenCalledOnce()
  })

  it('opt out tears down persisted identity (profile and session)', async () => {
    const { init, optOutTracking } = await importPug()

    init('project-id', { apiKey: 'api-key', autoCapture: false })
    optOutTracking()

    expect(clearProfile).toHaveBeenCalledOnce()
    expect(clearSession).toHaveBeenCalledOnce()
  })

  it('opt in restores the stored auto-capture selection', async () => {
    const { init, optInTracking } = await importPug()

    init('project-id', {
      apiKey: 'api-key',
      trackingConsent: 'denied',
      autoCapture: { scroll: true, form: true },
    })
    optInTracking()

    expect(trackerSpies.scroll).toHaveBeenCalledOnce()
    expect(trackerSpies.form).toHaveBeenCalledOnce()
    expect(trackerSpies.click).not.toHaveBeenCalled()
  })

  it('warns when consent helpers are called before init', async () => {
    const { getTrackingConsent, isTrackingEnabled } = await importPug()

    expect(isTrackingEnabled()).toBe(false)
    expect(getTrackingConsent()).toBeUndefined()
    expect(logSpies.warn).toHaveBeenCalledWith('isTrackingEnabled() called before init().')
    expect(logSpies.warn).toHaveBeenCalledWith(expect.stringContaining('getTrackingConsent() called before init()'))
  })

  // Regression: getTrackingConsent() used to answer 'denied' before init(), which is indistinguishable
  // from a real opt-out. A consent banner gated on it would re-prompt a user who had already opted in,
  // because the persisted choice is not read from storage until init() runs.
  it('reports undefined, not denied, before init even when a granted choice is persisted', async () => {
    localStorage.setItem(makeStorageKey('project-id', 'consent'), persisted('granted'))
    const { getTrackingConsent, init } = await importPug()

    expect(getTrackingConsent()).toBeUndefined()

    init('project-id', { apiKey: 'api-key', autoCapture: false, trackingConsent: { initial: 'denied', persist: true } })

    expect(getTrackingConsent()).toBe('granted')
  })

  it('reports consent pending until the user answers, and not after', async () => {
    const { init, isConsentPending, getTrackingConsent, optInTracking } = await importPug()

    // Before init: true, because a persisted choice has not been read yet.
    expect(isConsentPending()).toBe(true)
    expect(logSpies.warn).toHaveBeenCalledWith(expect.stringContaining('isConsentPending() called before init()'))

    init('project-id', { apiKey: 'api-key', autoCapture: false })
    // Seeded 'cookieless': events flow, nothing is stored, and the user has not chosen yet.
    expect(getTrackingConsent()).toBe('cookieless')
    expect(isConsentPending()).toBe(true)

    optInTracking()
    expect(isConsentPending()).toBe(false)
  })

  it('reports consent decided when a persisted choice is restored', async () => {
    localStorage.setItem(makeStorageKey('project-id', 'consent'), persisted('cookieless'))
    const { init, isConsentPending } = await importPug()

    init('project-id', {
      apiKey: 'api-key',
      autoCapture: false,
      trackingConsent: { initial: 'granted', persist: true },
    })

    expect(isConsentPending()).toBe(false)
  })

  it('optOutTracking applies onReject: cookieless instead of denied', async () => {
    const { init, isTrackingEnabled, getTrackingConsent, optOutTracking } = await importPug()

    init('project-id', {
      apiKey: 'api-key',
      autoCapture: false,
      trackingConsent: { initial: 'cookieless', onReject: 'cookieless' },
    })

    expect(optOutTracking()).toBe(true)
    expect(getTrackingConsent()).toBe('cookieless')
    // The point of the mode: rejecting keeps identity-free traffic counts flowing.
    expect(isTrackingEnabled()).toBe(true)
    // And still tears identity down, exactly as a denied rejection would.
    expect(clearProfile).toHaveBeenCalled()
    expect(clearSession).toHaveBeenCalled()
  })

  it('optOutTracking still denies by default', async () => {
    const { init, isTrackingEnabled, getTrackingConsent, optOutTracking } = await importPug()

    init('project-id', { apiKey: 'api-key', autoCapture: false })
    optOutTracking()

    expect(getTrackingConsent()).toBe('denied')
    expect(isTrackingEnabled()).toBe(false)
  })

  it('warns and reports failure when optOutTracking runs before init', async () => {
    const { optOutTracking } = await importPug()

    expect(optOutTracking()).toBe(false)
    expect(logSpies.warn).toHaveBeenCalledWith('optOutTracking() called before init().')
  })

  // The accept half of the same banner: it delegated, so the warning named setTrackingConsent.
  it('warns and reports failure when optInTracking runs before init', async () => {
    const { optInTracking } = await importPug()

    expect(optInTracking()).toBe(false)
    expect(logSpies.warn).toHaveBeenCalledWith('optInTracking() called before init().')
  })

  it('reports granted consent after opt in', async () => {
    const { getTrackingConsent, init, isTrackingEnabled, optInTracking } = await importPug()

    init('project-id', { apiKey: 'api-key', autoCapture: false, trackingConsent: 'denied' })
    expect(isTrackingEnabled()).toBe(false)

    optInTracking()

    expect(isTrackingEnabled()).toBe(true)
    expect(getTrackingConsent()).toBe('granted')
  })

  it('warns once at init when consent is denied', async () => {
    const { init } = await importPug()

    init('project-id', { apiKey: 'api-key', autoCapture: false, trackingConsent: 'denied' })

    expect(logSpies.warn).toHaveBeenCalledWith(expect.stringContaining('Tracking consent is denied'))
  })

  it('restores the same selection across an opt-out / opt-in cycle', async () => {
    const { init, optInTracking, optOutTracking } = await importPug()

    init('project-id', { apiKey: 'api-key', autoCapture: { scroll: true, form: true } })
    expect(trackerSpies.scroll).toHaveBeenCalledOnce()
    expect(trackerSpies.form).toHaveBeenCalledOnce()

    optOutTracking()
    expect(cleanupSpies.scroll).toHaveBeenCalledOnce()
    expect(cleanupSpies.form).toHaveBeenCalledOnce()

    optInTracking()
    expect(trackerSpies.scroll).toHaveBeenCalledTimes(2)
    expect(trackerSpies.form).toHaveBeenCalledTimes(2)
    expect(trackerSpies.click).not.toHaveBeenCalled()
  })

  it('is idempotent across repeated opt-in calls', async () => {
    const { init, optInTracking } = await importPug()

    init('project-id', { apiKey: 'api-key', autoCapture: { click: true } })
    optInTracking()
    optInTracking()

    expect(trackerSpies.click).toHaveBeenCalledOnce()
    expect(cleanupSpies.click).not.toHaveBeenCalled()
  })

  it('does not double-invoke cleanups when destroy follows opt out', async () => {
    const { destroy, init, optOutTracking } = await importPug()

    init('project-id', { apiKey: 'api-key', autoCapture: { click: true } })
    optOutTracking()
    expect(cleanupSpies.click).toHaveBeenCalledOnce()

    destroy()
    expect(cleanupSpies.click).toHaveBeenCalledOnce()
  })
})

describe('identify', () => {
  it('sends identify and marks identified after opt in', async () => {
    vi.mocked(isIdentified).mockReturnValue(true)
    const { identify, init, optInTracking } = await importPug()

    init('project-id', { apiKey: 'api-key', autoCapture: false, trackingConsent: 'denied' })
    optInTracking()
    await identify('user-1')

    expect(unaryCallSpy).toHaveBeenCalledOnce()
    expect(markIdentified).toHaveBeenCalledWith('user-1')
  })

  it('uses a longer-than-default timeout for the one-shot identify RPC', async () => {
    vi.mocked(isIdentified).mockReturnValue(true)
    const { identify, init, optInTracking } = await importPug()

    init('project-id', { apiKey: 'api-key', autoCapture: false, trackingConsent: 'denied' })
    optInTracking()
    await identify('user-1')

    // identify is a one-shot with no retry, so aborting a cold backend at the 5s batch default
    // would permanently lose the call. It gets an explicit longer timeout instead.
    const timeoutArg = unaryCallSpy.mock.calls[0][4]
    expect(timeoutArg).toBeGreaterThan(5000)
  })

  it('does not throw on an invalid externalId', async () => {
    const { identify, init } = await importPug()

    init('project-id', { apiKey: 'api-key', autoCapture: false })

    await expect(identify('')).resolves.toBeUndefined()
    expect(unaryCallSpy).not.toHaveBeenCalled()
    expect(logSpies.error).toHaveBeenCalledWith(expect.stringContaining('non-empty externalId'))
  })

  it('swallows RPC failures without throwing', async () => {
    vi.mocked(isIdentified).mockReturnValue(true)
    unaryCallSpy.mockImplementationOnce(() => Promise.reject(new Error('rpc down')))
    const { identify, init } = await importPug()

    init('project-id', { apiKey: 'api-key', autoCapture: false, trackingConsent: 'granted' })

    await expect(identify('user-1')).resolves.toBeUndefined()
    expect(logSpies.error).toHaveBeenCalledWith('Failed to identify:', expect.any(Error))
    expect(markIdentified).not.toHaveBeenCalled()
    // Only an unimplemented answer asks Hello again.
    expect(helloSpies.recheck).not.toHaveBeenCalled()
  })

  it('an identify() that lands after a newer one is not applied', async () => {
    let landOlder = () => {}
    unaryCallSpy.mockImplementationOnce(
      () =>
        new Promise<object>(resolve => {
          landOlder = () => resolve({})
        }),
    )
    const { identify, init } = await importPug()
    init('project-id', { apiKey: 'api-key', autoCapture: false, trackingConsent: 'granted' })

    const older = identify('user-1')
    await new Promise(resolve => setTimeout(resolve, 0))
    await identify('user-2')
    landOlder()
    await older

    // Whichever lands last, the latest call says who the user is.
    expect(markIdentified).toHaveBeenCalledOnce()
    expect(markIdentified).toHaveBeenCalledWith('user-2')
  })

  it('an identify() that lands after a newer one failed is applied', async () => {
    let landOlder = () => {}
    unaryCallSpy
      .mockImplementationOnce(
        () =>
          new Promise<object>(resolve => {
            landOlder = () => resolve({})
          }),
      )
      .mockImplementationOnce(() => Promise.reject(new Error('rpc down')))
    const { identify, init } = await importPug()
    init('project-id', { apiKey: 'api-key', autoCapture: false, trackingConsent: 'granted' })

    const older = identify('user-1')
    await new Promise(resolve => setTimeout(resolve, 0))
    await identify('user-2')
    landOlder()
    await older

    // The server took the older call and never the newer one, so the older one stands.
    expect(markIdentified).toHaveBeenCalledOnce()
    expect(markIdentified).toHaveBeenCalledWith('user-1')
  })

  it('an identify() that lands after reset() is not applied', async () => {
    let land = () => {}
    unaryCallSpy.mockImplementationOnce(
      () =>
        new Promise<object>(resolve => {
          land = () => resolve({})
        }),
    )
    const { identify, init, reset } = await importPug()
    init('project-id', { apiKey: 'api-key', autoCapture: false, trackingConsent: 'granted' })

    const call = identify('user-1')
    await new Promise(resolve => setTimeout(resolve, 0))
    reset()
    land()
    await call

    expect(markIdentified).not.toHaveBeenCalled()
  })

  it('does not leak the externalId (PII) into logs when identify throws unexpectedly', async () => {
    const PII = 'user@example.com'
    // Force the outer catch: getAnonymousId (called while building the request on first identify)
    // throws. The catch must log the failure WITHOUT interpolating the externalId, which is
    // frequently PII (email, account id).
    vi.mocked(isIdentified).mockReturnValue(false)
    vi.mocked(getAnonymousId).mockImplementationOnce(() => {
      throw new Error('boom')
    })
    const { identify, init } = await importPug()

    init('project-id', { apiKey: 'api-key', autoCapture: false, trackingConsent: 'granted' })
    await expect(identify(PII)).resolves.toBeUndefined()

    expect(logSpies.error).toHaveBeenCalledWith('Unexpected error in identify():', expect.any(Error))
    // The redaction guarantee: no error log (message or args) contains the PII externalId.
    for (const call of logSpies.error.mock.calls) {
      expect(JSON.stringify(call)).not.toContain(PII)
    }
  })
})

describe('Hello', () => {
  const settle = () => new Promise(resolve => setTimeout(resolve, 0))
  const sentIds = () =>
    (unaryCallSpy.mock.calls as unknown[][]).map(call => (call[3] as { externalId: string }).externalId)
  const unimplemented = async () => {
    const { GrpcCode, RpcError } = await import('./rpc.js')
    return new RpcError('not found', GrpcCode.Unimplemented)
  }
  const GRANTED = { apiKey: 'api-key', autoCapture: false, trackingConsent: 'granted' } as const

  it.each(['granted', 'cookieless'] as const)('asks Hello at init under %s consent', async trackingConsent => {
    const { init } = await importPug()

    init('project-id', { apiKey: 'api-key', autoCapture: false, trackingConsent })

    expect(helloSpies.start).toHaveBeenCalledOnce()
  })

  it("builds Hello with the endpoint and the transport's queue cap", async () => {
    const { init } = await importPug()

    init('project-id', { apiKey: 'api-key', autoCapture: false, endpoint: 'https://collect.example.com' })

    const [endpoint, queueCap] = vi.mocked(createHello).mock.calls[0]
    expect(endpoint).toBe('https://collect.example.com')
    expect(queueCap()).toBe(1000)
  })

  it('asks Hello nothing while consent is denied, then asks on opt-in', async () => {
    const { init, optInTracking } = await importPug()

    init('project-id', { apiKey: 'api-key', autoCapture: false, trackingConsent: 'denied' })
    expect(helloSpies.start).not.toHaveBeenCalled()

    optInTracking()
    expect(helloSpies.start).toHaveBeenCalledOnce()
  })

  it('pauses Hello when consent moves to denied, and starts it again when tracking resumes', async () => {
    const { init, optInTracking, setTrackingConsent } = await importPug()

    init('project-id', { apiKey: 'api-key', autoCapture: false, trackingConsent: 'cookieless' })
    helloSpies.start.mockClear()
    optInTracking()
    expect(helloSpies.pause).not.toHaveBeenCalled()

    setTrackingConsent('denied')
    setTrackingConsent('denied')
    expect(helloSpies.pause).toHaveBeenCalledOnce()
    expect(helloSpies.start).not.toHaveBeenCalled()

    setTrackingConsent('cookieless')
    expect(helloSpies.start).toHaveBeenCalledOnce()
  })

  it('never asks Hello on a dry run: not at init, on opt-in or for identify()', async () => {
    const { destroy, identify, init, optInTracking } = await importPug()

    init('project-id', { ...GRANTED, dryRun: true })
    await identify('user-1')
    destroy()
    init('project-id', { apiKey: 'api-key', autoCapture: false, dryRun: true, trackingConsent: 'denied' })
    optInTracking()

    expect(helloSpies.start).not.toHaveBeenCalled()
    expect(helloSpies.ready).not.toHaveBeenCalled()
  })

  it("gates the transport on Hello's answer for sdk.events.v1", async () => {
    const { init } = await importPug()
    init('project-id', GRANTED)
    const gate = vi.mocked(createBatchedTransport).mock.calls[0][3]

    helloAnswer['sdk.events.v1'] = false
    expect(gate.may()).toBe(false)
    expect(gate.mayBeacon()).toBe(false)
    helloAnswer['sdk.events.v1'] = true
    expect(gate.may()).toBe(true)
    expect(gate.mayBeacon()).toBe(true)
    expect(helloSpies.may).toHaveBeenCalledWith('sdk.events.v1')
    expect(helloSpies.mayBeacon).toHaveBeenCalledWith('sdk.events.v1')
    await gate.recheck()
    expect(helloSpies.recheck).toHaveBeenCalledOnce()
  })

  it("sends what waited when Hello's answer changes", async () => {
    const { init } = await importPug()
    init('project-id', GRANTED)

    helloChanged()

    expect(transportSpies.resume).toHaveBeenCalledOnce()
  })

  it('destroys the transport before Hello, so the farewell beacon still reads its answer', async () => {
    const { destroy, init } = await importPug()
    init('project-id', GRANTED)

    destroy()

    expect(helloSpies.destroy).toHaveBeenCalledOnce()
    expect(transportSpies.destroy.mock.invocationCallOrder[0]).toBeLessThan(
      helloSpies.destroy.mock.invocationCallOrder[0],
    )
  })

  it('identify() waits for the first Hello answer, then sends', async () => {
    holdFirstHello()
    const { identify, init } = await importPug()
    init('project-id', GRANTED)

    const call = identify('user-1')
    await settle()
    expect(unaryCallSpy).not.toHaveBeenCalled()

    answerFirstHello()
    await call
    expect(unaryCallSpy).toHaveBeenCalledOnce()
    expect(markIdentified).toHaveBeenCalledWith('user-1')
  })

  it('keeps only the latest identify() while Hello holds, and sends it once when the hold ends', async () => {
    helloAnswer['sdk.profiles.v1'] = false
    const { identify, init } = await importPug()
    init('project-id', GRANTED)

    await identify('user-1', { plan: 'free' })
    await identify('user-2', { plan: 'pro' })
    expect(unaryCallSpy).not.toHaveBeenCalled()

    helloAnswer['sdk.profiles.v1'] = true
    helloChanged()
    await settle()
    helloChanged()
    await settle()

    expect(unaryCallSpy).toHaveBeenCalledOnce()
    expect(unaryCallSpy.mock.calls[0][3]).toMatchObject({ externalId: 'user-2', traits: { plan: 'pro' } })
    expect(markIdentified).toHaveBeenCalledWith('user-2')
  })

  it('reset() drops a held identify()', async () => {
    helloAnswer['sdk.profiles.v1'] = false
    const { identify, init, reset } = await importPug()
    init('project-id', GRANTED)
    await identify('user-1')

    reset()
    helloAnswer['sdk.profiles.v1'] = true
    helloChanged()
    await settle()

    expect(unaryCallSpy).not.toHaveBeenCalled()
  })

  it('a consent change away from granted drops a held identify(), even once granted again', async () => {
    helloAnswer['sdk.profiles.v1'] = false
    const { identify, init, optInTracking, optOutTracking } = await importPug()
    init('project-id', GRANTED)
    await identify('user-1')

    optOutTracking()
    optInTracking()
    helloAnswer['sdk.profiles.v1'] = true
    helloChanged()
    await settle()

    expect(unaryCallSpy).not.toHaveBeenCalled()
  })

  it("destroy() keeps a held identify() stored, and the destroyed instance's listener changes nothing", async () => {
    helloAnswer['sdk.profiles.v1'] = false
    const { destroy, identify, init } = await importPug()
    init('project-id', GRANTED)
    await identify('user-1')

    destroy()
    helloAnswer['sdk.profiles.v1'] = true
    helloChanged()
    await settle()

    expect(unaryCallSpy).not.toHaveBeenCalled()
    expect(transportSpies.resume).not.toHaveBeenCalled()
    expect(localStorage.getItem(makeStorageKey('project-id', 'kept_identify'))).toContain('"user-1"')
  })

  it('a Hello answering after destroy() changes nothing', async () => {
    holdFirstHello()
    const { destroy, identify, init } = await importPug()
    init('project-id', GRANTED)
    const waiting = identify('user-1')

    destroy()
    answerFirstHello()
    helloChanged()
    await waiting

    expect(unaryCallSpy).not.toHaveBeenCalled()
    expect(transportSpies.resume).not.toHaveBeenCalled()
  })

  // After reset() the anonymous id is the next user's; sending would link it to the outgoing one.
  it('drops an identify() still waiting for the first answer when reset() runs meanwhile', async () => {
    holdFirstHello()
    const { identify, init, reset } = await importPug()
    init('project-id', GRANTED)
    const waiting = identify('user-1')

    reset()
    answerFirstHello()
    await waiting

    expect(unaryCallSpy).not.toHaveBeenCalled()
  })

  it('drops an identify() still waiting for the first answer when consent was withdrawn meanwhile', async () => {
    holdFirstHello()
    const { identify, init, optInTracking, optOutTracking } = await importPug()
    init('project-id', GRANTED)
    const waiting = identify('user-1')

    optOutTracking()
    optInTracking()
    answerFirstHello()
    await waiting

    expect(unaryCallSpy).not.toHaveBeenCalled()
  })

  it('asks Hello again when identify() is answered unimplemented, and holds the call if Hello now says hold', async () => {
    const err = await unimplemented()
    unaryCallSpy.mockImplementationOnce(() => Promise.reject(err))
    helloSpies.recheck.mockImplementationOnce(async () => {
      helloAnswer['sdk.profiles.v1'] = false
      return true
    })
    const { identify, init } = await importPug()
    init('project-id', GRANTED)

    await identify('user-1')
    expect(helloSpies.recheck).toHaveBeenCalledOnce()
    expect(logSpies.error).not.toHaveBeenCalledWith('Failed to identify:', err)

    helloAnswer['sdk.profiles.v1'] = true
    helloChanged()
    await settle()
    expect(unaryCallSpy).toHaveBeenCalledTimes(2)
    expect(unaryCallSpy.mock.calls[1][3]).toMatchObject({ externalId: 'user-1' })
    expect(markIdentified).toHaveBeenCalledWith('user-1')
  })

  it('keeps a newer identify() held while Hello was asked again, over the older one answered unimplemented', async () => {
    const err = await unimplemented()
    unaryCallSpy.mockImplementationOnce(() => Promise.reject(err))
    let answerRecheck = () => {}
    helloSpies.recheck.mockImplementationOnce(
      () =>
        new Promise<boolean>(resolve => {
          helloAnswer['sdk.profiles.v1'] = false
          answerRecheck = () => resolve(true)
        }),
    )
    const { identify, init } = await importPug()
    init('project-id', GRANTED)

    const older = identify('user-1')
    await settle()
    await identify('user-2')
    answerRecheck()
    await older

    helloAnswer['sdk.profiles.v1'] = true
    helloChanged()
    await settle()
    expect(unaryCallSpy).toHaveBeenCalledTimes(2)
    expect(unaryCallSpy.mock.calls[1][3]).toMatchObject({ externalId: 'user-2' })
  })

  it('keeps an identify() answered unimplemented whose re-ask fails, and sends it when Hello next settles', async () => {
    const err = await unimplemented()
    unaryCallSpy.mockImplementationOnce(() => Promise.reject(err))
    helloSpies.recheck.mockImplementationOnce(async () => false)
    const { identify, init } = await importPug()
    init('project-id', GRANTED)

    await identify('user-1')
    expect(helloSpies.recheck).toHaveBeenCalledOnce()
    expect(unaryCallSpy).toHaveBeenCalledOnce()
    expect(logSpies.error).not.toHaveBeenCalledWith('Failed to identify:', err)

    // Hello's next settled ask, answered or failed, sends it again on the last answer.
    helloChanged()
    await settle()
    expect(unaryCallSpy).toHaveBeenCalledTimes(2)
    expect(unaryCallSpy.mock.calls[1][3]).toMatchObject({ externalId: 'user-1' })
    expect(markIdentified).toHaveBeenCalledWith('user-1')
  })

  it('two identify() calls answered unimplemented through one failed re-ask keep the newer', async () => {
    const err = await unimplemented()
    unaryCallSpy.mockImplementationOnce(() => Promise.reject(err)).mockImplementationOnce(() => Promise.reject(err))
    let failReask = () => {}
    const reask = new Promise<boolean>(resolve => {
      failReask = () => resolve(false)
    })
    // Both join the one ask in flight, as they do Hello's.
    helloSpies.recheck.mockImplementation(() => reask)
    const { identify, init } = await importPug()
    init('project-id', GRANTED)

    const older = identify('user-1')
    await settle()
    const newer = identify('user-2')
    await settle()
    failReask()
    await Promise.all([older, newer])
    expect(logSpies.error).not.toHaveBeenCalledWith('Failed to identify:', err)

    helloChanged()
    await settle()
    expect(unaryCallSpy).toHaveBeenCalledTimes(3)
    expect(unaryCallSpy.mock.calls[2][3]).toMatchObject({ externalId: 'user-2' })
  })

  it('an identify() answered unimplemented gives way to a newer identify() that went out during its re-ask', async () => {
    const err = await unimplemented()
    unaryCallSpy.mockImplementationOnce(() => Promise.reject(err))
    let failReask = () => {}
    helloSpies.recheck.mockImplementationOnce(
      () =>
        new Promise<boolean>(resolve => {
          failReask = () => resolve(false)
        }),
    )
    const { identify, init } = await importPug()
    init('project-id', GRANTED)

    const older = identify('user-1')
    await settle()
    await identify('user-2')
    failReask()
    await older
    expect(logSpies.error).not.toHaveBeenCalledWith('Failed to identify:', err)

    // Nothing was kept, so user-2 stands.
    helloChanged()
    await settle()
    expect(unaryCallSpy).toHaveBeenCalledTimes(2)
    expect(markIdentified).toHaveBeenLastCalledWith('user-2')
  })

  it('a kept identify() gives way to a newer one that goes out', async () => {
    const err = await unimplemented()
    unaryCallSpy.mockImplementationOnce(() => Promise.reject(err))
    helloSpies.recheck.mockImplementationOnce(async () => false)
    const { identify, init } = await importPug()
    init('project-id', GRANTED)

    await identify('user-1')
    await identify('user-2')
    expect(unaryCallSpy).toHaveBeenCalledTimes(2)

    // Hello's next settle finds nothing kept, so user-2 stands.
    helloChanged()
    await settle()
    expect(unaryCallSpy).toHaveBeenCalledTimes(2)
    expect(markIdentified).toHaveBeenLastCalledWith('user-2')
  })

  it('a newer identify() replaces a kept one as soon as it is made', async () => {
    const err = await unimplemented()
    unaryCallSpy.mockImplementationOnce(() => Promise.reject(err))
    helloSpies.recheck.mockImplementationOnce(async () => false)
    const { identify, init } = await importPug()
    init('project-id', GRANTED)
    await identify('user-1')

    // Hello settles while the newer call waits for its answer: the call it replaced isn't sent again.
    const newer = identify('user-2')
    helloChanged()
    await newer
    await settle()

    expect(sentIds()).toEqual(['user-1', 'user-2'])
    expect(markIdentified).toHaveBeenCalledOnce()
    expect(markIdentified).toHaveBeenCalledWith('user-2')
  })

  it('an identify() that finds Hello holding is not kept once a newer one was made', async () => {
    helloAnswer['sdk.profiles.v1'] = false
    const { identify, init } = await importPug()
    init('project-id', GRANTED)

    // Both wait for Hello's answer, and the hold ends between the two being decided.
    const older = identify('user-1')
    queueMicrotask(() => {
      helloAnswer['sdk.profiles.v1'] = true
      helloChanged()
    })
    const newer = identify('user-2')
    await Promise.all([older, newer])
    await settle()

    expect(sentIds()).toEqual(['user-2'])
  })

  it('logs an identify() answered unimplemented as before when Hello still says it may run', async () => {
    const err = await unimplemented()
    unaryCallSpy.mockImplementationOnce(() => Promise.reject(err))
    const { identify, init } = await importPug()
    init('project-id', GRANTED)

    await identify('user-1')

    expect(helloSpies.recheck).toHaveBeenCalledOnce()
    expect(logSpies.error).toHaveBeenCalledWith('Failed to identify:', err)
    expect(markIdentified).not.toHaveBeenCalled()
  })

  it('drops an identify() answered unimplemented after reset() at debug, logging no error', async () => {
    const err = await unimplemented()
    unaryCallSpy.mockImplementationOnce(() => Promise.reject(err))
    const { identify, init, reset } = await importPug()
    init('project-id', GRANTED)
    helloSpies.recheck.mockImplementationOnce(async () => {
      reset()
      return false
    })

    await identify('user-1')

    expect(logSpies.error).not.toHaveBeenCalled()
    expect(logSpies.debug).toHaveBeenCalledWith(
      'identify() dropped: reset(), destroy() or a consent change ran while the server was asked again.',
    )
    // Not kept for the identity reset() removed: Hello's next settle sends nothing.
    helloChanged()
    await settle()
    expect(unaryCallSpy).toHaveBeenCalledOnce()
  })

  it('an opt-out during the re-ask of an identify answered unimplemented drops it', async () => {
    const err = await unimplemented()
    unaryCallSpy.mockImplementationOnce(() => Promise.reject(err))
    const { identify, init, optInTracking, optOutTracking } = await importPug()
    init('project-id', GRANTED)
    // Consent leaves, and comes back, while the server is asked again.
    helloSpies.recheck.mockImplementationOnce(async () => {
      optOutTracking()
      optInTracking()
      return false
    })

    await identify('user-1')

    expect(logSpies.error).not.toHaveBeenCalled()
    expect(logSpies.debug).toHaveBeenCalledWith(
      'identify() dropped: reset(), destroy() or a consent change ran while the server was asked again.',
    )
    // Not kept, so Hello's next settle sends nothing, consent granted or not.
    helloChanged()
    await settle()
    expect(unaryCallSpy).toHaveBeenCalledOnce()
  })

  describe('kept identify', () => {
    const KEPT = makeStorageKey('project-id', 'kept_identify')
    type Stored = { format: number; calls: Array<Record<string, unknown>> }
    const kept = () => JSON.parse(localStorage.getItem(KEPT) ?? 'null') as Stored | null
    const keptIds = () => kept()?.calls.map(call => call.externalId) ?? []
    // Calls an earlier page left, made under anon-old by a tab that is gone.
    const storeKept = (...calls: Array<Record<string, unknown>>) =>
      localStorage.setItem(
        KEPT,
        JSON.stringify({
          format: 1,
          calls: calls.map((more, i) => ({
            id: `stored-${i}`,
            externalId: `user-${i + 1}`,
            traits: {},
            anonymousId: 'anon-old',
            tab: 'gone',
            ...more,
          })),
        }),
      )
    const sent = (i: number) => unaryCallSpy.mock.calls[i][3] as { anonymousId: string; deviceId: string }
    const DENIED_BY_CHOICE = {
      apiKey: 'api-key',
      autoCapture: false,
      trackingConsent: { initial: 'granted', persist: true },
    } as const
    // This file clears mocks between tests but never restores spies, so a spy on the setup's localStorage
    // object would outlive its test: each test here restores its own.
    const spies: Array<{ mockRestore(): void }> = []
    const spyOnStorage = (method: 'getItem' | 'setItem') => {
      const spy = vi.spyOn(localStorage, method)
      spies.push(spy)
      return spy
    }
    afterEach(() => {
      for (const spy of spies.splice(0)) {
        spy.mockRestore()
      }
      vi.mocked(isTabLive).mockImplementation(() => false)
      vi.mocked(currentTabId).mockImplementation(() => 'tab-1')
    })
    // A call claimed from a gone tab goes once its claim has held for the settle window.
    const claimSettled = () => new Promise(resolve => setTimeout(resolve, 150))
    const storedAs = (tab: string) => {
      const stored = kept()
      localStorage.setItem(KEPT, JSON.stringify({ ...stored, calls: stored?.calls.map(call => ({ ...call, tab })) }))
    }

    it('a call made while Hello holds survives a reload', async () => {
      helloAnswer['sdk.profiles.v1'] = false
      const { destroy, identify, init } = await importPug()
      init('project-id', GRANTED)
      await identify('user-1')
      expect(keptIds()).toEqual(['user-1'])

      destroy()
      // The next page load is a tab of its own.
      vi.mocked(currentTabId).mockImplementation(() => 'tab-2')
      helloAnswer['sdk.profiles.v1'] = true
      init('project-id', GRANTED)
      await claimSettled()

      expect(sentIds()).toEqual(['user-1'])
      expect(localStorage.getItem(KEPT)).toBeNull()
    })

    it('an identify in dryRun stores nothing', async () => {
      // Held, a stored call would stay stored, and a later page would send it.
      helloAnswer['sdk.profiles.v1'] = false
      const { identify, init } = await importPug()
      init('project-id', { ...GRANTED, dryRun: true })

      await identify('user-1')

      expect(localStorage.getItem(KEPT)).toBeNull()
      expect(unaryCallSpy).not.toHaveBeenCalled()
    })

    it('a call made after an identify landed under its id is stored without it', async () => {
      vi.mocked(isIdentified).mockReturnValue(true)
      helloAnswer['sdk.profiles.v1'] = false
      const { identify, init } = await importPug()
      init('project-id', GRANTED)

      await identify('user-2')

      expect(kept()?.calls).toEqual([expect.objectContaining({ externalId: 'user-2', anonymousId: '' })])
      expect(kept()?.calls[0]).not.toHaveProperty('deviceId')
    })

    it('a restored identify goes before a newer one', async () => {
      storeKept({})
      helloAnswer['sdk.profiles.v1'] = false
      const { identify, init } = await importPug()
      init('project-id', GRANTED)
      await identify('user-2')
      await claimSettled()
      expect(keptIds()).toEqual(['user-1', 'user-2'])

      helloAnswer['sdk.profiles.v1'] = true
      helloChanged()
      await settle()

      expect(sentIds()).toEqual(['user-1', 'user-2'])
      expect(sent(0).anonymousId).toBe('anon-old')
      expect(sent(1).anonymousId).toBe('anonymous-id')
      expect(localStorage.getItem(KEPT)).toBeNull()
    })

    it('the call behind a restored identify goes without the id it landed with', async () => {
      storeKept({}, {})
      const { init } = await importPug()
      init('project-id', GRANTED)
      await claimSettled()

      expect(sentIds()).toEqual(['user-1', 'user-2'])
      expect(sent(0).anonymousId).toBe('anon-old')
      expect(sent(1).anonymousId).toBe('')
      expect(markIdentified).not.toHaveBeenCalled()
      expect(localStorage.getItem(KEPT)).toBeNull()
    })

    it('a restored identify answered unimplemented stays first, stored without sent', async () => {
      const err = await unimplemented()
      unaryCallSpy.mockImplementationOnce(() => Promise.reject(err))
      helloSpies.recheck.mockImplementationOnce(async () => false)
      storeKept({})
      helloAnswer['sdk.profiles.v1'] = false
      const { identify, init } = await importPug()
      init('project-id', GRANTED)
      await identify('user-2')
      await claimSettled()

      helloAnswer['sdk.profiles.v1'] = true
      helloChanged()
      await settle()
      expect(keptIds()).toEqual(['user-1', 'user-2'])
      expect(kept()?.calls[0]).not.toHaveProperty('sent')

      helloChanged()
      await settle()
      expect(sentIds()).toEqual(['user-1', 'user-1', 'user-2'])
      expect(localStorage.getItem(KEPT)).toBeNull()
    })

    it('identify sends use keepalive', async () => {
      const { identify, init } = await importPug()
      init('project-id', GRANTED)

      await identify('user-1')

      expect(unaryCallSpy.mock.calls[0][5]).toBe(true)
    })

    it('init() restores the stored calls once per client', async () => {
      const err = await unimplemented()
      let answer = (_: unknown) => {}
      unaryCallSpy.mockImplementationOnce(() => new Promise((_, reject) => (answer = reject)))
      helloSpies.recheck.mockImplementationOnce(async () => false)
      storeKept({})
      const { init } = await importPug()
      init('project-id', GRANTED)
      await claimSettled()
      expect(sentIds()).toEqual(['user-1'])

      init('project-id', GRANTED)
      answer(err)
      await settle()

      // Still first and stored: the second init() left the call in flight alone.
      expect(keptIds()).toEqual(['user-1'])
      expect(kept()?.calls[0]).not.toHaveProperty('sent')
    })

    it('re-granting consent restores nothing', async () => {
      const { init, optInTracking, setTrackingConsent } = await importPug()
      init('project-id', GRANTED)
      setTrackingConsent('cookieless')
      storeKept({})

      optInTracking()
      await claimSettled()

      expect(unaryCallSpy).not.toHaveBeenCalled()
      expect(kept()?.calls).toEqual([expect.objectContaining({ externalId: 'user-1', tab: 'gone' })])
    })

    it('dryRun leaves a stored identify alone', async () => {
      storeKept({})
      const stored = localStorage.getItem(KEPT)
      const { destroy, init } = await importPug()
      init('project-id', { ...GRANTED, dryRun: true })
      await settle()
      destroy()

      expect(unaryCallSpy).not.toHaveBeenCalled()
      expect(localStorage.getItem(KEPT)).toBe(stored)
    })

    it('a format-2 value survives a load', async () => {
      const raw = JSON.stringify({ format: 2, calls: [{ anything: true }] })
      localStorage.setItem(KEPT, raw)
      const { init } = await importPug()

      init('project-id', GRANTED)
      await settle()

      expect(unaryCallSpy).not.toHaveBeenCalled()
      expect(localStorage.getItem(KEPT)).toBe(raw)
    })

    it('reset() removes the stored identify', async () => {
      helloAnswer['sdk.profiles.v1'] = false
      const { identify, init, reset } = await importPug()
      init('project-id', GRANTED)
      await identify('user-1')

      reset()

      expect(localStorage.getItem(KEPT)).toBeNull()
    })

    it('an opt-out removes the stored identify', async () => {
      helloAnswer['sdk.profiles.v1'] = false
      const { identify, init, optOutTracking } = await importPug()
      init('project-id', GRANTED)
      await identify('user-1')

      optOutTracking()

      expect(localStorage.getItem(KEPT)).toBeNull()
    })

    it('leaving granted for cookieless drops the stored identify', async () => {
      helloAnswer['sdk.profiles.v1'] = false
      const { identify, init, setTrackingConsent } = await importPug()
      init('project-id', GRANTED)
      await identify('user-1')

      setTrackingConsent('cookieless')

      expect(localStorage.getItem(KEPT)).toBeNull()
    })

    it('a recorded denial at init drops the stored identify', async () => {
      const { destroy, init, optOutTracking } = await importPug()
      init('project-id', DENIED_BY_CHOICE)
      optOutTracking()
      destroy()
      storeKept({})

      init('project-id', DENIED_BY_CHOICE)
      await settle()

      expect(localStorage.getItem(KEPT)).toBeNull()
      expect(unaryCallSpy).not.toHaveBeenCalled()
    })

    it('a denial by default at init drops the stored identify', async () => {
      storeKept({})
      const { init } = await importPug()

      init('project-id', { ...GRANTED, trackingConsent: 'denied' })
      await settle()

      expect(localStorage.getItem(KEPT)).toBeNull()
    })

    it('cookieless reads nothing and stores nothing', async () => {
      const getItem = spyOnStorage('getItem')
      const setItem = spyOnStorage('setItem')
      const { identify, init } = await importPug()
      init('project-id', { ...GRANTED, trackingConsent: 'cookieless' })

      await identify('user-1')

      expect(getItem.mock.calls.filter(([key]) => key === KEPT)).toEqual([])
      expect(setItem.mock.calls.filter(([key]) => key === KEPT)).toEqual([])
    })

    it('destroy() keeps the stored identify', async () => {
      helloAnswer['sdk.profiles.v1'] = false
      const { destroy, identify, init } = await importPug()
      init('project-id', GRANTED)
      await identify('user-1')

      destroy()

      expect(keptIds()).toEqual(['user-1'])
      expect(logSpies.debug).toHaveBeenCalledWith('destroy() kept identify() for the next init().')
    })

    it('an answer after destroy() changes nothing', async () => {
      let land = () => {}
      unaryCallSpy.mockImplementationOnce(() => new Promise<object>(resolve => (land = () => resolve({}))))
      const { destroy, identify, init } = await importPug()
      init('project-id', GRANTED)
      void identify('user-1')
      await settle()
      const stored = localStorage.getItem(KEPT)
      destroy()
      logSpies.debug.mockClear()

      land()
      await settle()

      expect(markIdentified).not.toHaveBeenCalled()
      expect(localStorage.getItem(KEPT)).toBe(stored)
      expect(logSpies.debug).not.toHaveBeenCalled()
    })

    it("a claim of a gone tab's call waits the settle window, then goes", async () => {
      storeKept({})
      const { init } = await importPug()
      init('project-id', GRANTED)
      await settle()
      expect(unaryCallSpy).not.toHaveBeenCalled()

      await claimSettled()

      expect(sentIds()).toEqual(['user-1'])
    })

    it("another tab's claim written during the window makes this tab back off", async () => {
      storeKept({})
      const { init } = await importPug()
      init('project-id', GRANTED)
      await settle()
      // Another tab, live, claimed the same call after this one did, inside the window: its write came last.
      vi.mocked(isTabLive).mockImplementation(tab => tab === 'other')
      storedAs('other')

      await claimSettled()

      expect(unaryCallSpy).not.toHaveBeenCalled()
      expect(kept()?.calls[0].tab).toBe('other')
    })

    it("a live tab's call is left to it", async () => {
      vi.mocked(isTabLive).mockImplementation(tab => tab === 'live')
      storeKept({ tab: 'live' })
      const stored = localStorage.getItem(KEPT)
      const { init } = await importPug()

      init('project-id', GRANTED)
      await claimSettled()

      expect(unaryCallSpy).not.toHaveBeenCalled()
      expect(localStorage.getItem(KEPT)).toBe(stored)
    })

    it("a gone tab's sent call is removed, not sent again", async () => {
      storeKept({ sent: true })
      const { init } = await importPug()

      init('project-id', GRANTED)
      await claimSettled()

      expect(unaryCallSpy).not.toHaveBeenCalled()
      expect(localStorage.getItem(KEPT)).toBeNull()
    })

    it('the owner reads the stored calls again before dispatch', async () => {
      helloAnswer['sdk.profiles.v1'] = false
      const { identify, init } = await importPug()
      init('project-id', GRANTED)
      await identify('user-1')
      vi.mocked(isTabLive).mockImplementation(tab => tab === 'other')
      storedAs('other')

      helloAnswer['sdk.profiles.v1'] = true
      helloChanged()
      await settle()

      expect(unaryCallSpy).not.toHaveBeenCalled()
    })

    it('a call is marked sent before it goes', async () => {
      let land = () => {}
      unaryCallSpy.mockImplementationOnce(() => new Promise<object>(resolve => (land = () => resolve({}))))
      const { identify, init } = await importPug()
      init('project-id', GRANTED)
      void identify('user-1')
      await settle()

      expect(kept()?.calls[0]).toMatchObject({ externalId: 'user-1', sent: true })
      land()
      await settle()
      expect(localStorage.getItem(KEPT)).toBeNull()
    })

    // Two tabs that open together can lose one's registry entry. The other then takes that tab for gone,
    // and can claim a call it has out from a read made before the sent mark: its write erases the mark.
    const holdSend = () => {
      const held = { land: () => {} }
      unaryCallSpy.mockImplementationOnce(() => new Promise<object>(resolve => (held.land = () => resolve({}))))
      return held
    }
    const writtenByOther = (...calls: Array<Record<string, unknown>>) => {
      vi.mocked(isTabLive).mockImplementation(tab => tab === 'other')
      if (calls.length === 0) {
        localStorage.removeItem(KEPT)
      } else {
        localStorage.setItem(KEPT, JSON.stringify({ format: 1, calls }))
      }
      window.dispatchEvent(new StorageEvent('storage', { key: KEPT }))
    }

    it('a call this tab has out is claimed back from a tab that took this one for gone', async () => {
      const held = holdSend()
      const { identify, init } = await importPug()
      init('project-id', GRANTED)
      void identify('user-1')
      await settle()
      const out = kept()?.calls[0]

      writtenByOther({ ...out, tab: 'other', sent: undefined, restored: true })

      // Exactly the record this tab stored: its tab, sent, and no restored mark.
      expect(kept()?.calls).toEqual([out])
      held.land()
      await settle()
      expect(sentIds()).toEqual(['user-1'])
      expect(localStorage.getItem(KEPT)).toBeNull()
    })

    it('a claim back keeps the order and the calls this tab has not sent', async () => {
      const held = holdSend()
      storeKept({})
      const { identify, init } = await importPug()
      init('project-id', GRANTED)
      await claimSettled()
      await identify('user-2')
      const [out, latest] = kept()?.calls ?? []

      writtenByOther({ ...out, tab: 'other', sent: undefined }, { ...latest, tab: 'other' })

      expect(kept()?.calls).toEqual([out, { ...latest, tab: 'other' }])
      held.land()
      await settle()
      expect(sentIds()).toEqual(['user-1'])
    })

    it('a call this tab has out that another tab marked sent there is not written back', async () => {
      const held = holdSend()
      const { identify, init } = await importPug()
      init('project-id', GRANTED)
      void identify('user-1')
      await settle()
      const out = kept()?.calls[0]

      writtenByOther({ ...out, tab: 'other' })

      expect(kept()?.calls).toEqual([{ ...out, tab: 'other' }])
      held.land()
      await settle()
    })

    it("a call this tab hasn't sent that another tab claimed is left to that tab", async () => {
      helloAnswer['sdk.profiles.v1'] = false
      const { identify, init } = await importPug()
      init('project-id', GRANTED)
      await identify('user-1')
      const waiting = kept()?.calls[0]

      writtenByOther({ ...waiting, tab: 'other' })

      expect(kept()?.calls).toEqual([{ ...waiting, tab: 'other' }])
    })

    it('a call this tab has out that another tab removed is not written back', async () => {
      const held = holdSend()
      const { identify, init } = await importPug()
      init('project-id', GRANTED)
      void identify('user-1')
      await settle()

      writtenByOther()

      expect(localStorage.getItem(KEPT)).toBeNull()
      held.land()
      await settle()
      expect(sentIds()).toEqual(['user-1'])
      expect(localStorage.getItem(KEPT)).toBeNull()
    })

    // A tab that held a call crashed: live at init, its entry goes stale afterwards.
    const crashedThenStale = async () => {
      let alive = true
      vi.mocked(isTabLive).mockImplementation(tab => tab === 'crashed' && alive)
      storeKept({ tab: 'crashed' })
      const pug = await importPug()
      pug.init('project-id', GRANTED)
      await claimSettled()
      expect(unaryCallSpy).not.toHaveBeenCalled()
      alive = false
      return pug
    }

    it("a stale tab's call is taken over on identify()", async () => {
      const { identify } = await crashedThenStale()

      await identify('user-2')
      await claimSettled()

      expect(sentIds()).toEqual(['user-1', 'user-2'])
    })

    it("a stale tab's call is taken over on a storage event", async () => {
      await crashedThenStale()

      window.dispatchEvent(new StorageEvent('storage', { key: KEPT }))
      await claimSettled()

      expect(sentIds()).toEqual(['user-1'])
    })

    it("a stale tab's call is taken over on this tab's heartbeat", async () => {
      await crashedThenStale()

      vi.mocked(onTabHeartbeat).mock.calls.at(-1)?.[0]?.()
      await claimSettled()

      expect(sentIds()).toEqual(['user-1'])
    })

    it('a storage event for another key is ignored, and one with no key is not', async () => {
      await crashedThenStale()

      window.dispatchEvent(new StorageEvent('storage', { key: 'some_other_key' }))
      await claimSettled()
      expect(unaryCallSpy).not.toHaveBeenCalled()

      window.dispatchEvent(new StorageEvent('storage', { key: null }))
      await claimSettled()
      expect(sentIds()).toEqual(['user-1'])
    })

    it('the latest goes once the restored call ahead of it lands in another tab', async () => {
      vi.mocked(isTabLive).mockImplementation(tab => tab === 'other')
      storeKept({ tab: 'other', restored: true })
      const { identify, init } = await importPug()
      init('project-id', GRANTED)
      await identify('user-2')
      expect(unaryCallSpy).not.toHaveBeenCalled()

      // It lands there: that tab removes it, and this tab hears of it.
      const stored = kept()
      localStorage.setItem(KEPT, JSON.stringify({ ...stored, calls: stored?.calls.slice(1) }))
      window.dispatchEvent(new StorageEvent('storage', { key: KEPT }))
      await settle()

      expect(sentIds()).toEqual(['user-2'])
    })

    it("a newer latest from another tab replaces this tab's latest", async () => {
      vi.mocked(isTabLive).mockImplementation(tab => tab === 'other')
      helloAnswer['sdk.profiles.v1'] = false
      const { identify, init } = await importPug()
      init('project-id', GRANTED)
      await identify('user-1')
      localStorage.setItem(
        KEPT,
        JSON.stringify({
          format: 1,
          calls: [{ id: 'theirs', externalId: 'user-9', traits: {}, anonymousId: 'anonymous-id', tab: 'other' }],
        }),
      )
      window.dispatchEvent(new StorageEvent('storage', { key: KEPT }))

      helloAnswer['sdk.profiles.v1'] = true
      helloChanged()
      await settle()

      expect(unaryCallSpy).not.toHaveBeenCalled()
    })

    it('throwing storage falls back to memory', async () => {
      const setItem = localStorage.setItem.bind(localStorage)
      spyOnStorage('setItem').mockImplementation((key, value) => {
        if (key === KEPT) {
          throw new Error('QuotaExceededError')
        }
        setItem(key, value)
      })
      helloAnswer['sdk.profiles.v1'] = false
      const { identify, init } = await importPug()
      init('project-id', GRANTED)
      await identify('user-1')

      helloAnswer['sdk.profiles.v1'] = true
      helloChanged()
      await settle()

      expect(sentIds()).toEqual(['user-1'])
    })
  })
})

describe('tracking consent persistence', () => {
  const CONSENT_KEY = makeStorageKey('project-id', 'consent')

  it('persists consent across a destroy / re-init cycle', async () => {
    const { destroy, getTrackingConsent, init, optOutTracking } = await importPug()

    init('project-id', {
      apiKey: 'api-key',
      autoCapture: false,
      trackingConsent: { initial: 'granted', persist: true },
    })
    optOutTracking()
    expect(storedValue(localStorage.getItem(CONSENT_KEY))).toBe('denied')

    destroy()

    init('project-id', {
      apiKey: 'api-key',
      autoCapture: false,
      trackingConsent: { initial: 'granted', persist: true },
    })
    expect(getTrackingConsent()).toBe('denied')
  })

  it('restores granted over a denied default after opt-in and re-init', async () => {
    const { destroy, getTrackingConsent, init, optInTracking } = await importPug()

    init('project-id', {
      apiKey: 'api-key',
      autoCapture: false,
      trackingConsent: { initial: 'denied', persist: true },
    })
    optInTracking()
    expect(storedValue(localStorage.getItem(CONSENT_KEY))).toBe('granted')

    destroy()

    init('project-id', {
      apiKey: 'api-key',
      autoCapture: false,
      trackingConsent: { initial: 'denied', persist: true },
    })
    expect(getTrackingConsent()).toBe('granted')
  })

  it('does not persist consent when persist is not set', async () => {
    const { init, optOutTracking } = await importPug()

    init('project-id', { apiKey: 'api-key', autoCapture: false, trackingConsent: 'granted' })
    optOutTracking()

    expect(localStorage.getItem(CONSENT_KEY)).toBeNull()
  })

  it('reset does not clear persisted consent', async () => {
    const { init, optOutTracking, reset } = await importPug()

    init('project-id', {
      apiKey: 'api-key',
      autoCapture: false,
      trackingConsent: { initial: 'granted', persist: true },
    })
    optOutTracking()
    expect(storedValue(localStorage.getItem(CONSENT_KEY))).toBe('denied')

    reset()

    expect(storedValue(localStorage.getItem(CONSENT_KEY))).toBe('denied')
  })
})

describe('endpoint and device-read hygiene', () => {
  it('warns when the endpoint is not https, since events would cross the network in the clear', async () => {
    const { init } = await importPug()
    init('project-id', { apiKey: 'api-key', autoCapture: false, endpoint: 'http://collector.example.com' })
    expect(logSpies.warn).toHaveBeenCalledWith(
      'endpoint "http://collector.example.com" is not https: events will be sent unencrypted.',
    )
  })

  it('stays quiet for https and for a local dev collector', async () => {
    const { init, destroy } = await importPug()
    init('project-id', { apiKey: 'api-key', autoCapture: false, endpoint: 'http://localhost:8080' })
    destroy()
    init('project-id', { apiKey: 'api-key', autoCapture: false, endpoint: 'https://api.pugs.dev' })
    expect(logSpies.warn).not.toHaveBeenCalledWith(expect.stringContaining('unencrypted'))
  })

  it('does not request high-entropy client hints while consent is denied', async () => {
    const { init } = await importPug()
    init('project-id', { apiKey: 'api-key', autoCapture: false, trackingConsent: 'denied' })
    // Reading device characteristics for a user who is not being tracked buys nothing and is a
    // device read in its own right.
    expect(initUserAgentData).not.toHaveBeenCalled()
  })

  it('warms client hints once consent allows tracking', async () => {
    const { init, optInTracking } = await importPug()
    init('project-id', { apiKey: 'api-key', autoCapture: false, trackingConsent: 'denied' })
    optInTracking()
    expect(initUserAgentData).toHaveBeenCalled()
  })

  it('warns and keeps the default list when redactUrlParams is malformed', async () => {
    const { init } = await importPug()
    init('project-id', { apiKey: 'api-key', autoCapture: false, redactUrlParams: 'token' as never })
    expect(logSpies.warn).toHaveBeenCalledWith(
      'redactUrlParams must be an array of strings or `false`; using the default redaction list.',
    )
  })

  it('warns and keeps the default list when redactUrlParams mixes in non-strings', async () => {
    // ['email', 42] out of data-options JSON: without the per-element check this fell through to
    // configureUrlRedaction, whose String(p) coercion silently turned "reject the malformed list"
    // into "redact a param named 42", with the default list gone.
    const { init } = await importPug()
    init('project-id', { apiKey: 'api-key', autoCapture: false, redactUrlParams: ['email', 42] as never })
    expect(logSpies.warn).toHaveBeenCalledWith(
      'redactUrlParams must be an array of strings or `false`; using the default redaction list.',
    )
    expect(scrubUrl('https://x.com/?token=abc')).toBe('https://x.com/?token=redacted')
  })

  it('does not re-warm client hints when consent is re-asserted', async () => {
    const { init, setTrackingConsent } = await importPug()
    init('project-id', { apiKey: 'api-key', autoCapture: false, trackingConsent: 'granted' })
    vi.mocked(initUserAgentData).mockClear()
    // initUserAgentData clears the hint cache synchronously and refills it asynchronously, so a CMP
    // restating a state it already holds would drop $osVersion/$device from every event in between.
    setTrackingConsent('granted')
    expect(initUserAgentData).not.toHaveBeenCalled()
  })

  it('wires redactUrlParams through to the scrubber', async () => {
    const { init } = await importPug()
    init('project-id', { apiKey: 'api-key', autoCapture: false, redactUrlParams: ['orderid'] })
    expect(scrubUrl('https://x.com/?orderId=7&token=abc')).toBe('https://x.com/?orderId=redacted&token=abc')
  })

  it('captures URLs verbatim when redactUrlParams is false', async () => {
    const { init } = await importPug()
    init('project-id', { apiKey: 'api-key', autoCapture: false, redactUrlParams: false })
    expect(scrubUrl('https://x.com/?token=abc')).toBe('https://x.com/?token=abc')
  })

  it('warns and keeps the default list when redactUrlParams is empty', async () => {
    // An empty list matches nothing, so it silently disables redaction exactly like `false`, and
    // `userList.filter(...)` coming up empty is how you reach it without meaning to.
    const { init } = await importPug()
    init('project-id', { apiKey: 'api-key', autoCapture: false, redactUrlParams: [] })
    expect(logSpies.warn).toHaveBeenCalledWith(expect.stringContaining('redactUrlParams is empty'))
    expect(scrubUrl('https://x.com/?token=abc')).toBe('https://x.com/?token=redacted')
  })

  it('restores the default redaction list on destroy()', async () => {
    const { init, destroy } = await importPug()
    init('project-id', { apiKey: 'api-key', autoCapture: false, redactUrlParams: false })
    destroy()
    expect(scrubUrl('https://x.com/?token=abc')).toBe('https://x.com/?token=redacted')
  })
})

describe('beforeSend wiring', () => {
  type SentEvent = {
    autoProperties: Record<string, { value: { value: unknown } }>
    customProperties: Record<string, { value: { value: unknown } }>
  }

  it('applies init({ beforeSend }) to outgoing events', async () => {
    const { init, track } = await importPug()

    init('project-id', {
      apiKey: 'api-key',
      autoCapture: false,
      beforeSend: e => {
        delete e.customProperties.ssn
        return e
      },
    })
    track('signup', { ssn: '123-45-6789', plan: 'pro' })

    const event = transportSpies.send.mock.calls[0][0] as SentEvent
    expect(event.customProperties.ssn).toBeUndefined()
    expect(event.customProperties.plan.value.value).toBe('pro')
  })

  it('can mask $url, the job sanitizeUrl used to do', async () => {
    const { init, track } = await importPug()
    type SentEvent = { autoProperties: Record<string, { value: { value: unknown } }> }

    init('project-id', {
      apiKey: 'api-key',
      autoCapture: false,
      beforeSend: e => {
        e.autoProperties.$url = 'REDACTED'
        return e
      },
    })
    track('signup')

    const event = transportSpies.send.mock.calls[0][0] as SentEvent
    expect(event.autoProperties.$url.value.value).toBe('REDACTED')
  })

  // A dropped event must not reach the transport at all: not queued, not beaconed later.
  it('never hands a dropped event to the transport', async () => {
    const { init, track } = await importPug()

    init('project-id', { apiKey: 'api-key', autoCapture: false, beforeSend: () => null })
    track('signup')

    expect(transportSpies.send).not.toHaveBeenCalled()
  })

  // A JS or one-tag install gets no compile error for the removed option, so without this the
  // migration is silent and URLs the integrator believes are masked start going out raw.
  it('warns when the removed sanitizeUrl option is still passed', async () => {
    const { init } = await importPug()

    init('project-id', { apiKey: 'api-key', autoCapture: false, sanitizeUrl: () => 'x' } as never)

    expect(logSpies.warn).toHaveBeenCalledWith(expect.stringContaining('sanitizeUrl was removed'))
  })

  it('stops applying the hook after a destroy / re-init without one', async () => {
    const { destroy, init, track } = await importPug()

    init('project-id', { apiKey: 'api-key', autoCapture: false, beforeSend: () => null })
    destroy()
    init('project-id', { apiKey: 'api-key', autoCapture: false })
    track('signup')

    expect(transportSpies.send).toHaveBeenCalledOnce()
  })
})

describe('crossSubdomainTracking wiring', () => {
  const CONSENT_KEY = makeStorageKey('project-id', 'consent')

  const capturedStore = () => {
    const store = vi.mocked(configureSession).mock.calls[0]?.[2]
    if (!store) {
      throw new Error('configureSession did not receive a persistent store')
    }
    return store
  }

  it('defaults to off (localStorage-only) and threads the same store into session and profile', async () => {
    const { init } = await importPug()

    init('project-id', { apiKey: 'api-key', autoCapture: false })

    const store = capturedStore()
    expect(vi.mocked(configureProfile)).toHaveBeenCalledWith('project-id', store, expect.any(Function))
    // The default is now off (per the threat model: cross-subdomain must be an explicit opt-in):
    // no cookie layer, so writes go to localStorage only, never document.cookie.
    store.setItem('__pug_wiring_probe__', 'v')
    expect(document.cookie).not.toContain('__pug_wiring_probe__')
    expect(storedValue(localStorage.getItem('__pug_wiring_probe__'))).toBe('v')
    expect(store.crossSubdomain).toBe(false)
  })

  it('forwards maxAgeDays to the store', async () => {
    // persistence.test.ts covers what the store does with it; nothing checked that init() hands it
    // over, so a site setting 390 for CNIL's 13 months would silently get 365.
    const { init } = await importPug()
    init('project-id', { apiKey: 'api-key', autoCapture: false, maxAgeDays: 30 })

    capturedStore().setItem('__pug_maxage_probe__', 'v')
    const ttl = (expiryOf(localStorage.getItem('__pug_maxage_probe__')) ?? 0) - Date.now()
    expect(ttl).toBeLessThanOrEqual(30 * 24 * 60 * 60 * 1000)
    expect(ttl).toBeGreaterThan(29 * 24 * 60 * 60 * 1000)
  })

  it('threads the store into consent so a persisted opt-out rides the cookie when enabled', async () => {
    const { init, optOutTracking } = await importPug()

    // Cross-subdomain must be explicitly enabled for consent to ride the cookie (default is off).
    init('project-id', {
      apiKey: 'api-key',
      autoCapture: false,
      crossSubdomainTracking: true,
      trackingConsent: { persist: true },
    })
    optOutTracking()

    // Tied to its key, not just present somewhere in the jar; the expiry separator is
    // percent-encoded in a cookie value.
    expect(document.cookie).toMatch(new RegExp(`${CONSENT_KEY}=\\d+%7Cdenied`))
  })

  it('crossSubdomainTracking: false builds a store without a cookie layer', async () => {
    const { init } = await importPug()

    init('project-id', { apiKey: 'api-key', autoCapture: false, crossSubdomainTracking: false })

    const store = capturedStore()
    store.setItem('__pug_wiring_probe__', 'v')
    expect(document.cookie).not.toContain('__pug_wiring_probe__')
    expect(storedValue(localStorage.getItem('__pug_wiring_probe__'))).toBe('v')
  })

  it('passes an explicit { domain } through to the cookie layer', async () => {
    const { init } = await importPug()

    init('project-id', { apiKey: 'api-key', autoCapture: false, crossSubdomainTracking: { domain: 'example.com' } })

    // localhost is not covered by example.com, so the layer warns and falls back to host-only,
    // proving the option reached the cookie layer intact.
    expect(logSpies.warn).toHaveBeenCalledWith(
      'crossSubdomainTracking domain "example.com" is not usable on "localhost"; using a host-only cookie instead.',
    )
  })
})

describe('cookieless mode', () => {
  it('track() sends identity-free flagged events and never touches session/profile', async () => {
    const { init, track } = await importPug()
    init('proj', { apiKey: 'k', trackingConsent: 'cookieless' })
    track('page_view')
    const [event] = transportSpies.send.mock.calls.at(-1) ?? []
    expect(event.cookieless).toBe(true)
    expect(event.distinctId).toBe('')
    expect(event.sessionId).toBe('')
    expect(vi.mocked(resolveSessionId)).not.toHaveBeenCalled()
    expect(vi.mocked(resolveDistinctId)).not.toHaveBeenCalled()
  })

  it('auto-capture listeners run in cookieless mode', async () => {
    const { init } = await importPug()
    init('proj', { apiKey: 'k', trackingConsent: 'cookieless', autoCapture: true })
    expect(trackerSpies.pageView).toHaveBeenCalled()
  })

  // Warn, not debug: isTrackingEnabled() returns true in cookieless mode, so the pre-flight check
  // integrators were told to use takes the branch and identifies nobody. A debug-gated message is
  // invisible to precisely the person debugging that.
  it('identify() warns once and drops in cookieless mode', async () => {
    const { init, identify } = await importPug()
    init('proj', { apiKey: 'k', trackingConsent: 'cookieless' })
    await identify('user@example.com')
    await identify('another@example.com')
    expect(unaryCallSpy).not.toHaveBeenCalled()
    expect(logSpies.warn).toHaveBeenCalledWith(expect.stringContaining('cookieless mode'))
    expect(logSpies.warn.mock.calls.filter(c => String(c[0]).includes('cookieless mode'))).toHaveLength(1)
  })

  it('identify() drops at debug level when consent is denied', async () => {
    const { init, identify } = await importPug()
    init('proj', { apiKey: 'k', trackingConsent: 'denied' })
    await identify('user@example.com')
    expect(unaryCallSpy).not.toHaveBeenCalled()
    expect(logSpies.debug).toHaveBeenCalledWith(expect.stringContaining('denied'))
  })

  // The server's Identify refuses these prefixes too; the client check fails fast, without a request.
  it.each([
    ['cookieless-', 'cookieless-42'],
    ['crawler-', 'crawler-42'],
  ])('identify() rejects an externalId using the reserved %s prefix', async (prefix, externalId) => {
    const { init, identify } = await importPug()
    init('proj', { apiKey: 'k', trackingConsent: 'granted' })
    await identify(externalId)
    expect(unaryCallSpy).not.toHaveBeenCalled()
    expect(logSpies.error).toHaveBeenCalledWith(expect.stringContaining(`reserved "${prefix}"`))
  })

  it('setTrackingConsent granted to cookieless purges identity; back to granted mints nothing eagerly', async () => {
    const { init, setTrackingConsent } = await importPug()
    init('proj', { apiKey: 'k', trackingConsent: 'granted' })
    setTrackingConsent('cookieless')
    expect(vi.mocked(clearProfile)).toHaveBeenCalled()
    expect(vi.mocked(clearSession)).toHaveBeenCalled()
    setTrackingConsent('granted')
    // Fresh identity is lazy: nothing resolves until the next event.
    expect(vi.mocked(resolveDistinctId)).not.toHaveBeenCalled()
  })

  it('isTrackingEnabled() is true in cookieless mode; getTrackingConsent() reports it', async () => {
    const { init, isTrackingEnabled, getTrackingConsent } = await importPug()
    init('proj', { apiKey: 'k', trackingConsent: 'cookieless' })
    expect(isTrackingEnabled()).toBe(true)
    expect(getTrackingConsent()).toBe('cookieless')
  })

  it('denied to cookieless starts listeners (reconcile turns capture on)', async () => {
    const { init, setTrackingConsent } = await importPug()
    init('proj', { apiKey: 'k', trackingConsent: 'denied', autoCapture: true })
    expect(trackerSpies.pageView).not.toHaveBeenCalled()
    setTrackingConsent('cookieless')
    expect(trackerSpies.pageView).toHaveBeenCalled()
  })

  it('does not purge the queue on a transition that arms capture, so the transition page_view survives', async () => {
    // The real page-view tracker fires its initial page_view synchronously inside setup, and the
    // transport enqueues synchronously. Two eras of the same protection: originally the purge ran
    // on every non-granted resolve, so it had to run *before* apply() or it destroyed exactly that
    // event. The drop predicate now scopes the purge to consent reductions (leaving granted, or
    // landing on denied), and no reduction arms a tracker, so on this transition the purge must
    // not run at all, which protects the same event more strongly than ordering did.
    const { init, setTrackingConsent } = await importPug()
    init('proj', { apiKey: 'k', trackingConsent: 'denied', autoCapture: true })
    trackerSpies.pageView.mockImplementationOnce(track => {
      ;(track as (kind: string) => void)('page_view')
      return cleanupSpies.pageView
    })
    transportSpies.purgeQueue.mockClear()
    transportSpies.send.mockClear()

    setTrackingConsent('cookieless')

    expect(transportSpies.send).toHaveBeenCalled()
    expect(transportSpies.purgeQueue).not.toHaveBeenCalled()
  })
})

describe('respectGpc wiring', () => {
  const withGpc = (value: unknown): void => {
    Object.defineProperty(navigator, 'globalPrivacyControl', { value, configurable: true })
  }

  afterEach(() => {
    Reflect.deleteProperty(navigator, 'globalPrivacyControl')
  })

  it('starts denied with no listeners attached and drops track()', async () => {
    withGpc(true)
    const { init, track, getTrackingConsent, isTrackingEnabled } = await importPug()

    init('proj', { apiKey: 'k', autoCapture: true, trackingConsent: { respectGpc: true } })

    expect(getTrackingConsent()).toBe('denied')
    expect(isTrackingEnabled()).toBe(false)
    expect(trackerSpies.pageView).not.toHaveBeenCalled()
    track('click')
    expect(transportSpies.send).not.toHaveBeenCalled()
  })

  // isAuthoritative() is what gates this, so a GPC user does not keep a prior consented visit's ids.
  it('purges identity left over from an earlier consented visit', async () => {
    withGpc(true)
    const { init } = await importPug()

    init('proj', { apiKey: 'k', autoCapture: false, trackingConsent: { respectGpc: true } })

    expect(clearProfile).toHaveBeenCalled()
    expect(clearSession).toHaveBeenCalled()
    expect(transportSpies.purgeQueue).toHaveBeenCalled()
  })

  it('reports at error level when the init-time identity purge does not land', async () => {
    // init() returns void, so this log is the only signal anywhere that an authoritative purge
    // failed: a later optInTracking() would resume the pre-existing identity while
    // getTrackingConsent() reports the new state as though it fully applied. A refactor calling
    // purgePersistedIdentity() bare (dropping the `if (!...)`) leaves every other test green.
    withGpc(true)
    vi.mocked(clearProfile).mockReturnValueOnce(false)
    const { init } = await importPug()

    init('proj', { apiKey: 'k', autoCapture: false, trackingConsent: { respectGpc: true } })

    expect(logSpies.error).toHaveBeenCalledWith(expect.stringContaining('Could not fully remove stored identity'))
  })

  it('keeps events flowing identity-free when onReject is cookieless', async () => {
    withGpc(true)
    const { init, track, getTrackingConsent } = await importPug()

    init('proj', { apiKey: 'k', autoCapture: false, trackingConsent: { respectGpc: true, onReject: 'cookieless' } })

    expect(getTrackingConsent()).toBe('cookieless')
    track('click')
    expect(transportSpies.send).toHaveBeenCalled()
    expect(resolveSessionId).not.toHaveBeenCalled()
  })

  it('does not override a stored opt-in from this site', async () => {
    withGpc(true)
    localStorage.setItem(makeStorageKey('proj', 'consent'), persisted('granted'))
    const { init, getTrackingConsent } = await importPug()

    init('proj', { apiKey: 'k', autoCapture: false, trackingConsent: { respectGpc: true, persist: true } })

    expect(getTrackingConsent()).toBe('granted')
  })
})

describe('consent teardown contract', () => {
  it('purges the persisted event queue when leaving granted, without transmitting it', async () => {
    const { init, optOutTracking } = await importPug()
    init('proj', { apiKey: 'k', trackingConsent: 'granted' })
    transportSpies.purgeQueue.mockClear()

    expect(optOutTracking()).toBe(true)
    // Beaconing after the user chose Reject would be a fresh transmission of what they withdrew.
    expect(transportSpies.purgeQueue).toHaveBeenCalledWith({ send: false })
  })

  it('sends the queue one last time on reset(), which is a logout rather than a withdrawal', async () => {
    const { init, reset } = await importPug()
    init('proj', { apiKey: 'k', trackingConsent: 'granted' })
    transportSpies.purgeQueue.mockClear()

    reset()
    // Consent is unchanged, so events collected while signed in were agreed to: the asymmetry the
    // flag exists for.
    expect(transportSpies.purgeQueue).toHaveBeenCalledWith({ send: true })
  })

  it('mentions the routine queue drop at debug on a non-authoritative non-granted init', async () => {
    // The drop itself is deliberate policy (identified payloads must not sit on a device whose
    // consent is not granted), but an integrator on a placeholder-denied CMP flow wondering where a
    // hard-killed granted session's events went had nothing to find, even with debug on.
    const { init } = await importPug()
    init('proj', { apiKey: 'k', trackingConsent: 'denied' })
    expect(logSpies.debug).toHaveBeenCalledWith(expect.stringContaining('queued-events purge'))
  })

  it('warns, not debugs, when that purge actually destroyed events', async () => {
    // The page that queued them said "will retry" at warn level; this is where that breaks. Keyed
    // on the count so the no-op purge (the overwhelming majority of loads) stays silent, which
    // the test above pins from the other side.
    transportSpies.purgeQueue.mockReturnValueOnce({ ok: true, destroyed: 3 })
    const { init } = await importPug()
    init('proj', { apiKey: 'k', trackingConsent: 'denied' })
    // Asserted alongside the message: the negative case below passes just as well against a build
    // that never purges at all, so the call itself has to be pinned somewhere in the pair.
    expect(transportSpies.purgeQueue).toHaveBeenCalledWith({ send: false })
    expect(logSpies.warn).toHaveBeenCalledWith(expect.stringContaining('Dropped 3 queued event(s)'))
  })

  it('does not claim destruction when the purge left the persisted key behind', async () => {
    // A purge whose key survived destroyed nothing: those events hydrate and send on the next
    // init(), so a "dropped, unsent" warning would contradict, at a lower level, the error purge()
    // logs saying they may still be sent.
    transportSpies.purgeQueue.mockReturnValueOnce({ ok: false, destroyed: 0 })
    const { init } = await importPug()
    init('proj', { apiKey: 'k', trackingConsent: 'denied' })
    expect(transportSpies.purgeQueue).toHaveBeenCalledWith({ send: false })
    expect(logSpies.warn).not.toHaveBeenCalledWith(expect.stringContaining('queued event(s)'))
  })

  it('still reports cookieless events destroyed by a purge that failed on the consented queue', async () => {
    // ok is structurally the localStorage queue's answer alone: the memory-only cookieless queue
    // hardcodes true. Gating the report on it silenced the one loss that is permanent.
    transportSpies.purgeQueue.mockReturnValueOnce({ ok: false, destroyed: 2 })
    const { init } = await importPug()
    init('proj', { apiKey: 'k', trackingConsent: 'denied' })
    expect(logSpies.warn).toHaveBeenCalledWith(expect.stringContaining('Dropped 2 queued event(s)'))
  })

  it('does not emit the destruction warning on reset(), which sends first', async () => {
    // reset() beacons the queue out before dropping it and consent is unchanged, so the
    // consent-withdrawal message ("must not be held or transmitted once consent is no longer
    // granted") would be false on every logout with pending events. The !send conjunct in
    // purgeQueuedEvents is the only thing scoping it to the consent teardowns.
    const { init, reset } = await importPug()
    init('proj', { apiKey: 'k', trackingConsent: 'granted' })
    transportSpies.purgeQueue.mockReturnValueOnce({ ok: true, destroyed: 2 })
    logSpies.warn.mockClear()

    expect(reset()).toBe(true)
    expect(logSpies.warn).not.toHaveBeenCalledWith(expect.stringContaining('queued event(s)'))
  })

  // The boolean exists so a withdrawal that did not fully land is detectable rather than
  // console-only. Nothing asserted it, so a teardown that reported failure looked identical.
  it('reports false when a queued-event purge does not land', async () => {
    const { init, optOutTracking } = await importPug()
    init('proj', { apiKey: 'k', trackingConsent: 'granted' })
    transportSpies.purgeQueue.mockReturnValueOnce({ ok: false, destroyed: 0 })

    expect(optOutTracking()).toBe(false)
  })

  it('reset() reports whether the identity teardown landed', async () => {
    const { init, reset } = await importPug()
    init('proj', { apiKey: 'k', trackingConsent: 'granted' })
    vi.mocked(clearProfile).mockReturnValueOnce(false)

    // reset() is the logout path: the one place an integrator most needs to know a cross-subdomain
    // identity cookie survived, since the next user of that browser inherits it.
    expect(reset()).toBe(false)
  })

  // Cookieless to denied was the one transition where isTracking() turns false FROM cookieless, so
  // listeners must tear down. It shared code with granted to denied, but nothing exercised it.
  it('cookieless to denied tears listeners down', async () => {
    const { init, setTrackingConsent } = await importPug()
    init('proj', { apiKey: 'k', trackingConsent: 'cookieless', autoCapture: true })
    expect(trackerSpies.pageView).toHaveBeenCalled()

    expect(setTrackingConsent('denied')).toBe(true)
    expect(cleanupSpies.pageView).toHaveBeenCalled()
  })

  it('denied to denied is idempotent and still reports success', async () => {
    const { init, optOutTracking } = await importPug()
    init('proj', { apiKey: 'k', trackingConsent: 'denied', autoCapture: true })

    expect(optOutTracking()).toBe(true)
    expect(optOutTracking()).toBe(true)
    expect(trackerSpies.pageView).not.toHaveBeenCalled()
  })

  // The grant-time side effect itself, asserted rather than assumed: the mock omission above meant
  // this call threw into a warn-only catch on every opt-in while ten tests stayed green.
  it('re-arms the tab registry when consent is granted', async () => {
    const { init, optInTracking } = await importPug()
    init('proj', { apiKey: 'k', trackingConsent: 'denied' })
    vi.mocked(onConsentGranted).mockClear()

    expect(optInTracking()).toBe(true)
    expect(onConsentGranted).toHaveBeenCalled()
  })

  it('does not re-arm the tab registry when entering a non-granted state', async () => {
    const { init, setTrackingConsent } = await importPug()
    init('proj', { apiKey: 'k', trackingConsent: 'granted' })
    vi.mocked(onConsentGranted).mockClear()

    setTrackingConsent('cookieless')
    expect(onConsentGranted).not.toHaveBeenCalled()
  })
})

describe('teardown failures surface in the returned boolean', () => {
  // These booleans exist so a withdrawal that did not fully land is detectable rather than
  // console-only, but every teardown leg was mocked as vi.fn(() => true), so the failure arm was
  // unreachable and forcing any of them to always-true left the suite green.
  it('reports false when the profile could not be cleared', async () => {
    const { init, optOutTracking } = await importPug()
    init('proj', { apiKey: 'k', trackingConsent: 'granted' })
    vi.mocked(clearProfile).mockReturnValueOnce(false)

    expect(optOutTracking()).toBe(false)
  })

  it('reports false when the session could not be cleared', async () => {
    const { init, optOutTracking } = await importPug()
    init('proj', { apiKey: 'k', trackingConsent: 'granted' })
    vi.mocked(clearSession).mockReturnValueOnce(false)

    expect(optOutTracking()).toBe(false)
  })

  it('reports false when the queued events could not be purged', async () => {
    const { init, optOutTracking } = await importPug()
    init('proj', { apiKey: 'k', trackingConsent: 'granted' })
    transportSpies.purgeQueue.mockReturnValueOnce({ ok: false, destroyed: 0 })

    expect(optOutTracking()).toBe(false)
  })

  // resetIdentity() logs an error and returns on a failed persist (it never throws), so reset()'s
  // try/catch could not see it and returned true while the previous user's session and device id
  // were still on the device. That is verbatim the case README promises the boolean covers.
  it('reset() reports false when the identity could not be reset', async () => {
    const { init, reset } = await importPug()
    init('proj', { apiKey: 'k', trackingConsent: 'granted' })
    vi.mocked(resetIdentity).mockReturnValueOnce(false)

    expect(reset()).toBe(false)
  })

  it('reset() reports true when every leg succeeds', async () => {
    const { init, reset } = await importPug()
    init('proj', { apiKey: 'k', trackingConsent: 'granted' })

    expect(reset()).toBe(true)
  })
})

// The three gated factories throw a TypeError at the head on a non-function gate, deliberately, to
// fail loud for untyped callers. What makes that loud rather than fatal is init()'s handling, and
// nothing pinned it: every guard test calls its factory directly, so neither the routing nor the
// containment was covered. Reverting reportInitFailure to a single log.warn (the exact state the
// split was added to fix) left the whole suite green.
describe('init() handling of a throwing gated factory', () => {
  it('survives the throw instead of taking the host application down with it', async () => {
    const { init } = await importPug()
    vi.mocked(configureSession).mockImplementationOnce(() => {
      throw new TypeError('configureSession requires an isGranted gate')
    })

    expect(() => init('proj', { apiKey: 'k', trackingConsent: 'granted' })).not.toThrow()
  })

  it('names a wiring fault as one rather than reporting it like a blocked cookie store', async () => {
    const { init } = await importPug()
    vi.mocked(configureProfile).mockImplementationOnce(() => {
      throw new TypeError('configureProfile requires an isGranted gate')
    })

    init('proj', { apiKey: 'k', trackingConsent: 'granted' })

    expect(logSpies.error).toHaveBeenCalledWith(expect.stringContaining('wiring error'), expect.any(TypeError))
    // And not as an environment failure, which is the level it used to arrive at.
    expect(logSpies.warn).not.toHaveBeenCalledWith(expect.stringContaining('wiring error'), expect.anything())
  })

  it('still reports a genuine environment failure at warn', async () => {
    // The other half of the split: a blocked cookie store is not the integrator's bug, and routing
    // everything to error would make the loud channel meaningless for the case it was added for.
    const { init } = await importPug()
    vi.mocked(configureSession).mockImplementationOnce(() => {
      throw new Error('SecurityError: cookies are blocked')
    })

    init('proj', { apiKey: 'k', trackingConsent: 'granted' })

    expect(logSpies.warn).toHaveBeenCalledWith(expect.stringContaining('Failed to'), expect.any(Error))
    expect(logSpies.error).not.toHaveBeenCalledWith(expect.stringContaining('wiring error'), expect.anything())
  })
})

describe('the identity-retained warning on a non-authoritative init', () => {
  // The non-authoritative branch explains itself at log.debug because it is a no-op on every default
  // install, which is also why that message can never reach the case it exists for, debug being off
  // by default. This warn is the entire fix: a returning visitor whose previous identify() left an
  // externalId keeps it under a state the integrator spelled as non-granted. Deleting the whole
  // `if (isIdentified())` block left all 736 tests green.
  it('warns when a previous identify()s externalId is kept under a config-seeded non-granted state', async () => {
    const { init } = await importPug()
    vi.mocked(isIdentified).mockReturnValue(true)

    init('proj', { apiKey: 'k', trackingConsent: 'denied' })

    expect(logSpies.warn).toHaveBeenCalledWith(expect.stringContaining('NOT removed'))
  })

  it('stays silent on a device that was never identified', async () => {
    // Keyed on isIdentified(), not on the branch: the branch runs on every default install, so
    // warning there would be a console line on every page load of every unconfigured site.
    const { init } = await importPug()
    vi.mocked(isIdentified).mockReturnValue(false)

    init('proj', { apiKey: 'k' })

    expect(logSpies.warn).not.toHaveBeenCalledWith(expect.stringContaining('NOT removed'))
  })
})

describe('automated browsers', () => {
  const restore: (() => void)[] = []

  const driveWithWebdriver = () => {
    const previous = Object.getOwnPropertyDescriptor(navigator, 'webdriver')
    Object.defineProperty(navigator, 'webdriver', { value: true, configurable: true })
    restore.push(() =>
      previous
        ? Object.defineProperty(navigator, 'webdriver', previous)
        : Reflect.deleteProperty(navigator, 'webdriver'),
    )
  }

  const suppressedInit = async () => {
    const pug = await importPug()
    driveWithWebdriver()
    pug.init('project-id', { apiKey: 'api-key', excludeAutomatedBrowsers: true })
    return pug
  }

  afterEach(async () => {
    while (restore.length > 0) {
      restore.pop()?.()
    }
    // The latch is module state in utils.ts, so it outlives `state` and would leak into later suites.
    const { destroy } = await importPug()
    destroy()
  })

  it('tracks a WebDriver-driven browser like any other traffic', async () => {
    const { init, track } = await importPug()
    driveWithWebdriver()

    init('project-id', { apiKey: 'api-key', autoCapture: false })
    track('signup')

    expect(transportSpies.send).toHaveBeenCalledOnce()
  })

  it('builds no Hello, so the server is asked nothing', async () => {
    await suppressedInit()

    expect(vi.mocked(createHello)).not.toHaveBeenCalled()
  })

  // Warn, not debug: gating the only explanation behind a flag is what makes a silent SDK silent.
  it('warns once and initializes nothing under WebDriver', async () => {
    await suppressedInit()

    expect(logSpies.warn).toHaveBeenCalledWith(expect.stringContaining('Automated browser detected'))
  })

  it('attaches no tracker, builds no transport and touches no storage', async () => {
    localStorage.clear()

    await importPug().then(pug => {
      driveWithWebdriver()
      pug.init('project-id', {
        apiKey: 'api-key',
        excludeAutomatedBrowsers: true,
        trackingConsent: { initial: 'granted', persist: true },
      })
    })

    for (const spy of Object.values(trackerSpies)) {
      expect(spy).not.toHaveBeenCalled()
    }
    expect(vi.mocked(createBatchedTransport)).not.toHaveBeenCalled()
    expect(vi.mocked(configureSession)).not.toHaveBeenCalled()
    expect(vi.mocked(configureProfile)).not.toHaveBeenCalled()
    expect(vi.mocked(initUserAgentData)).not.toHaveBeenCalled()
    expect(localStorage.length).toBe(0)
  })

  // The bail sits below them: the automated browser is CI, where a config mistake gets read.
  it('still reports a misconfiguration it is about to stop acting on', async () => {
    const pug = await importPug()
    driveWithWebdriver()

    pug.init('project-id', {
      apiKey: 'api-key',
      excludeAutomatedBrowsers: true,
      endpoint: 'http://collector.example.com',
      redactUrlParams: [],
    })

    expect(logSpies.warn).toHaveBeenCalledWith(expect.stringContaining('is not https'))
    expect(logSpies.warn).toHaveBeenCalledWith(expect.stringContaining('redactUrlParams is empty'))
  })

  // Never "called before init()", which would send an integrator hunting for a call they made.
  it.each([
    ['track', (p: Awaited<ReturnType<typeof importPug>>) => p.track('signup')],
    ['identify', (p: Awaited<ReturnType<typeof importPug>>) => p.identify('user-42')],
    ['reset', (p: Awaited<ReturnType<typeof importPug>>) => p.reset()],
    ['setAutoCapture', (p: Awaited<ReturnType<typeof importPug>>) => p.setAutoCapture(false)],
    ['setTrackingConsent', (p: Awaited<ReturnType<typeof importPug>>) => p.setTrackingConsent('granted')],
    ['optInTracking', (p: Awaited<ReturnType<typeof importPug>>) => p.optInTracking()],
    ['optOutTracking', (p: Awaited<ReturnType<typeof importPug>>) => p.optOutTracking()],
    ['isTrackingEnabled', (p: Awaited<ReturnType<typeof importPug>>) => p.isTrackingEnabled()],
    ['getTrackingConsent', (p: Awaited<ReturnType<typeof importPug>>) => p.getTrackingConsent()],
    ['isConsentPending', (p: Awaited<ReturnType<typeof importPug>>) => p.isConsentPending()],
    ['destroy', (p: Awaited<ReturnType<typeof importPug>>) => p.destroy()],
  ])('blames automation, not a missing init(), in %s()', async (name, call) => {
    const pug = await suppressedInit()
    logSpies.warn.mockClear()

    await call(pug)

    expect(logSpies.warn).not.toHaveBeenCalledWith(expect.stringContaining('before init()'))
    expect(logSpies.warn).not.toHaveBeenCalledWith(expect.stringContaining('not initialized'))
    expect(logSpies.debug).toHaveBeenCalledWith(
      `${name}() ignored: this browser was excluded as automation by excludeAutomatedBrowsers.`,
    )
  })

  // Suppression is not an answer to a banner: returning false here would stop a host's consent UI
  // rendering under e2e, breaking a banner test because an analytics flag was switched on.
  it('keeps answering the consent queries honestly', async () => {
    const pug = await suppressedInit()

    expect(pug.isConsentPending()).toBe(true)
    expect(pug.getTrackingConsent()).toBeUndefined()
    expect(pug.isTrackingEnabled()).toBe(false)
    expect(pug.optInTracking()).toBe(false)
    expect(pug.optOutTracking()).toBe(false)
    expect(pug.setTrackingConsent('granted')).toBe(false)
    expect(pug.reset()).toBe(false)
  })

  it('sends nothing through either send path', async () => {
    const pug = await suppressedInit()

    pug.track('signup')
    await pug.identify('user-42')

    expect(transportSpies.send).not.toHaveBeenCalled()
    expect(unaryCallSpy).not.toHaveBeenCalled()
  })

  // Only destroy()'s no-state branch can put back what a suppressed init() left set.
  it('lets destroy() undo the suppressed init', async () => {
    const pug = await importPug()
    driveWithWebdriver()
    pug.init('project-id', { apiKey: 'api-key', debug: true, excludeAutomatedBrowsers: true })
    expect(setDebugLoggingSpy).toHaveBeenCalledWith(true)

    pug.destroy()
    while (restore.length > 0) {
      restore.pop()?.()
    }
    logSpies.warn.mockClear()
    pug.track('signup')

    expect(setDebugLoggingSpy).toHaveBeenLastCalledWith(false)
    expect(logSpies.warn).toHaveBeenCalledWith('track() called before init().')
  })

  // The option alone must not suppress anyone: it is the automation signal that decides.
  it('leaves an ordinary browser tracking when the option is set', async () => {
    const { init, track } = await importPug()

    init('project-id', { apiKey: 'api-key', autoCapture: false, excludeAutomatedBrowsers: true })
    track('signup')

    expect(transportSpies.send).toHaveBeenCalledOnce()
  })

  // Untrusted: a one-tag install supplies this as JSON, where the string "true" is the mistake.
  it.each(['debug', 'dryRun', 'excludeAutomatedBrowsers'])('warns when %s is not a boolean', async key => {
    const { init } = await importPug()

    init('project-id', { apiKey: 'api-key', autoCapture: false, [key]: 'true' } as never)

    expect(logSpies.warn).toHaveBeenCalledWith(expect.stringContaining(`${key} must be a boolean; received string`))
  })
})
