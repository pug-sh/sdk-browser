import { CookieJar, JSDOM } from 'jsdom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DENIED, GRANTED } from './consent-gate.test-utils.js'
import type { PersistentStore } from './persistence.js'
import {
  clearSession,
  configureSession,
  currentSession,
  destroySession,
  resetIdentity,
  resolveSessionId,
  rotate,
  setReplayTrigger,
} from './session.js'
import { persisted, storedValue } from './storage-envelope.test-utils.js'
import { makeStorageKey } from './utils.js'

const PROJECT_ID = 'test-project'
const SESSION_KEY = makeStorageKey(PROJECT_ID, 'session')
const TABS_KEY = makeStorageKey(PROJECT_ID, 'tabs')

// jsdom's localStorage is incomplete — provide a working mock
const createMockStorage = (): Storage => {
  const store: Record<string, string> = {}
  return {
    getItem: (key: string) => store[key] ?? null,
    setItem: (key: string, value: string) => {
      store[key] = value
    },
    removeItem: (key: string) => {
      delete store[key]
    },
    clear: () => {
      for (const key of Object.keys(store)) {
        delete store[key]
      }
    },
    get length() {
      return Object.keys(store).length
    },
    key: (index: number) => Object.keys(store)[index] ?? null,
  }
}

let mockStorage: Storage

// Persisted values carry an absolute expiry: `<epoch ms>|<value>`.

beforeEach(() => {
  mockStorage = createMockStorage()
  Object.defineProperty(globalThis, 'localStorage', { value: mockStorage, writable: true, configurable: true })
  configureSession(PROJECT_ID, undefined, undefined, GRANTED)
})

afterEach(() => {
  destroySession()
  vi.restoreAllMocks()
})

describe('configureSession', () => {
  it('sets storage key', () => {
    const id = resolveSessionId()
    const stored = JSON.parse(storedValue(mockStorage.getItem(SESSION_KEY))!)
    expect(stored.sessionId).toBe(id)
  })

  it('warns on idleTimeoutMinutes <= 0', () => {
    const spy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    destroySession()
    configureSession(PROJECT_ID, { idleTimeoutMinutes: 0 }, undefined, GRANTED)
    expect(spy).toHaveBeenCalledWith(expect.stringContaining('idleTimeoutMinutes must be > 0'))
  })

  it('warns on maxSessionMinutes <= 0', () => {
    const spy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    destroySession()
    configureSession(PROJECT_ID, { maxSessionMinutes: -1 }, undefined, GRANTED)
    expect(spy).toHaveBeenCalledWith(expect.stringContaining('maxSessionMinutes must be > 0'))
  })

  it('applies valid config', () => {
    destroySession()
    configureSession(PROJECT_ID, { idleTimeoutMinutes: 5, maxSessionMinutes: 60 }, undefined, GRANTED)
    const id1 = resolveSessionId()
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 6 * 60 * 1000)
    const id2 = resolveSessionId()
    expect(id2).not.toBe(id1)
  })
})

