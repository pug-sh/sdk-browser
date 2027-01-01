import { uuidv7 } from 'uuidv7'
import { log } from './logger.js'
import { type PersistentStore, resolveStore } from './persistence.js'
import { safely } from './safely.js'
import type { GrantedGate } from './tracking-consent.js'
import { isAutomationSuppressed, makeStorageKey } from './utils.js'
import { sendWaitingView } from './waiting-view.js'

interface StoredState {
  readonly sessionId: string
  readonly startTime: number
  readonly lastActivityTime: number
  readonly deviceId: string
  /** The `RecordingTrigger` that started recording this session, when the project's share did not pick it. */
  readonly replayTrigger?: number
}

export interface SessionConfig {
  readonly idleTimeoutMinutes?: number | undefined
  readonly maxSessionMinutes?: number | undefined
}

const DEFAULT_CONFIG = {
  idleTimeoutMs: 30 * 60 * 1000,
  maxSessionMs: 1440 * 60 * 1000,
  storageKey: '',
}

// In cross-subdomain mode the session rides a cookie the browser attaches to every request, so
// persisting lastActivityTime per event would rewrite it constantly. Only the persisted timestamp
// lags; in-memory stays exact and session-id changes still persist immediately.
const ACTIVITY_PERSIST_THROTTLE_MS = 10_000

let config = { ...DEFAULT_CONFIG }

let state: StoredState | null = null
let store: PersistentStore | null = null
let lastPersistMs = 0
let fallbackSessionId = ''
// Retained at module scope because consent became runtime-mutable with setTrackingConsent(): gating
// only at configure time would guard creation and leave every later write open.
let isGrantedFn: GrantedGate | null = null
// How often a session has ended otherwise than by time: see deferSessionId().
let timesEnded = 0

/**
 * Gates the *deliberate* device writes, such as those of rotate() and resetIdentity(). Not every
 * write: resolveSessionId()'s activity persist is ungated, safe only because its callers look at the
 * consent first, and deferSessionId() at whether it was withdrawn since. An absent gate reads as
 * *withheld*, like everywhere else in the gate chain.
 * @see docs/design-notes/session.md#fail-closed
 */
const mayWriteToDevice = (): boolean => isGrantedFn?.() ?? false

export const configureSession = (
  projectId: string,
  sessionConfig: SessionConfig | undefined,
  persistentStore: PersistentStore | null | undefined,
  // Required, not optional: the gate decides device writes.
  isGranted: GrantedGate,
): void => {
  // Assigned *before* the head guard: resolveSessionId() falls back to this id, so a throw first
  // would leave it '' and stamp an empty sessionId on every event, each of which the server drops
  // for failing the proto's `string.uuid` rule. Nothing below depends on the guard having run first.
  fallbackSessionId = uuidv7()
  // Fail loud at the head, uniformly with configureProfile and createCookieLayer.
  // @see docs/design-notes/tracking-consent.md#the-head-guards
  if (typeof isGranted !== 'function') {
    throw new TypeError('configureSession requires the isGranted consent gate')
  }
  store = resolveStore(persistentStore)
  if (!store) {
    log.warn('Storage unavailable; session state will not persist.')
  }
  isGrantedFn = isGranted
  config.storageKey = makeStorageKey(projectId, 'session')

  if (sessionConfig?.idleTimeoutMinutes != null) {
    if (sessionConfig.idleTimeoutMinutes > 0) {
      config.idleTimeoutMs = sessionConfig.idleTimeoutMinutes * 60 * 1000
    } else {
      log.warn('session.idleTimeoutMinutes must be > 0, using default.')
    }
  }
  if (sessionConfig?.maxSessionMinutes != null) {
    if (sessionConfig.maxSessionMinutes > 0) {
      config.maxSessionMs = sessionConfig.maxSessionMinutes * 60 * 1000
    } else {
      log.warn('session.maxSessionMinutes must be > 0, using default.')
    }
  }

  // Up to 0.1.16 this was a list of the open tabs. Nothing reads it any more, and no opt-out would find it.
  try {
    localStorage.removeItem(makeStorageKey(projectId, 'tabs'))
  } catch {
    // no storage, no list
  }
}

