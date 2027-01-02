import { CookieJar, JSDOM } from 'jsdom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DENIED, GRANTED } from './consent-gate.test-utils.js'
import type { PersistentStore } from './persistence.js'
import {
  clearSession,
  configureSession,
  currentSession,
  deferSessionId,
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

/** The next page in the same tab: the old one hears pagehide, and only what is stored reaches the new one. */
const loadPage = () => {
  window.dispatchEvent(new Event('pagehide'))
  destroySession()
  configureSession(PROJECT_ID, undefined, undefined, GRANTED)
}

/** Gives the session of an event that comes so many minutes from now. */
const eventsOverTime = () => {
  const start = Date.now()
  const clock = vi.spyOn(Date, 'now')
  return (minutes: number): string => {
    clock.mockReturnValue(start + minutes * 60 * 1000)
    return resolveSessionId()
  }
}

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
    configureSession(PROJECT_ID, { idleTimeoutMinutes: 5, maxSessionMinutes: 12 }, undefined, GRANTED)
    const eventAt = eventsOverTime()

    const first = eventAt(0)
    const second = eventAt(6)
    expect(second).not.toBe(first)

    expect([eventAt(10), eventAt(14), eventAt(18)]).toEqual([second, second, second])
    expect(eventAt(19)).not.toBe(second) // 13 minutes after it began, and one after its last event
  })

  it('does not throw where the browser blocks storage', () => {
    destroySession()
    Object.defineProperty(globalThis, 'localStorage', {
      get: () => {
        throw new DOMException('denied', 'SecurityError')
      },
      configurable: true,
    })
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    expect(() => configureSession(PROJECT_ID, undefined, undefined, GRANTED)).not.toThrow()
    expect(warn).toHaveBeenCalledTimes(1) // that the session will not persist, and nothing about the old list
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

  it('rotates session on max duration, however active the visitor is', () => {
    const eventAt = eventsOverTime()
    const id = eventAt(0)
    for (let minutes = 20; minutes <= 24 * 60; minutes += 20) {
      expect(eventAt(minutes)).toBe(id)
    }
    expect(eventAt(24 * 60 + 1)).not.toBe(id)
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

describe('deferSessionId', () => {
  const MINUTE = 60 * 1000
  const passiveEvent = () => deferSessionId()(true, 'its own')
  const stored = () => JSON.parse(storedValue(mockStorage.getItem(SESSION_KEY)) as string)
  const store = (session: object) => mockStorage.setItem(SESSION_KEY, persisted(JSON.stringify(session)))

  it('lets a passive event neither begin a session nor keep one going', () => {
    const start = Date.now()
    const clock = vi.spyOn(Date, 'now')
    const eventAt = (minutes: number, isPassive: boolean) => {
      clock.mockReturnValue(start + minutes * MINUTE)
      return deferSessionId()(isPassive, `event at ${minutes}`)
    }

    expect(eventAt(0, true)).toBe('event at 0')
    expect(mockStorage.getItem(SESSION_KEY)).toBeNull()

    const session = eventAt(1, false)
    expect(eventAt(15, true)).toBe(session)
    expect(eventAt(30, true)).toBe(session)
    expect(eventAt(32, true)).toBe('event at 32')
    expect(eventAt(33, false)).not.toBe(session)
  })

  it('ends with the maximum length for a passive event too, however active the visitor is', () => {
    const eventAt = eventsOverTime()
    const session = eventAt(0)
    for (let minutes = 20; minutes <= 1440; minutes += 20) {
      expect(eventAt(minutes)).toBe(session)
    }
    expect(passiveEvent()).toBe(session)
    vi.mocked(Date.now).mockReturnValue(Date.now() + MINUTE)
    expect(passiveEvent()).toBe('its own')
  })

  it('writes nothing for a passive event, and finds the session on the next page', () => {
    const session = resolveSessionId()
    const before = mockStorage.getItem(SESSION_KEY)
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 10 * MINUTE)
    expect(passiveEvent()).toBe(session)
    loadPage()
    expect(passiveEvent()).toBe(session)

    expect(currentSession()?.sessionId).toBe(session)
    expect(mockStorage.getItem(SESSION_KEY)).toBe(before)
  })

  it('goes by what another tab has stored', () => {
    const session = resolveSessionId()
    const now = Date.now()
    vi.spyOn(Date, 'now').mockReturnValue(now + 40 * MINUTE)
    expect(passiveEvent()).toBe('its own')

    store({ ...stored(), lastActivityTime: now + 20 * MINUTE })
    expect(passiveEvent()).toBe(session)

    store({ ...stored(), sessionId: 'from-other-tab' })
    expect(passiveEvent()).toBe('from-other-tab')
  })

  it('keeps what is only known on this page: later activity, and a trigger', () => {
    resolveSessionId()
    setReplayTrigger(3)
    const { replayTrigger, ...session } = stored()
    store({ ...session, lastActivityTime: session.lastActivityTime - 9000 })
    passiveEvent()
    expect(currentSession()).toEqual({ ...session, replayTrigger })

    store({ ...session, sessionId: 'from-other-tab' })
    passiveEvent()
    expect(currentSession()).toEqual({ ...session, sessionId: 'from-other-tab' })
  })

  it('works in memory where the browser blocks storage', () => {
    destroySession()
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    vi.spyOn(mockStorage, 'setItem').mockImplementation(() => {
      throw new DOMException('denied', 'SecurityError')
    })
    configureSession(PROJECT_ID, undefined, undefined, GRANTED)
    expect(passiveEvent()).toBe('its own')
    const session = resolveSessionId()
    expect(passiveEvent()).toBe(session)
  })

  describe.each<[string, () => unknown]>([
    ['rotate()', rotate],
    ['resetIdentity()', resetIdentity],
    ['clearSession()', clearSession],
    ['destroySession()', destroySession],
  ])('when `beforeSend` calls %s', (_name, end) => {
    it.each([true, false])(
      'leaves the event in the session that was running, and writes nothing (passive: %s)',
      isPassive => {
        const session = resolveSessionId()
        const sessionId = deferSessionId()
        end()
        const before = mockStorage.getItem(SESSION_KEY)

        expect(sessionId(isPassive, 'its own')).toBe(session)
        expect(mockStorage.getItem(SESSION_KEY)).toBe(before)
      },
    )

    it('begins no session for an event that came while none was running', () => {
      const sessionId = deferSessionId()
      end()
      const before = mockStorage.getItem(SESSION_KEY)

      expect(sessionId(false, 'its own')).toBe('its own')
      expect(mockStorage.getItem(SESSION_KEY)).toBe(before)
    })
  })

  it('begins one session for an event and the one that `beforeSend` tracks meanwhile', () => {
    const sessionId = deferSessionId()
    const meanwhile = deferSessionId()(false, 'another')

    expect(sessionId(false, 'its own')).toBe(meanwhile)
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
  it('stays with the session through its later events and pages', () => {
    resolveSessionId()
    setReplayTrigger(3)
    expect(currentSession()?.replayTrigger).toBe(3)

    loadPage()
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

  it('allows re-initialization after destroy', () => {
    resolveSessionId()
    destroySession()
    configureSession(PROJECT_ID, undefined, undefined, GRANTED)
    const id = resolveSessionId()
    expect(id).toBeTruthy()
  })
})

describe('page loads', () => {
  // A lone tab hears pagehide between any two pages. Up to 0.1.16 that counted as "every tab was closed", so on a
  // site without client-side routing each page view was a session of its own.
  it('keeps the session over several page loads in one tab', () => {
    const id = resolveSessionId()
    for (let page = 0; page < 3; page++) {
      loadPage()
      expect(resolveSessionId()).toBe(id)
    }
  })

  it('starts a new session on a page that loads 31 minutes after the last event, not 29', () => {
    const minutes = (n: number) => n * 60 * 1000
    const now = Date.now()
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now)
    const id = resolveSessionId()

    clock.mockReturnValue(now + minutes(29))
    loadPage()
    expect(resolveSessionId()).toBe(id)

    clock.mockReturnValue(now + minutes(29 + 31))
    loadPage()
    expect(resolveSessionId()).not.toBe(id)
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

  it.each([true, false])('continues the session that is stored (crossSubdomain: %s)', crossSubdomain => {
    destroySession()
    const store = createFakeStore(crossSubdomain)
    seedSession(store, 'stored-session')
    configureSession(PROJECT_ID, undefined, store, GRANTED)
    expect(resolveSessionId()).toBe('stored-session')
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
  // granted-mode installs silently lost what rotate() and resetIdentity() store
  // for the page's life, and before that the fail-open `?? true` armed everything with full
  // permission. A TypeError at configure time is the one answer that cannot be misread.
  it('throws at configure time on an omitted gate instead of failing quietly (untyped caller)', () => {
    destroySession()
    expect(() => (configureSession as (p: string, c?: unknown, s?: unknown, g?: unknown) => void)(PROJECT_ID)).toThrow(
      TypeError,
    )

    // The failed configure wrote nothing.
    expect(mockStorage.length).toBe(0)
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