describe('resolveSessionId', () => {
  it('warns when a stored session record parses but has the wrong shape', () => {
    // The parse-throw path warned while a record that parsed and failed the field checks fell
    // through to null silently — rotating the session with no trace of why analytics saw a new
    // one. Absent stays silent; present-but-malformed must not. The value itself is omitted from
    // the message for the same reason the parse error is: it can echo identity fragments.
    const spy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    mockStorage.setItem(SESSION_KEY, persisted(JSON.stringify({ sessionId: 123 })))
    resolveSessionId()
    expect(spy).toHaveBeenCalledWith(expect.stringContaining('malformed'))
  })

  it('stays silent for an absent session record', () => {
    // The control for the malformed warn above: absence is the ordinary first visit, not a fault.
    const spy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    resolveSessionId()
    expect(spy).not.toHaveBeenCalled()
  })

  it('creates a new session on first call', () => {
    const id = resolveSessionId()
    expect(id).toBeTruthy()
    expect(typeof id).toBe('string')
  })

  it('returns the same session on subsequent calls', () => {
    const id1 = resolveSessionId()
    const id2 = resolveSessionId()
    expect(id2).toBe(id1)
  })

  it('persists session to localStorage', () => {
    const id = resolveSessionId()
    const stored = JSON.parse(storedValue(mockStorage.getItem(SESSION_KEY))!)
    expect(stored.sessionId).toBe(id)
    expect(stored.deviceId).toBeTruthy()
    expect(typeof stored.startTime).toBe('number')
    expect(typeof stored.lastActivityTime).toBe('number')
  })

  it('rotates session on idle timeout', () => {
    const id1 = resolveSessionId()
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 31 * 60 * 1000)
    const id2 = resolveSessionId()
    expect(id2).not.toBe(id1)
  })

  it('rotates session on max duration', () => {
    const id1 = resolveSessionId()
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 25 * 60 * 60 * 1000)
    const id2 = resolveSessionId()
    expect(id2).not.toBe(id1)
  })

  it('preserves deviceId across session rotations', () => {
    resolveSessionId()
    const device1 = JSON.parse(storedValue(mockStorage.getItem(SESSION_KEY))!).deviceId
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 31 * 60 * 1000)
    resolveSessionId()
    const device2 = JSON.parse(storedValue(mockStorage.getItem(SESSION_KEY))!).deviceId
    expect(device2).toBe(device1)
  })

  it('updates lastActivityTime on every call', () => {
    resolveSessionId()
    const future = Date.now() + 5000
    vi.spyOn(Date, 'now').mockReturnValue(future)
    resolveSessionId()
    const t2 = JSON.parse(storedValue(mockStorage.getItem(SESSION_KEY))!).lastActivityTime
    expect(t2).toBe(future)
  })

  it('returns fallback sessionId on error', () => {
    resolveSessionId()
    vi.spyOn(mockStorage, 'getItem').mockImplementation(() => {
      throw new Error('storage broken')
    })
    const spy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const id = resolveSessionId()
    expect(id).toBeTruthy()
    expect(typeof id).toBe('string')
    spy.mockRestore()
  })

  it('returns fallback when state is null after rotate', () => {
    // Simulate: storageKey gets cleared so rotate() bails
    destroySession()
    configureSession(PROJECT_ID, undefined, undefined, GRANTED)
    // Wipe the storageKey to make rotate() bail
    // We need to access internal config — instead, destroy and don't reconfigure
    destroySession()
    // Now storageKey is empty, but we have no fallbackSessionId either
    // Let's set up properly: configure, then break state
    configureSession(PROJECT_ID, undefined, undefined, GRANTED)
    const spy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    // This should always return a valid string
    const id = resolveSessionId()
    expect(id).toBeTruthy()
    spy.mockRestore()
  })
})

describe('currentSession', () => {
  it('is the session events carry, and null before the first event', () => {
    expect(currentSession()).toBeNull()

    const id = resolveSessionId()
    expect(currentSession()?.sessionId).toBe(id)
  })

  it('is null once the session expired, and neither starts nor extends one', () => {
    const id = resolveSessionId()
    const now = Date.now()
    const clock = vi.spyOn(Date, 'now')
    clock.mockReturnValue(now + 29 * 60 * 1000)
    expect(currentSession()?.sessionId).toBe(id)

    clock.mockReturnValue(now + 31 * 60 * 1000)
    expect(currentSession()).toBeNull()
    expect(resolveSessionId()).not.toBe(id)
  })
})