const read = (): StoredState | null => {
  if (!store) {
    return null
  }
  try {
    const raw = store.getItem(config.storageKey)
    if (raw === null) {
      return null // absent is the ordinary first visit, not a fault — silent
    }
    const parsed = JSON.parse(raw)
    if (
      parsed &&
      typeof parsed.sessionId === 'string' &&
      typeof parsed.deviceId === 'string' &&
      typeof parsed.startTime === 'number' &&
      typeof parsed.lastActivityTime === 'number'
    ) {
      return parsed as StoredState
    }
    // Malformed must not share absence's silence, and the value is omitted because it can echo
    // identity fragments. @see docs/design-notes/session.md#why-read-distinguishes-malformed-from-absent
    log.warn('Stored session state is malformed; starting fresh.')
  } catch {
    // Omit the parse error: its message can echo a fragment of the stored session JSON.
    log.warn('Failed to read session state; starting fresh.')
  }
  return null
}

const write = (s: StoredState): boolean => {
  if (!store) {
    return false
  }
  // Advance the throttle clock only on a persist that actually landed, so a dropped write leaves
  // lastPersistMs stale and is retried on the next event rather than suppressed for the window.
  const persisted = store.setItem(config.storageKey, JSON.stringify(s))
  if (persisted) {
    lastPersistMs = Date.now()
  }
  return persisted
}

const isExpired = (s: StoredState): boolean => {
  const now = Date.now()
  return now - s.startTime > config.maxSessionMs || now - s.lastActivityTime > config.idleTimeoutMs
}

// Rotates session only — preserves deviceId across sessions
const rotateSession = (): void => {
  if (!config.storageKey) {
    // As pug.ts's reportNoState: after a suppressed init() "before init()" is a confident wrong answer.
    if (isAutomationSuppressed()) {
      log.debug('rotate() ignored: this browser was excluded as automation by excludeAutomatedBrowsers.')
      return
    }
    log.warn('rotate() called before init().')
    return
  }
  const now = Date.now()
  const deviceId = state?.deviceId ?? read()?.deviceId ?? uuidv7()
  const next: StoredState = { sessionId: uuidv7(), startTime: now, lastActivityTime: now, deviceId }
  state = next
  // Public API, so reachable while cookieless or denied — where writing a fresh session id would
  // plant the identifier those states promise not to store. A later grant persists lazily.
  if (!mayWriteToDevice()) {
    log.debug('rotate() rotated the session in memory only — consent does not permit writing to the device.')
    return
  }
  // `store &&` skips the in-memory-only case, which configureSession already warned about.
  if (store && !write(next)) {
    log.warn('Failed to persist the rotated session; the new session id may not survive a page load.')
  }
}

export const rotate = safely('rotate()', () => {
  sendWaitingView() // while the session it belongs to lasts
  timesEnded++
  rotateSession()
})

export const resolveSessionId = (): string => {
  try {
    const before = state
    state = read() ?? state
    if (!state || isExpired(state)) {
      rotateSession()
    }

    if (!state) {
      log.warn('Session state unavailable after rotation attempt.')
      return fallbackSessionId
    }

    const next = { ...state, lastActivityTime: Date.now() }
    state = next
    // Origin-scoped stores persist every event (localStorage is cheap); cross-subdomain stores
    // throttle so the shared cookie is not rewritten on every event. A missing or expired session
    // was already persisted by rotate() above, so new session ids are never delayed.
    if (!store?.crossSubdomain || next.lastActivityTime - lastPersistMs >= ACTIVITY_PERSIST_THROTTLE_MS) {
      write(next)
    }
    // A trigger that storage had no room for. Not written again, or the activity would not be stored either.
    if (before?.replayTrigger && before.sessionId === next.sessionId) {
      state = { replayTrigger: before.replayTrigger, ...next }
    }
    return next.sessionId
  } catch (err) {
    log.warn('Failed to resolve session ID:', err)
    return state?.sessionId ?? fallbackSessionId
  }
}

/** Gives an event its session id. Only an event that isn't passive begins a session or keeps one going. */
export type DeferredSessionId = (isPassive: boolean, eventId: string) => string

/**
 * For an event on its way to `beforeSend`, which has a say in whether it is passive. So this only looks at the session
 * that is running, and the function it returns settles the rest. A passive event outside a session gets its own id.
 * @see docs/design-notes/session.md#passive-events
 */