describe('setReplayTrigger', () => {
  it('stays with the session through its later events, pages and tabs', () => {
    resolveSessionId()
    setReplayTrigger(3)
    expect(currentSession()?.replayTrigger).toBe(3)

    // Forgets all but what is stored, and keeps another tab open so the session goes on.
    const tabs = mockStorage.getItem(TABS_KEY) ?? ''
    destroySession()
    mockStorage.setItem(TABS_KEY, tabs)
    configureSession(PROJECT_ID, undefined, undefined, GRANTED)
    resolveSessionId()
    expect(currentSession()?.replayTrigger).toBe(3)
  })

  it.each([
    ['rotate()', rotate],
    ['resetIdentity()', resetIdentity],
  ])('ends with the session on %s', (_name, end) => {
    resolveSessionId()
    setReplayTrigger(3)
    end()
    resolveSessionId()

    expect(currentSession()?.replayTrigger).toBeUndefined()
  })

  it('stays with the session on this page when storage has no room for it, and lets the activity be stored', () => {
    const now = Date.now()
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now)
    const id = resolveSessionId()
    const room = (mockStorage.getItem(SESSION_KEY) as string).length
    const { setItem } = mockStorage
    vi.spyOn(mockStorage, 'setItem').mockImplementation((key, value) => {
      if (value.length > room) {
        throw new DOMException('full', 'QuotaExceededError')
      }
      setItem(key, value)
    })
    setReplayTrigger(3)
    for (let minutes = 20; minutes <= 60; minutes += 20) {
      clock.mockReturnValue(now + minutes * 60 * 1000)
      expect(resolveSessionId()).toBe(id)
      expect(currentSession()?.replayTrigger).toBe(3)
    }

    clock.mockReturnValue(now + 91 * 60 * 1000)
    expect(resolveSessionId()).not.toBe(id)
    expect(currentSession()?.replayTrigger).toBeUndefined()
  })

  it('does not write over the session another tab has stored meanwhile', () => {
    resolveSessionId()
    const other = (mockStorage.getItem(SESSION_KEY) as string).replace(/"sessionId":"[^"]+"/, '"sessionId":"other"')
    mockStorage.setItem(SESSION_KEY, other)
    setReplayTrigger(3)

    expect(mockStorage.getItem(SESSION_KEY)).toBe(other)
  })

  it('keeps the later activity and the trigger that another tab has stored for the same session', () => {
    const id = resolveSessionId()
    const stored = () => JSON.parse(storedValue(mockStorage.getItem(SESSION_KEY)) as string)
    const later = { ...stored(), lastActivityTime: Date.now() + 5000, replayTrigger: 4 }
    mockStorage.setItem(SESSION_KEY, persisted(JSON.stringify(later)))
    setReplayTrigger(3)

    expect(stored()).toEqual(later)
    expect(currentSession()).toEqual(later)
    expect(resolveSessionId()).toBe(id)
  })

  it('does not go back to the activity stored, which lags behind in a cookie', () => {
    resolveSessionId()
    const stored = () => JSON.parse(storedValue(mockStorage.getItem(SESSION_KEY)) as string)
    const { lastActivityTime } = stored()
    mockStorage.setItem(
      SESSION_KEY,
      persisted(JSON.stringify({ ...stored(), lastActivityTime: lastActivityTime - 9000 })),
    )
    setReplayTrigger(3)

    expect(stored()).toMatchObject({ lastActivityTime, replayTrigger: 3 })
  })

  it('writes nothing to the device without full consent, or without a session', () => {
    setReplayTrigger(3)
    expect(mockStorage.getItem(SESSION_KEY)).toBeNull()

    destroySession()
    configureSession(PROJECT_ID, undefined, undefined, DENIED)
    rotate()
    setReplayTrigger(3)
    expect(currentSession()?.replayTrigger).toBe(3)
    expect(mockStorage.getItem(SESSION_KEY)).toBeNull()
  })
})

describe('rotate', () => {
  it('generates a new sessionId', () => {
    const id1 = resolveSessionId()
    rotate()
    const id2 = resolveSessionId()
    expect(id2).not.toBe(id1)
  })

  it('preserves deviceId from storage on cold call', () => {
    resolveSessionId()
    const device = JSON.parse(storedValue(mockStorage.getItem(SESSION_KEY))!).deviceId
    // Simulate cold state: clear in-memory but keep session in localStorage.
    // destroySession removes the session key, so we save and restore it.
    const savedSession = mockStorage.getItem(SESSION_KEY)!
    destroySession()
    mockStorage.setItem(SESSION_KEY, savedSession)
    configureSession(PROJECT_ID, undefined, undefined, GRANTED)
    rotate()
    const newDevice = JSON.parse(storedValue(mockStorage.getItem(SESSION_KEY))!).deviceId
    expect(newDevice).toBe(device)
  })

  it('warns and returns early before init', () => {
    destroySession()
    const spy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    rotate()
    expect(spy).toHaveBeenCalledWith(expect.stringContaining('rotate() called before init()'))
    spy.mockRestore()
  })

  it('warns when the rotated session fails to persist', () => {
    destroySession()
    const store: PersistentStore = {
      crossSubdomain: true,
      getItem: () => null,
      getItemOrLegacy: () => null,
      setItem: () => false,
      removeItem: () => {},
    }
    configureSession(PROJECT_ID, undefined, store, GRANTED)
    const spy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    rotate()
    expect(spy).toHaveBeenCalledWith(expect.stringContaining('rotated session'))
    spy.mockRestore()
  })
})

describe('resetIdentity', () => {
  it('generates new sessionId and deviceId', () => {
    resolveSessionId()
    const before = JSON.parse(storedValue(mockStorage.getItem(SESSION_KEY))!)
    resetIdentity()
    const after = JSON.parse(storedValue(mockStorage.getItem(SESSION_KEY))!)
    expect(after.sessionId).not.toBe(before.sessionId)
    expect(after.deviceId).not.toBe(before.deviceId)
  })

  it('logs an error when the identity reset fails to persist', () => {
    destroySession()
    const store: PersistentStore = {
      crossSubdomain: true,
      getItem: () => null,
      getItemOrLegacy: () => null,
      setItem: () => false,
      removeItem: () => {},
    }
    configureSession(PROJECT_ID, undefined, store, GRANTED)
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    resetIdentity()
    expect(spy).toHaveBeenCalledWith(expect.stringContaining('identity reset'))
    spy.mockRestore()
  })
})

describe('clearSession', () => {
  it('removes the persisted session but leaves the module configured for a fresh one', () => {
    const id1 = resolveSessionId()
    expect(mockStorage.getItem(SESSION_KEY)).not.toBeNull()
    clearSession()
    expect(mockStorage.getItem(SESSION_KEY)).toBeNull()
    // Still configured — a later call lazily starts a fresh session without reconfiguring.
    const id2 = resolveSessionId()
    expect(id2).toBeTruthy()
    expect(id2).not.toBe(id1)
  })

  it('logs an error when clearing the session cannot be confirmed', () => {
    destroySession()
    const store: PersistentStore = {
      crossSubdomain: true,
      getItem: () => null,
      getItemOrLegacy: () => null,
      setItem: () => true,
      removeItem: () => false,
    }
    configureSession(PROJECT_ID, undefined, store, GRANTED)
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    clearSession()
    expect(spy).toHaveBeenCalledWith(expect.stringContaining('clear the session'))
    spy.mockRestore()
  })
})

describe('destroySession', () => {
  it('leaves persisted session state in place (teardown is not logout)', () => {
    resolveSessionId()
    expect(mockStorage.getItem(SESSION_KEY)).not.toBeNull()
    destroySession()
    // destroy() is a runtime teardown: the persisted session must survive so a later init() can
    // resume it. reset()/clearSession() are the deliberate clears.
    expect(mockStorage.getItem(SESSION_KEY)).not.toBeNull()
  })

  it('only removes own tab entry from tabs map', () => {
    resolveSessionId()
    const tabs = JSON.parse(mockStorage.getItem(TABS_KEY)!)
    tabs['other-tab'] = Date.now()
    mockStorage.setItem(TABS_KEY, JSON.stringify(tabs))
    destroySession()
    const remaining = JSON.parse(mockStorage.getItem(TABS_KEY)!)
    expect(remaining['other-tab']).toBeTruthy()
  })

  it('removes tabs key entirely when last tab', () => {
    resolveSessionId()
    destroySession()
    expect(mockStorage.getItem(TABS_KEY)).toBeNull()
  })

  it('allows re-initialization after destroy', () => {
    resolveSessionId()
    destroySession()
    configureSession(PROJECT_ID, undefined, undefined, GRANTED)
    const id = resolveSessionId()
    expect(id).toBeTruthy()
  })

  it('handles storage errors gracefully', () => {
    resolveSessionId()
    vi.spyOn(mockStorage, 'removeItem').mockImplementation(() => {
      throw new Error('SecurityError')
    })
    const spy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    expect(() => destroySession()).not.toThrow()
    spy.mockRestore()
  })
})