export const deferSessionId = (): DeferredSessionId => {
  const stored = read()
  if (stored) {
    // Of the same session, this page can know later activity than a cookie that is not written each time, and a trigger
    // that storage had no room for.
    state =
      stored.sessionId === state?.sessionId
        ? { ...state, ...stored, lastActivityTime: Math.max(state.lastActivityTime, stored.lastActivityTime) }
        : stored
  }
  const running = currentSession()?.sessionId
  const before = timesEnded
  return (isPassive, eventId) =>
    // A reset() or a withdrawn consent in the hook: the event still belongs to the session before, and nothing may be
    // stored for it any more.
    isPassive || before !== timesEnded ? (running ?? eventId) : resolveSessionId()
}

/** For a page view that waits for its title: by the time it's sent, the session could have run out. */
export const keepSessionAlive = (): void => {
  if (mayWriteToDevice()) {
    resolveSessionId()
  }
}

/**
 * This tab's session, or null before the first event and once it has expired. After a rotate() or
 * resetIdentity(), no event has carried it yet. Never starts, extends or re-reads one, so recording a
 * session cannot keep it alive.
 */
export const currentSession = (): StoredState | null => (state && !isExpired(state) ? state : null)

/** Kept in the session itself, so its other pages and tabs record too and every teardown clears it. */
export const setReplayTrigger = (replayTrigger: number): void => {
  if (!state) {
    return
  }
  const stored = mayWriteToDevice() ? read() : null
  // Another tab can have stored a new session meanwhile, whose ids a reset() put there.
  if (stored?.sessionId !== state.sessionId) {
    state = { ...state, replayTrigger }
    return
  }
  // Or, for the same one, a later event and a trigger of its own.
  state = {
    ...state,
    lastActivityTime: Math.max(state.lastActivityTime, stored.lastActivityTime),
    replayTrigger: stored.replayTrigger ?? replayTrigger,
  }
  write(state)
}

/**
 * Resets both session and device ID — call on logout. Returns false when the reset could not be made
 * durable: both failure arms log and return rather than throw, so a catch-only guard in reset()
 * reported success while the previous user's ids were still on the device.
 */
export const resetIdentity = (): boolean => {
  timesEnded++
  const now = Date.now()
  const next: StoredState = { sessionId: uuidv7(), startTime: now, lastActivityTime: now, deviceId: uuidv7() }
  state = next
  // Reachable from reset() while cookieless or denied, where persisting a fresh session + device id
  // would plant an identifier for a user who declined one. Clear instead of write — reset() means
  // "forget this user", and in those states nothing should be stored.
  if (!mayWriteToDevice()) {
    let cleared = true
    if (store && !store.removeItem(config.storageKey)) {
      log.error('Failed to clear the session during reset — the previous session may resurface on the next page load.')
      cleared = false
    }
    state = null
    lastPersistMs = 0
    return cleared
  }
  // Error, not warning: a failed persist means the previous session and device id resurface.
  if (store && !write(next)) {
    log.error('Failed to persist the identity reset; the previous session may resurface on the next page load.')
    return false
  }
  return true
}

// The opt-out teardown, as opposed to destroySession()'s runtime one: clears the persisted session
// and in-memory state while leaving the module configured, so a later resolveSessionId() lazily
// starts a fresh one. In cross-subdomain mode this removes the shared cookie, so the opt-out
// propagates to sibling subdomains. @see docs/design-notes/session.md
export const clearSession = (): boolean => {
  timesEnded++
  let cleared = true
  // Error level: in cross-subdomain mode a failed removal means the shared cookie survived.
  if (store && !store.removeItem(config.storageKey)) {
    log.error('Failed to clear the session from storage — it may resurface on the next page load.')
    cleared = false
  }
  state = null
  lastPersistMs = 0
  return cleared
}

export const destroySession = (): void => {
  // Teardown, not logout: the persisted session stays so a later init() resumes it. In
  // cross-subdomain mode removing it would end sessions site-wide from one page's teardown;
  // reset() and clearSession() are the deliberate discards.
  timesEnded++
  state = null
  store = null
  lastPersistMs = 0
  fallbackSessionId = ''
  isGrantedFn = null
  config = { ...DEFAULT_CONFIG }
}