describe('tab detection', () => {
  it('rotates session when all tabs were closed', () => {
    const id1 = resolveSessionId()
    mockStorage.removeItem(TABS_KEY)
    destroySession()
    configureSession(PROJECT_ID, undefined, undefined, GRANTED)
    const id2 = resolveSessionId()
    expect(id2).not.toBe(id1)
  })

  it('does not rotate when another tab is alive', () => {
    const id1 = resolveSessionId()
    // Save session and inject another alive tab before re-init
    const savedSession = mockStorage.getItem(SESSION_KEY)!
    const tabs = JSON.parse(mockStorage.getItem(TABS_KEY)!)
    tabs['other-tab'] = Date.now()
    mockStorage.setItem(TABS_KEY, JSON.stringify(tabs))
    destroySession()
    mockStorage.setItem(SESSION_KEY, savedSession)
    // Keep the other tab entry
    mockStorage.setItem(TABS_KEY, JSON.stringify({ 'other-tab': Date.now() }))
    configureSession(PROJECT_ID, undefined, undefined, GRANTED)
    const id2 = resolveSessionId()
    expect(id2).toBe(id1)
  })

  it('prunes stale tabs older than idle timeout', () => {
    const now = Date.now()
    mockStorage.setItem(
      SESSION_KEY,
      persisted(JSON.stringify({ sessionId: 'old-session', deviceId: 'dev-1', startTime: now, lastActivityTime: now })),
    )
    mockStorage.setItem(TABS_KEY, JSON.stringify({ 'stale-tab': now - 31 * 60 * 1000 }))
    destroySession()
    configureSession(PROJECT_ID, undefined, undefined, GRANTED)
    const id = resolveSessionId()
    expect(id).not.toBe('old-session')
  })

  it('registers pagehide listener', () => {
    const spy = vi.spyOn(window, 'addEventListener')
    destroySession()
    configureSession(PROJECT_ID, undefined, undefined, GRANTED)
    expect(spy).toHaveBeenCalledWith('pagehide', expect.any(Function))
  })

  it('removes pagehide listener on destroy', () => {
    const spy = vi.spyOn(window, 'removeEventListener')
    resolveSessionId()
    destroySession()
    expect(spy).toHaveBeenCalledWith('pagehide', expect.any(Function))
  })
})

describe('cross-tab sync', () => {
  it('reads session from storage written by another tab', () => {
    resolveSessionId()
    const now = Date.now()
    mockStorage.setItem(
      SESSION_KEY,
      persisted(
        JSON.stringify({
          sessionId: 'from-other-tab',
          deviceId: 'shared-device',
          startTime: now,
          lastActivityTime: now,
        }),
      ),
    )
    const id = resolveSessionId()
    expect(id).toBe('from-other-tab')
  })
})

describe('cross-subdomain sessions', () => {
  const createFakeStore = (crossSubdomain: boolean): PersistentStore & { map: Map<string, string> } => {
    const map = new Map<string, string>()
    return {
      map,
      crossSubdomain,
      getItem: key => map.get(key) ?? null,
      getItemOrLegacy: key => map.get(key) ?? null,
      setItem: (key, value) => {
        map.set(key, value)
        return true
      },
      removeItem: key => {
        map.delete(key)
      },
    }
  }

  const seedSession = (store: { map: Map<string, string> }, sessionId: string) => {
    const now = Date.now()
    store.map.set(SESSION_KEY, JSON.stringify({ sessionId, deviceId: 'dev-1', startTime: now, lastActivityTime: now }))
  }

  it('persists session state through the provided store', () => {
    destroySession()
    const store = createFakeStore(true)
    configureSession(PROJECT_ID, undefined, store, GRANTED)
    const id = resolveSessionId()
    expect(JSON.parse(store.map.get(SESSION_KEY)!).sessionId).toBe(id)
  })

  it('skips the tab registry when the store is cross-subdomain', () => {
    destroySession()
    configureSession(PROJECT_ID, undefined, createFakeStore(true), GRANTED)
    resolveSessionId()
    expect(mockStorage.getItem(TABS_KEY)).toBeNull()
  })

  it('does not register a pagehide listener when the store is cross-subdomain', () => {
    destroySession()
    const spy = vi.spyOn(window, 'addEventListener')
    configureSession(PROJECT_ID, undefined, createFakeStore(true), GRANTED)
    expect(spy).not.toHaveBeenCalledWith('pagehide', expect.any(Function))
  })

  it('continues a session started on a sibling subdomain even with no local tabs', () => {
    destroySession()
    const store = createFakeStore(true)
    seedSession(store, 'shared-session')
    // No tabs registry entries exist for this origin — under origin-scoped rules this
    // would rotate; with a cross-subdomain session it must not.
    configureSession(PROJECT_ID, undefined, store, GRANTED)
    expect(resolveSessionId()).toBe('shared-session')
  })

  it('still rotates on all-tabs-closed when the provided store is origin-scoped', () => {
    destroySession()
    const store = createFakeStore(false)
    seedSession(store, 'old-session')
    configureSession(PROJECT_ID, undefined, store, GRANTED)
    expect(resolveSessionId()).not.toBe('old-session')
  })

  // A store whose writes are counted, so we can assert how often the session is persisted.
  const countingStore = (crossSubdomain: boolean) => {
    const map = new Map<string, string>()
    const setItem = vi.fn((key: string, value: string) => {
      map.set(key, value)
      return true
    })
    const store: PersistentStore = {
      crossSubdomain,
      getItem: key => map.get(key) ?? null,
      getItemOrLegacy: key => map.get(key) ?? null,
      setItem,
      removeItem: key => {
        map.delete(key)
      },
    }
    return { store, setItem }
  }

  it('throttles the activity-time write so a cross-subdomain cookie is not rewritten every event', () => {
    destroySession()
    const { store, setItem } = countingStore(true)
    configureSession(PROJECT_ID, undefined, store, GRANTED)
    const id = resolveSessionId() // first event persists the new session (via rotate)
    const writesAfterFirst = setItem.mock.calls.length
    expect(resolveSessionId()).toBe(id)
    expect(resolveSessionId()).toBe(id)
    // Further events within the throttle window reuse the session without rewriting the cookie.
    expect(setItem.mock.calls.length).toBe(writesAfterFirst)
  })

  it('resumes persisting a cross-subdomain session once the throttle interval elapses', () => {
    destroySession()
    const { store, setItem } = countingStore(true)
    configureSession(PROJECT_ID, undefined, store, GRANTED)
    const start = Date.now()
    resolveSessionId()
    const writesAfterFirst = setItem.mock.calls.length
    vi.spyOn(Date, 'now').mockReturnValue(start + 11_000)
    resolveSessionId()
    expect(setItem.mock.calls.length).toBeGreaterThan(writesAfterFirst)
  })

  it('persists every event for an origin-scoped store (no throttle)', () => {
    destroySession()
    const { store, setItem } = countingStore(false)
    configureSession(PROJECT_ID, undefined, store, GRANTED)
    resolveSessionId()
    const writesAfterFirst = setItem.mock.calls.length
    resolveSessionId()
    expect(setItem.mock.calls.length).toBeGreaterThan(writesAfterFirst)
  })

  it('does not remove the shared session cookie on destroy (would end sessions site-wide)', () => {
    destroySession()
    const store = createFakeStore(true)
    seedSession(store, 'shared-session')
    configureSession(PROJECT_ID, undefined, store, GRANTED)
    resolveSessionId()
    destroySession()
    // Teardown must leave the shared cookie so siblings keep their session.
    expect(store.map.get(SESSION_KEY)).toBeTruthy()
  })

  it('removes the shared session cookie on clearSession so an opt-out propagates to siblings', () => {
    destroySession()
    const store = createFakeStore(true)
    seedSession(store, 'shared-session')
    configureSession(PROJECT_ID, undefined, store, GRANTED)
    resolveSessionId()
    clearSession()
    expect(store.map.get(SESSION_KEY)).toBeUndefined()
  })

  it('does not advance the persist throttle when a cross-subdomain write fails', () => {
    destroySession()
    let persistOk = true
    const map = new Map<string, string>()
    const setItem = vi.fn((key: string, value: string) => {
      if (persistOk) {
        map.set(key, value)
      }
      return persistOk
    })
    const store: PersistentStore = {
      crossSubdomain: true,
      getItem: key => map.get(key) ?? null,
      getItemOrLegacy: key => map.get(key) ?? null,
      setItem,
      removeItem: key => {
        map.delete(key)
      },
    }
    configureSession(PROJECT_ID, undefined, store, GRANTED)
    const start = Date.now()
    resolveSessionId() // rotate persists at t0 → lastPersistMs = t0
    persistOk = false
    // t0+11s: throttle window elapsed → a write is attempted, and it fails (must NOT advance the clock).
    vi.spyOn(Date, 'now').mockReturnValue(start + 11_000)
    resolveSessionId()
    const callsAfterFailedRetry = setItem.mock.calls.length
    // t0+12s: only 1s since the failed attempt, but since it never landed the throttle is still
    // measured from t0, so another write must be attempted (the bug would suppress it).
    vi.spyOn(Date, 'now').mockReturnValue(start + 12_000)
    resolveSessionId()
    expect(setItem.mock.calls.length).toBeGreaterThan(callsAfterFailedRetry)
  })
})

describe('cross-subdomain session round-trip', () => {
  // Simulates a page load at `url`: a fresh session module (module state evaporates on real
  // navigations) wired to a real cookie layer. Documents over a shared CookieJar see each other's
  // domain-scoped cookies exactly like subdomains of one site.
  const sessionLoad = async (url: string, jar: CookieJar) => {
    vi.resetModules()
    const [session, { createCookieLayer }, { createPersistentStore }] = await Promise.all([
      import('./session.js'),
      import('./cookie.js'),
      import('./persistence.js'),
    ])
    const doc = new JSDOM('', { url, cookieJar: jar }).window.document
    const store = createPersistentStore(createCookieLayer(true, GRANTED, doc))
    session.configureSession(PROJECT_ID, undefined, store, GRANTED)
    return session
  }

  it('continues the same session across a real origin change via the shared cookie', async () => {
    const jar = new CookieJar()
    const app = await sessionLoad('https://app.example.com/', jar)
    const id1 = app.resolveSessionId()
    expect(id1).toBeTruthy()

    // New origin, fresh module, empty localStorage — only the shared cookie carries the session.
    localStorage.clear()
    const www = await sessionLoad('https://www.example.com/', jar)
    expect(www.resolveSessionId()).toBe(id1)
  })

  it('still expires a cross-subdomain session on idle timeout', async () => {
    const jar = new CookieJar()
    const app = await sessionLoad('https://app.example.com/', jar)
    const id1 = app.resolveSessionId()

    localStorage.clear()
    const www = await sessionLoad('https://www.example.com/', jar)
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 31 * 60 * 1000)
    expect(www.resolveSessionId()).not.toBe(id1)
  })
})

describe('consent gate', () => {
  // The untyped-caller shape the arity pin cannot reach: tests are transpile-only and production is
  // typechecked, so only the runtime guard decides what an omitted gate means. It must fail loud at
  // the head — quietly withheld (`?? false`, the previous shape) never planted an identifier, but
  // granted-mode installs silently lost the tab registry and rotate()/resetIdentity() persistence
  // for the page's life, and before that the fail-open `?? true` armed everything with full
  // permission. A TypeError at configure time is the one answer that cannot be misread.
  it('throws at configure time on an omitted gate instead of failing quietly (untyped caller)', () => {
    destroySession()
    expect(() => (configureSession as (p: string, c?: unknown, s?: unknown, g?: unknown) => void)(PROJECT_ID)).toThrow(
      TypeError,
    )

    // The failed configure armed nothing: no registry write happened.
    expect(mockStorage.getItem(TABS_KEY)).toBeNull()
  })

  it('still stamps a usable sessionId after the guard throws (fallback assigned above it)', () => {
    // `fallbackSessionId = uuidv7()` sits *above* the head guard for this reason and no other, and
    // the pin above cannot see it: asserting the throw says nothing about what the module is left
    // holding. init() catches this TypeError, routes it through reportInitFailure and keeps running,
    // so resolveSessionId() is reached either way — and with the assignment moved below the guard it
    // returns '', which fails the proto's `string.uuid` rule, so the server drops every event: total
    // event loss from one mis-wired argument.
    destroySession()
    expect(() => (configureSession as (p: string, c?: unknown, s?: unknown, g?: unknown) => void)(PROJECT_ID)).toThrow(
      TypeError,
    )

    // Nothing is configured, so rotate() bails on the empty storage key and the fallback is what is
    // left to answer with — the exact path the ordering exists to keep populated.
    const id = resolveSessionId()
    expect(id).not.toBe('')
    expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
  })
})

describe('read validation', () => {
  it('rejects stored state with non-string sessionId', () => {
    mockStorage.setItem(
      SESSION_KEY,
      persisted(JSON.stringify({ sessionId: 123, deviceId: 'dev', startTime: 1, lastActivityTime: 1 })),
    )
    destroySession()
    configureSession(PROJECT_ID, undefined, undefined, GRANTED)
    const id = resolveSessionId()
    expect(id).not.toBe('123')
  })

  it('rejects stored state with non-number timestamps', () => {
    mockStorage.setItem(
      SESSION_KEY,
      persisted(JSON.stringify({ sessionId: 'sid', deviceId: 'dev', startTime: 'bad', lastActivityTime: 1 })),
    )
    destroySession()
    configureSession(PROJECT_ID, undefined, undefined, GRANTED)
    const id = resolveSessionId()
    expect(id).not.toBe('sid')
  })

  it('rejects corrupt JSON', () => {
    mockStorage.setItem(SESSION_KEY, persisted('{not valid json'))
    destroySession()
    const spy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    configureSession(PROJECT_ID, undefined, undefined, GRANTED)
    const id = resolveSessionId()
    expect(id).toBeTruthy()
    spy.mockRestore()
  })
})
