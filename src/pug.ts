import { create } from '@bufbuild/protobuf'
import { uuidv7 } from 'uuidv7'
import {
  type AutoCaptureConfig,
  type AutoCaptureController,
  type AutoCaptureSelection,
  createAutoCaptureController,
} from './auto-capture.js'
import { type BatchOptions, createBatchedTransport, type PurgeResult } from './batch.js'
import { type CrossSubdomainConfig, createCookieLayer } from './cookie.js'
import { IdentifyRequestSchema, ProfilesSDKService } from './gen/sdk/profiles/v1/profiles_pb.js'
import { createHello, type Hello } from './hello.js'
import { createKeptStore, type KeptCall, type KeptStore } from './kept-identify.js'
import { log, setDebugLogging } from './logger.js'
import { initUserAgentData } from './parsers.js'
import { createPersistentStore, type PersistentStore } from './persistence.js'
import {
  clearProfile,
  configureProfile,
  destroyProfile,
  getAnonymousId,
  isIdentified,
  landedInStore,
  markIdentified,
  resolveDistinctId,
} from './profile.js'
import { GrpcCode, ONE_SHOT_TIMEOUT_MS, RpcError, unaryCall } from './rpc.js'
import {
  clearSession,
  configureSession,
  currentTabId,
  destroySession,
  isTabLive,
  onConsentGranted,
  onTabHeartbeat,
  resetIdentity,
  resolveSessionId,
  type SessionConfig,
  touchTab,
} from './session.js'
import {
  type BeforeSendFn,
  configureBeforeSend,
  type EventIdentity,
  type JsonValue,
  type TrackFn,
  type TrackOptions,
  toEvent,
} from './track.js'
import {
  createTrackingConsent,
  deferredGrantedGate,
  type RejectConsent,
  type TrackingConsent,
  type TrackingConsentConfig,
  type TrackingConsentController,
  type TrackingGate,
} from './tracking-consent.js'
import {
  configureUrlRedaction,
  DEFAULT_ENDPOINT,
  DEVICE_ID_KEY,
  isAutomatedBrowser,
  isAutomationSuppressed,
  makeStorageKey,
  reservedPrefixOf,
  safeStringify,
  setAutomationSuppressed,
} from './utils.js'

export interface PugConfig {
  readonly endpoint: string
  readonly projectId: string
}

export interface InitOptions {
  readonly endpoint?: string | undefined
  readonly apiKey: string
  readonly batch?: BatchOptions | undefined
  readonly dryRun?: boolean | undefined
  /**
   * Send nothing at all from browsers driven by automation: WebDriver/CDP (Playwright, Puppeteer,
   * Selenium) and headless Chrome builds. **Off by default:** automation is tracked like any other
   * traffic, matching the rest of the platform, which tags bot traffic server-side rather than
   * dropping it.
   *
   * Turn it on to keep an e2e suite out of dashboards and off the project's metered event count.
   * Note that it also stops a test asserting the SDK sent an event from ever seeing one.
   *
   * On a match `init()` warns once and returns, leaving the API inert: every method does nothing and
   * logs to `console.debug`, the consent setters return `false`, and stored identity is left alone.
   * `isConsentPending()` still reports `true`; suppression is not an answer to a banner.
   */
  readonly excludeAutomatedBrowsers?: boolean | undefined
  /**
   * Logs the SDK's internal activity to `console.debug`. Off by default.
   *
   * Turn it on when events are not arriving: it reports each `track()` call, the drops this flag
   * governs (denied consent and `dryRun`), and whether auto-capture ended up with any trackers
   * active. Note that `console.debug` output sits in DevTools' "Verbose" level, which is hidden
   * until you enable it in the console's level filter.
   *
   * The drops this flag does *not* govern are the ones you never want hidden, so they are reported
   * regardless: a call before `init()` and a bad config warn, and an event too malformed to encode
   * errors. This flag can only widen what you see, never narrow it.
   */
  readonly debug?: boolean | undefined
  readonly session?: SessionConfig | undefined
  readonly autoCapture?: AutoCaptureConfig | undefined
  /**
   * The consent state to start from, or a `TrackingConsentConfig` (`initial`, `onReject`,
   * `persist`, `respectGpc`). **Defaults to `'cookieless'`**: events flow, but no identifier is
   * written to the device until the user actually answers; pass `'granted'` to opt into full
   * identity from the first event, or `'denied'` to capture nothing at all. A bare string is a
   * per-load seed; use the config form with `persist: true` to record the user's choice across
   * reloads.
   */
  readonly trackingConsent?: TrackingConsent | TrackingConsentConfig | undefined
  /**
   * Shares identity (anonymous ID, external ID, session state, persisted consent) across subdomains
   * of the same site via a first-party cookie on the registrable domain (e.g. `.example.com`).
   *
   * **Off by default.** Cross-subdomain identity trades browser-enforced same-origin isolation for
   * the weaker same-site trust model, so it must be a conscious opt-in per integrator; see
   * `docs/cross-domain-tracking-threat-model.md` in the backend `pug` repo.
   *
   * - `false` (default): origin-scoped `localStorage` only; no shared cookie.
   * - `true`: discover the widest settable domain (eTLD+1) with a write-probe. Degrades to a
   *   host-only cookie on localhost and IP hosts, and to `localStorage` when cookies are blocked.
   *   Cookies set from an HTTPS page carry `Secure`, so identity is shared only among HTTPS
   *   subdomains: an HTTP subdomain cannot read them. **Caution:** on a custom multi-tenant registrable
   *   domain that is not on the Public Suffix List (e.g. `tenant-a.myplatform.com` and
   *   `tenant-b.myplatform.com` run as separate customers), the probe returns the shared
   *   `myplatform.com`, letting sibling tenants read and overwrite each other's identity. Prefer
   *   an explicit `{ domain }` in that topology.
   * - `{ domain }`: pin an explicit cookie domain (falls back to a host-only cookie with a warning
   *   when the browser rejects it or it does not cover the current host).
   *
   * Cookie lifetime comes from the top-level `maxAgeDays`, which bounds every storage mode.
   *
   * With cross-subdomain sessions, the "rotate when all tabs closed" heuristic is disabled; sessions
   * end by idle/max timeout only, since tab liveness is unknowable across subdomains.
   */
  readonly crossSubdomainTracking?: CrossSubdomainConfig | undefined
  /**
   * How long the SDK's stored identifiers are kept, in days. Default 365; pass 390 for CNIL's
   * 13 months.
   *
   * The deadline is absolute (stamped when a value is first written, never extended by later
   * writes), so a returning visitor's identifiers age out on schedule rather than being renewed on
   * every visit. It covers the anonymous ID, any `identify()`ed external ID, session state and the
   * persisted consent choice, in both `localStorage` and cross-subdomain cookie modes. When the
   * consent record lapses, `isConsentPending()` is true again and your banner is shown afresh.
   *
   * Lowering it applies to existing visitors too: a stored deadline is clamped to the current
   * window on the next write, so tightening retention reaches the population that matters.
   *
   * Not covered: the outbound event queue, the identify() calls kept for the server, and the
   * tab-liveness registry, which stay on raw `localStorage`. None is a path identity survives a
   * withdrawal on: the registry and the kept calls are cleared by every consent teardown (the kept
   * calls by `reset()` too), and the queue by every teardown that *reduces* consent (leaving
   * `'granted'`, or landing on `'denied'`); it survives only a transition that does neither: a
   * re-assert of an unchanged cookieless state (identity-free events by construction), or a
   * `'denied'` to `'cookieless'` thaw, where the entry to `'denied'` already emptied it. `reset()`
   * additionally sends-and-drops the queue but leaves the registry, which holds per-tab timestamps
   * and no identifiers (and whose stale entries are pruned by their own idle timeout). A queue that
   * cannot reach the network is bounded by `batch.maxQueueSize`, not by this deadline.
   */
  readonly maxAgeDays?: number | undefined
  /**
   * Query and fragment params whose values are replaced with `redacted` in `$url`, `$referrer` and a
   * form's `action`. Defaults to a built-in list of credentials and direct identifiers (`token`,
   * `access_token`, `code`, `email`, `password`, ...) plus any param ending in `_token`, which covers
   * framework reset-link names like `reset_password_token`. Pass an array to replace that list
   * (matched case-insensitively by exact name; the `_token` suffix rule rides the default list and
   * never a replacement), or
   * `false` to disable redaction and capture URLs verbatim. An empty array warns and keeps the
   * default list; it would otherwise disable redaction exactly like `false`, but silently.
   *
   * Applied before `beforeSend`, so a hook can still mask more.
   */
  readonly redactUrlParams?: readonly string[] | false | undefined
  /**
   * Redacts, rewrites or drops each event before it is sent. Mutate `autoProperties` /
   * `customProperties` in place and return the event, `null` to drop it, or nothing at all.
   * `$url`, `$referrer` and a form's `action` arrive with `redactUrlParams` already applied; any
   * further masking (path segments, whole URLs) is this hook's job.
   *
   * Runs synchronously on every event, so keep it cheap. Fails closed: a throw, a malformed return
   * or a non-function value drops the event (or every event) rather than sending it unredacted.
   * `$projectId`/`$platform`/`$sdkVersion` are re-asserted afterwards; `sessionId`/`distinctId` are
   * not exposed. Unavailable on the one-tag install: `data-options` is JSON, which holds no
   * functions.
   */
  readonly beforeSend?: BeforeSendFn | undefined
}

export type {
  AutoCaptureConfig,
  AutoCaptureSelection,
  CrossSubdomainConfig,
  RejectConsent,
  TrackingConsent,
  TrackingConsentConfig,
}

/**
 * This page's record of an identify() call it holds, beside the stored call: its number, the
 * identityEpoch it entered the page under, and the anonymous id it was made under.
 */
interface PendingIdentify {
  readonly call: number
  readonly epoch: number
  readonly madeUnder: string
}

interface PugState {
  readonly config: PugConfig
  readonly transport: ReturnType<typeof createBatchedTransport>
  readonly hello: Hello
  readonly apiKey: string
  readonly dryRun: boolean
  readonly autoCapture: AutoCaptureController
  readonly trackingConsent: TrackingConsentController
  /**
   * The identify() calls held for the server, stored when made so a reload or a closed tab keeps them:
   * one an earlier page left goes first, and the latest waits behind it. A newer call replaces the latest.
   */
  readonly kept: KeptStore
  /** This page's records of the calls it holds, by call id. */
  readonly mine: Map<string, PendingIdentify>
  /** The anonymous ids an identify() landed under on this page: a later call made under one goes without it. */
  readonly landed: Set<string>
  /**
   * Calls this page has out, each as this page stored it when marking it sent: their records stay until
   * their answers, whatever another tab stores.
   */
  readonly sending: Map<string, KeptCall>
  /** Calls this page took over from a gone tab, still inside CLAIM_SETTLE_MS: none goes until its claim holds. */
  readonly settling: Set<string>
  /** Keeps this page's stored calls in step with other tabs'; removed by destroy(). */
  onStorage: ((event: StorageEvent) => void) | null
  /** Numbers identify() calls: only the latest is kept, and none undoes a later one that landed first. */
  identifyCalls: number
  /** The number of the identify() call applied last; an earlier call that lands after it is not applied. */
  appliedIdentifyCall: number
  /**
   * Bumped by reset() and by consent leaving granted. An identify() compares it after waiting for
   * Hello, so a call made for one identity never lands on the identity that replaced it.
   */
  identityEpoch: number
}

let state: PugState | null = null

// One-shot so a cookieless site calling identify() on every page doesn't spam the console.
let cookielessIdentifyWarned = false

// A suppressed init() also leaves no state, so "called before init()" would send an integrator
// hunting for a call they made. Debug: the bail already warned, and a suite may call these per page.

const reportNoState = (fn: string, preInitMessage: string): void => {
  if (isAutomationSuppressed()) {
    log.debug(`${fn}() ignored: this browser was excluded as automation by excludeAutomatedBrowsers.`)
    return
  }
  log.warn(preInitMessage)
}

// Hello is a network call, so it waits for tracking, like warmUserAgentData's device read, and a dry
// run never makes it.
const startHello = (current: PugState): void => {
  if (!current.dryRun && current.trackingConsent.isTracking()) {
    current.hello.start()
  }
}

/** reset() and consent leaving granted: a held identify(), or one still waiting for Hello, belongs to the identity just removed. */
const dropPendingIdentify = (current: PugState): void => {
  current.mine.clear()
  current.identityEpoch += 1
  current.kept.save([])
}

// Hello answered or was asked again: queued events go out if they may, and so does the held
// identify. A listener of an instance destroy() already replaced changes nothing.
const onHelloChange = (current: PugState): void => {
  if (state !== current) {
    return
  }
  current.transport.resume()
  void sendNext(current)
}

/**
 * Compile-time exhaustiveness marker: reaching it with a non-`never` argument is a type error, so
 * widening a union forces every dispatch over it to be revisited.
 *
 * Deliberately does not throw: the caller's `else` branch already logs the offending state by name,
 * and a throw would be swallowed by track()'s own try/catch and replace that with a generic message.
 */
const unreachable = (_state: never): void => {}

// Untrusted: the one-tag install feeds this from `data-options` JSON, where `"redactUrlParams":
// "token"` is the obvious mistake. Falling back to the default list keeps redaction on.
const resolveRedactUrlParams = (params: unknown): readonly string[] | false | undefined => {
  if (params === undefined || params === false) {
    return params
  }
  if (!Array.isArray(params) || params.some(p => typeof p !== 'string')) {
    log.warn('redactUrlParams must be an array of strings or `false`; using the default redaction list.')
    return undefined
  }
  // An empty list matches nothing, so it disables redaction exactly like `false` but silently,
  // and `userList.filter(...)` coming up empty reaches it without anyone meaning to.
  if (params.length === 0) {
    log.warn(
      'redactUrlParams is empty, which would disable URL redaction; using the default list. Pass `false` to disable it deliberately.',
    )
    return undefined
  }
  return params
}

// Untrusted: one-tag installs feed these from JSON, where `"dryRun": "false"` is truthy and so
// silently enables what it names. Warn rather than coerce: coercing would move existing behavior.
const warnOnNonBoolean = (options: InitOptions, key: 'debug' | 'dryRun' | 'excludeAutomatedBrowsers'): void => {
  const value = options[key]
  if (value !== undefined && typeof value !== 'boolean') {
    log.warn(`${key} must be a boolean; received ${typeof value}. See the README options table.`)
  }
}

// High-entropy client hints are themselves a device read, so skip them for an untracked user. Takes
// the branded gate: passing `isGranted` here would silently stop warming hints in cookieless mode,
// and both are `() => boolean`, so only the brand makes that a compile error.
const warmUserAgentData = (isTracking: TrackingGate): void => {
  if (!isTracking()) {
    return
  }
  try {
    initUserAgentData()
  } catch (err) {
    log.warn('Failed to initialize user agent data:', err)
  }
}

// Events carry URLs, referrers and identifiers; over http they cross the network in the clear.
// A warning, not a refusal: a self-hosted collector on localhost is a legitimate dev setup.
const warnOnInsecureEndpoint = (endpoint: string): void => {
  try {
    const { protocol, hostname } = new URL(endpoint)
    const localhost = hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]'
    if (protocol !== 'https:' && !localhost) {
      log.warn(`endpoint "${endpoint}" is not https: events will be sent unencrypted.`)
    }
  } catch {
    log.warn(`endpoint "${endpoint}" is not a valid URL.`)
  }
}

/**
 * Reports a failed `init()` phase without letting it escape: `init()` must not throw into a host
 * application, and the SDK still runs (degraded) with the phase skipped.
 *
 * A `TypeError` here is one of the three consent-gate head guards firing: an SDK wiring fault, not a
 * hostile browser, so it is reported at error and named as such rather than as a warn that reads
 * like a blocked cookie store. @see docs/design-notes/tracking-consent.md#the-head-guards
 */
const reportInitFailure = (what: string, err: unknown): void => {
  if (err instanceof TypeError) {
    log.error(`Failed to ${what}. This is an SDK wiring error, not an environment failure:`, err)
    return
  }
  log.warn(`Failed to ${what}:`, err)
}

export const init = (projectId: string, options: InitOptions) => {
  if (typeof window === 'undefined') {
    log.warn('init() called in a non-browser environment, skipping.')
    return
  }

  if (!projectId || typeof projectId !== 'string') {
    throw new Error('[Pug SDK] projectId is required and must be a non-empty string')
  }

  if (!options.apiKey || typeof options.apiKey !== 'string') {
    throw new Error('[Pug SDK] apiKey is required and must be a non-empty string')
  }

  if (state) {
    log.warn('Already initialized.')
    return
  }

  // Before any other setup, so init's own debug output is captured too.
  setAutomationSuppressed(false)
  setDebugLogging(options.debug ?? false)

  const config: PugConfig = { endpoint: options.endpoint || DEFAULT_ENDPOINT, projectId }

  // Validate-and-log only, above the bail: the automated browser is CI, where a config mistake is
  // likeliest to be read.
  warnOnInsecureEndpoint(config.endpoint)
  warnOnNonBoolean(options, 'debug')
  warnOnNonBoolean(options, 'dryRun')
  warnOnNonBoolean(options, 'excludeAutomatedBrowsers')
  // No compiler protects a JS or one-tag install, so a silently ignored sanitizer means URLs the
  // integrator believes are masked lose that masking.
  if ('sanitizeUrl' in options) {
    log.warn(
      'sanitizeUrl was removed and is ignored. Known-sensitive query and fragment params are redacted by default (see redactUrlParams); any further masking belongs in beforeSend.',
    )
  }
  const redactUrlParams = resolveRedactUrlParams(options.redactUrlParams)

  // Ahead of every listener, storage write and network call: the server can only tag automation,
  // and a tagged event is still metered. Warn, not debug: whoever debugs the silence didn't set it.
  if (options.excludeAutomatedBrowsers === true && isAutomatedBrowser()) {
    setAutomationSuppressed(true)
    log.warn(
      'Automated browser detected (WebDriver or headless Chrome) and excludeAutomatedBrowsers is set. This SDK instance is inert: no listeners, no storage, no events, and stored identity is left untouched. Remove excludeAutomatedBrowsers to track this traffic.',
    )
    return
  }

  // Late-bound: the controller needs the store, the store needs the cookie layer. Until the
  // assignment below the gate reads as *not granted*; see deferredGrantedGate for why that
  // fail-closed window is sound whatever runs inside it, and costless today: the one store access
  // in it is the consent-record read, whose own ungated restore re-write lands the value on the
  // shared domain that the suppressed twin promotion would have.
  let consentRef: TrackingConsentController | null = null
  const cookieGate = deferredGrantedGate(() => consentRef)

  let store: PersistentStore | null = null
  try {
    // The cookie probes (availability + domain discovery) run before consent is read: the consent
    // record itself may ride the shared cookie, so the layer cannot wait on the answer. They are
    // capability checks (random names, max-age at most 3s, deleted on the spot), never identifiers.
    store = createPersistentStore(
      createCookieLayer(options.crossSubdomainTracking ?? false, cookieGate),
      options.maxAgeDays,
    )
  } catch (err) {
    reportInitFailure('initialize persistence', err)
  }

  // Before configureProfile, so its init-time expiry refresh can be gated on consent: no identity
  // cookie write while denied (threat model constraint #6, in the backend `pug` repo).
  const trackingConsent = createTrackingConsent(projectId, options.trackingConsent, store)
  consentRef = trackingConsent

  try {
    configureSession(projectId, options.session, store, trackingConsent.isGranted)
  } catch (err) {
    reportInitFailure('configure session tracking', err)
  }

  try {
    configureProfile(projectId, store, trackingConsent.isGranted)
  } catch (err) {
    reportInitFailure('configure profile', err)
  }

  warmUserAgentData(trackingConsent.isTracking)

  configureBeforeSend(options.beforeSend)
  configureUrlRedaction(redactUrlParams)

  // After the automation bail, like every other network effect. Each reads the other only from a
  // closure, so neither has to exist first.
  const hello = createHello(config.endpoint, () => transport.maxQueueSize)
  const keptKey = makeStorageKey(projectId, 'kept_identify')
  const transport = createBatchedTransport(
    config.endpoint,
    options.apiKey,
    projectId,
    {
      may: () => hello.may('sdk.events.v1'),
      mayBeacon: () => hello.mayBeacon('sdk.events.v1'),
      recheck: () => hello.recheck(),
    },
    options.batch,
  )
  const autoCapture = createAutoCaptureController(track, trackingConsent.isTracking)

  state = {
    config,
    transport,
    hello,
    apiKey: options.apiKey,
    dryRun: options.dryRun ?? false,
    autoCapture,
    trackingConsent,
    kept: createKeptStore(keptKey),
    mine: new Map(),
    landed: new Set(),
    sending: new Map(),
    settling: new Set(),
    onStorage: null,
    identifyCalls: 0,
    appliedIdentifyCall: 0,
    identityEpoch: 0,
  }
  const created = state
  hello.onChange(() => onHelloChange(created))
  created.onStorage = event => {
    if (event.key === null || event.key === keptKey) {
      reconcileKept(created)
    }
  }
  window.addEventListener('storage', created.onStorage)
  onTabHeartbeat(() => takeOver(created))
  // In the background (spec 9.4): nothing in init waits for the answer.
  startHello(state)

  if (state.dryRun) {
    log.warn('Dry run mode enabled: events will not be sent.')
  }
  if (state.trackingConsent.getConsent() === 'denied') {
    log.warn(
      'Tracking consent is denied: automatic capture is off and track()/identify() are dropped until optInTracking() is called. Check isTrackingEnabled() to detect this state.',
    )
  }
  if (state.trackingConsent.getConsent() === 'cookieless') {
    log.debug('Cookieless mode: events flow without stored identity; identify() is disabled until consent is granted.')
  }

  // Entering a non-granted state via config must leave the device as setTrackingConsent() would.
  // Gated on isAuthoritative() so it only fires for the user's own recorded choice: without
  // persistence the value is a per-load placeholder, and purging on that mints a new identity every
  // load. @see docs/design-notes/pug.md#non-granted-init
  if (!state.trackingConsent.isGranted()) {
    // A stored identify() goes wherever the queue goes for consent: denied by choice or by default.
    state.kept.save([])
    if (state.trackingConsent.isAuthoritative()) {
      // purgePersistedIdentity() drops the queue first, so it is not purged separately here.
      // init() returns void, so this outcome must not be left to be inferred from per-key errors: a
      // purge that did not land means a later optInTracking() resumes the PRE-EXISTING identity.
      if (!purgePersistedIdentity({ dropQueue: true })) {
        log.error(
          'Could not fully remove stored identity for a non-granted consent state. Identifiers may survive on this device, and granting consent later may resume the previous identity rather than minting a fresh one.',
        )
      }
    } else {
      // The queue goes either way, unlike identity: it is an outbound buffer, not an identifier a
      // later grant could resolve.
      const queueDropped = purgeQueuedEvents({ send: false }).ok
      // Identity is deliberately skipped (see isAuthoritative()), and saying so is what tells an
      // integrator passing a bare 'cookieless'/'denied' that the documented purge did not run. The
      // phrase is conditioned on the result: unconditional, it contradicted the queue's own error.
      log.debug(
        `Consent is not granted but was not restored from storage, so it is a config seed rather than a recorded choice; ${
          queueDropped
            ? 'the queued-events purge landed'
            : 'the queued-events purge did not fully land (see the error above)'
        }, and stored identity was left in place. Use trackingConsent.persist to record the choice.`,
      )
      // Debug above, because this branch is a no-op on every default install, which is also why it
      // could never reach the case it exists for. isIdentified() separates the two: a true here
      // means a durable, routinely email-shaped identifier is being kept under a state the
      // integrator spelled as non-granted, so it warns.
      // @see docs/design-notes/pug.md#non-granted-init
      if (isIdentified()) {
        log.warn(
          "Consent is not granted, but a previous identify() left an externalId on this device and it was NOT removed: the state came from config rather than from storage, so it may be a pre-banner placeholder rather than the user's choice. Pass trackingConsent.persist to record real choices, or call optOutTracking() once the user has actually rejected.",
        )
      }
    }
  }

  takeOver(state)
  state.autoCapture.setDesired(options.autoCapture)

  log.debug('Initialized.')
}

export const setAutoCapture = (autoCapture: AutoCaptureConfig): void => {
  if (!state) {
    reportNoState('setAutoCapture', 'setAutoCapture() called before init().')
    return
  }
  state.autoCapture.setDesired(autoCapture)
  // isTracking, not isGranted: the controller attaches listeners whenever events flow, which
  // includes cookieless. Keying this on full consent printed "activate after opt-in" in cookieless
  // mode, where they had already activated, the exact conflation the predicate split prevents.
  if (!state.trackingConsent.isTracking()) {
    log.debug('setAutoCapture() stored selection; listeners activate after opt-in.')
  }
}

/**
 * Drops the queued events off the device. `send: false` on every consent teardown: beaconing after
 * a withdrawal is a fresh transmission of the data just refused; `reset()` sends first.
 *
 * Split from the identity purge because the queue is an outbound buffer, not an identifier anything
 * reads back, so `isAuthoritative()` does not apply to it.
 * @see docs/design-notes/pug.md#non-granted-init
 */
const purgeQueuedEvents = ({ send }: { send: boolean }): PurgeResult => {
  // A null state means the transport was never built, so the queue was not purged. Report that
  // rather than defaulting to success inside a privacy teardown.
  if (!state) {
    return { ok: false, destroyed: 0 }
  }
  try {
    // No message for `ok: false` or a dropped beacon: the queue's own purge() and reportBeaconLoss
    // each report at their site with the cause in hand; anything here would guess at both.
    const result = state.transport.purgeQueue({ send })
    // Keyed on `destroyed`, not a buffer count, so a purge that left the persisted key behind claims
    // no destruction, and on `!send`, since reset() beacons them out first.
    // @see docs/design-notes/pug.md#purge-reporting
    if (!send && result.destroyed > 0) {
      log.warn(
        `Dropped ${result.destroyed} queued event(s) collected under a previous consent state, unsent: they may include identified payloads, which must not be held or transmitted once consent is no longer granted.`,
      )
    }
    return result
  } catch (err) {
    log.error('Failed to purge queued events:', err)
    return { ok: false, destroyed: 0 }
  }
}

/**
 * Drops every persisted identifier: anonymous ID, external ID, session, and the tab registry,
 * including the shared cookie in cross-subdomain mode, so the purge propagates to sibling
 * subdomains. Returns false when any removal could not be confirmed, which in cross-subdomain
 * mode means an identity cookie survived on the registrable domain and will resurface.
 *
 * Idempotent in end state but not side-effect-free: it issues removals (cookie deletions when
 * cross-subdomain) and may log an error on an unconfirmed removal even when nothing was stored.
 *
 * `dropQueue` states that this purge accompanies a consent *reduction*. The identity removals are
 * end-state no-ops on a re-assert; the queue drop is not.
 * @see docs/design-notes/pug.md#dropqueue
 */
const purgePersistedIdentity = ({ dropQueue }: { dropQueue: boolean }): boolean => {
  // Runs first, while those events still exist.
  let purged = dropQueue ? purgeQueuedEvents({ send: false }).ok : true
  try {
    purged = clearProfile() && purged
  } catch (err) {
    log.error('Failed to clear profile:', err)
    purged = false
  }
  try {
    purged = clearSession() && purged
  } catch (err) {
    log.error('Failed to clear session:', err)
    purged = false
  }
  return purged
}

/**
 * Sets the tracking consent state, the general form of optInTracking()/optOutTracking(),
 * covering the third state: 'cookieless' keeps events flowing with a server-derived,
 * daily-rotating anonymous identity and writes no identifiers to the device.
 *
 * Leaving 'granted' purges persisted identity (profile + session + tab registry, including the
 * cross-subdomain cookie); no identifier may linger for a user who withdrew consent.
 * Granting later mints a fresh identity lazily on the next event; pre-consent events
 * stay permanently anonymous (no retroactive linking).
 *
 * Returns **false** when the change did not fully take effect: called before `init()`, an invalid
 * state (consent then fails closed to `'denied'`), a choice that could not be persisted, or an
 * identifier that could not be removed. After `init()` a valid state is always applied in memory, so
 * `false` means "applied, not fully durable" rather than "ignored"; only the pre-`init()` case and
 * an `excludeAutomatedBrowsers` bail are genuinely ignored, the first of which a banner racing
 * initialization is most likely to hit. A failed
 * tab-registry re-arm on entering `'granted'` warns without failing the call: it is neither
 * identity nor durability, and a later grant or `init()` re-arms it.
 */
export const setTrackingConsent = (consent: TrackingConsent): boolean => {
  if (!state) {
    reportNoState('setTrackingConsent', 'setTrackingConsent() called before init().')
    return false
  }
  const wasTracking = state.trackingConsent.isTracking()
  const wasGranted = state.trackingConsent.isGranted()
  let ok = state.trackingConsent.set(consent)
  const resolved = state.trackingConsent.getConsent()
  // Consent side effects run before apply(), matching init(). The order is defense in depth: the
  // drop predicate below never purges on a transition that arms a tracker, but if that invariant
  // ever loosens, purging after apply() would destroy the newly-armed tracker's synchronous
  // page_view (the first event of every mid-page cookieless session) unsent.
  if (resolved === 'granted') {
    // Re-arm the tab-liveness registry configureSession() skipped while consent withheld it.
    // Without this the "rotate when all tabs closed" heuristic stays dead for the page's life, and
    // under the README's consent-first flow it would never arm at all.
    try {
      onConsentGranted()
    } catch (err) {
      log.warn('Failed to re-arm tab tracking after consent was granted:', err)
    }
  } else {
    // identify() runs only while granted.
    dropPendingIdentify(state)
    // Identity removals run on every non-granted resolve: required when leaving 'granted', and
    // from another non-granted state a no-op in end state, though not free: they still issue
    // removals and may log on an unconfirmed one. The queue drop is scoped tighter, to transitions
    // that actually reduce consent: leaving 'granted' (the consented queue holds identified
    // payloads the user just withdrew consent for), or landing on 'denied' (a kept cookieless
    // queue would be beaconed by the next pagehide, transmission after a full reject). A
    // re-assert of an unchanged non-granted state (a CMP restating its state on every load)
    // keeps the cookieless queue: those events are identity-free by construction, and purging
    // them destroyed the pre-banner page_view of every mid-page cookieless session for no
    // privacy gain, while a granted to granted re-assert kept its queue untouched.
    const dropQueue = resolved === 'denied' || wasGranted
    ok = purgePersistedIdentity({ dropQueue }) && ok
  }
  state.autoCapture.apply()
  // Only on the transition *into* tracking: initUserAgentData() clears the hint cache synchronously
  // and refills it asynchronously, so a re-assert would drop $osVersion/$device from every event
  // until the new request resolved.
  if (!wasTracking) {
    warmUserAgentData(state.trackingConsent.isTracking)
    startHello(state)
  } else if (!state.trackingConsent.isTracking()) {
    // Hello is a network call too, so nothing asks it while consent is denied.
    state.hello.pause()
  }
  log.debug(`Tracking consent set to "${resolved}".`)
  return ok
}

export const optInTracking = (): boolean => {
  if (!state) {
    // Guarded so the warning names this function rather than setTrackingConsent, matching optOut.
    reportNoState('optInTracking', 'optInTracking() called before init().')
    return false
  }
  return setTrackingConsent('granted')
}

/**
 * Applies the rejection state: `'denied'`, or `trackingConsent.onReject` when configured. Pass
 * `onReject: 'cookieless'` and the banner's reject branch keeps identity-free traffic counts without
 * naming the state itself. Either way persisted identity is torn down (see setTrackingConsent);
 * consent stays persisted so the rejection survives reloads.
 */
export const optOutTracking = (): boolean => {
  if (!state) {
    reportNoState('optOutTracking', 'optOutTracking() called before init().')
    return false
  }
  return setTrackingConsent(state.trackingConsent.getRejectState())
}

/**
 * Whether events are being tracked right now: true for granted **and** cookieless; use
 * `getTrackingConsent()` to distinguish them. Reflects consent only, independent of `dryRun`.
 * `false` before `init()` is accurate rather than a placeholder: nothing is being tracked yet.
 */
export const isTrackingEnabled = (): boolean => {
  if (!state) {
    reportNoState('isTrackingEnabled', 'isTrackingEnabled() called before init().')
    return false
  }
  return state.trackingConsent.isTracking()
}

/**
 * The consent state the SDK is acting on, or `undefined` before `init()`: a persisted choice is only
 * read from storage during `init()`, so before then there is genuinely no answer. `undefined` rather
 * than `'denied'`, which a banner would read as a real opt-out and re-prompt someone who opted in.
 */
export const getTrackingConsent = (): TrackingConsent | undefined => {
  if (!state) {
    reportNoState(
      'getTrackingConsent',
      'getTrackingConsent() called before init(); returning undefined: a persisted choice is only read during init().',
    )
    return undefined
  }
  return state.trackingConsent.getConsent()
}

/**
 * Whether the user has yet to make a choice: the banner gate. `getTrackingConsent()` cannot answer
 * this: before any answer it reports the `initial` seed, so a seeded state and a chosen one read
 * identically. `true` before `init()`, since nothing has been read from storage yet.
 */
export const isConsentPending = (): boolean => {
  if (!state) {
    reportNoState(
      'isConsentPending',
      'isConsentPending() called before init(); returning true: a persisted choice is only read during init().',
    )
    return true
  }
  return state.trackingConsent.isPending()
}

export const destroy = () => {
  if (typeof window === 'undefined') {
    return
  }

  if (!state) {
    reportNoState('destroy', 'destroy() called but SDK is not initialized.')
    // A suppressed init() returns after setDebugLogging() but before state, so both are ours to undo.
    setAutomationSuppressed(false)
    setDebugLogging(false)
    return
  }

  state.autoCapture.destroy()

  try {
    state.transport.destroy()
  } catch (err) {
    log.error('Error during transport destroy:', err)
  }
  // After the transport, whose farewell beacon asks Hello whether it may go out.
  state.hello.destroy()
  const kept = state.trackingConsent.isGranted() ? state.kept.load() : []
  if (kept !== 'foreign' && kept.length > 0) {
    log.debug('destroy() kept identify() for the next init().')
  }
  if (state.onStorage) {
    window.removeEventListener('storage', state.onStorage)
  }

  destroySession()
  destroyProfile()
  configureBeforeSend(undefined)
  configureUrlRedaction(undefined)
  setDebugLogging(false)

  cookielessIdentifyWarned = false
  setAutomationSuppressed(false)
  state = null
}

/**
 * Clears the current user's identity for a logout or account switch: a fresh session and device ID,
 * queued events beaconed once and then dropped off the device (consent is unchanged here, so they
 * were agreed to at collection time), and the stored profile removed; the next person on a shared
 * device must not inherit any of it. Not a consent change; that is optOutTracking()/
 * setTrackingConsent().
 *
 * Returns **false** when an identifier or queue key could not be verifiably removed: with
 * `crossSubdomainTracking` that means an identity cookie survived on the registrable domain. A
 * dropped farewell beacon logs at its own site but does not fail the reset: this boolean answers
 * for the device, and beacons fail routinely under content blockers.
 */
export const reset = (): boolean => {
  if (typeof window === 'undefined') {
    return false
  }
  if (!state) {
    reportNoState('reset', 'reset() called but SDK is not initialized.')
    return false
  }
  let ok = true
  dropPendingIdentify(state)
  try {
    // Aggregated, not merely called: resetIdentity()'s failure arms log and return rather than
    // throw, so a catch-only guard reported success with the previous user's ids still on the device.
    ok = resetIdentity() && ok
  } catch (err) {
    log.error('Failed to reset identity:', err)
    ok = false
  }
  // After identify() the queued events' distinctId is the outgoing user's externalId, so on a shared
  // device the next person must not inherit them. Sent once first: consent is unchanged here, so
  // they were agreed to at collection time.
  ok = purgeQueuedEvents({ send: true }).ok && ok
  try {
    ok = clearProfile() && ok
  } catch (err) {
    log.error('Failed to clear profile:', err)
    ok = false
  }
  return ok
}

/**
 * Never throws: invalid input, calls before init(), denied consent, dryRun, and RPC failures are
 * logged and the promise resolves without sending. Callers may await it without their own try/catch.
 * On first identify, includes anonymousId (for profile merge) and, if available, deviceId (for push device linking).
 */
export const identify = async (externalId: string, traits?: Record<string, JsonValue>): Promise<void> => {
  try {
    if (typeof window === 'undefined') {
      log.warn('identify() called in a non-browser environment, skipping.')
      return
    }
    if (!state) {
      reportNoState('identify', 'identify() called before init().')
      return
    }
    if (!externalId || typeof externalId !== 'string') {
      log.error('identify() requires a non-empty externalId string.')
      return
    }
    // Mirrors the server's own Identify rules (`external_id.reserved_prefix`,
    // `external_id.reserved_crawler_prefix`), to fail fast with a message naming the prefix.
    const reserved = reservedPrefixOf(externalId)
    if (reserved) {
      log.error(
        `identify() rejected: externalId must not start with the reserved "${reserved}" prefix, which the server uses for ids it derives itself.`,
      )
      return
    }
    if (!state.trackingConsent.isGranted()) {
      if (state.trackingConsent.getConsent() === 'cookieless') {
        // Warn, not debug: isTrackingEnabled() is true in cookieless, so the obvious pre-flight
        // check takes the branch, resolves cleanly and identifies nobody, and a debug-gated message
        // is invisible to exactly the integrator debugging that. Once per init(), since a cookieless
        // site may call identify() on every page.
        if (!cookielessIdentifyWarned) {
          cookielessIdentifyWarned = true
          log.warn(
            'identify() is disabled in cookieless mode and this call was dropped. Grant consent to enable identity. Gate on getTrackingConsent() === "granted" rather than isTrackingEnabled(), which is true in cookieless mode.',
          )
        }
      } else {
        log.debug('identify() dropped because tracking consent is denied.')
      }
      return
    }
    if (state.dryRun) {
      log.debug('dryRun: would identify')
      return
    }

    // Stored as the latest from when it is made, replacing a kept one at once, so a Hello settle before
    // it goes out doesn't send the call it replaced, and a reload or a closed tab doesn't lose it.
    const current = state
    const anonymousId = getAnonymousId()
    const landed = landedUnder(current, anonymousId)
    let deviceId = ''
    if (!landed) {
      try {
        deviceId = localStorage.getItem(DEVICE_ID_KEY) ?? ''
      } catch (err) {
        log.warn('localStorage access failed for device ID, skipping push device linking:', err)
      }
    }
    const call: KeptCall = {
      id: uuidv7(),
      externalId,
      traits: traits ?? {},
      anonymousId: landed ? '' : anonymousId,
      ...(deviceId && { deviceId }),
      tab: currentTabId(),
    }
    current.mine.set(call.id, { call: ++current.identifyCalls, epoch: current.identityEpoch, madeUnder: anonymousId })
    // A gone tab's restored call becomes this page's first, so the new call goes behind it.
    takeOver(current)
    keepLatest(current, call)
    await current.hello.ready()
    if (state !== current || !current.mine.has(call.id)) {
      log.debug('identify() dropped: reset(), destroy() or a consent change ran while it waited for the server.')
      return
    }
    await sendNext(current)
  } catch (err) {
    // Don't interpolate externalId: it is frequently PII (email, account id).
    log.error('Unexpected error in identify():', err)
  }
}

/**
 * Whether an identify() has landed under `id`: this page's own landings, the identity it holds, or
 * the stored profile read again, which another tab's landing reaches. "" marks a call stored after
 * its id had landed. A call that goes out sends its anonymous id and device id only while not.
 */
const landedUnder = (current: PugState, id: string): boolean =>
  id === '' || current.landed.has(id) || (id === getAnonymousId() && isIdentified()) || landedInStore(id)

/** Stores `call` as the latest: it replaces the one before it, unless that one was restored, which goes first. */
const keepLatest = (current: PugState, call: KeptCall): void => {
  const calls = current.kept.load()
  const restored = calls !== 'foreign' && calls[0]?.restored ? [calls[0]] : []
  if (calls !== 'foreign') {
    for (const old of calls) {
      // A replaced call already out keeps its record: its answer still decides the link.
      if (!old.restored && !old.sent) {
        current.mine.delete(old.id)
      }
    }
  }
  current.kept.save([...restored, call])
  touchTab()
}

// After claiming another tab's calls, a tab waits this long, then sends only what still names it. Two tabs
// that found the same gone owner at once (two reloads, each answered by a cached Hello within milliseconds)
// have by then each seen the other's write, which reaches other tabs within a few milliseconds: 100 ms
// leaves room for that and stays well below a Hello ask that isn't cached.
const CLAIM_SETTLE_MS = 100

/**
 * Takes over the stored calls of a tab that is gone: its registry entry went on pagehide, or went stale
 * when it crashed. A call that tab had sent is left to its keepalive request and removed, never sent
 * again; one it hadn't is claimed for this tab, the first of the list as the restored call, and goes once
 * CLAIM_SETTLE_MS has shown the claim held. Runs at init, on each identify(), on each storage event and
 * on this tab's activity heartbeat; at init every other page load's tab is gone, so it restores them.
 */
const takeOver = (current: PugState): void => {
  if (state !== current || !current.trackingConsent.isGranted() || current.dryRun) {
    return
  }
  const calls = current.kept.load()
  const tab = currentTabId()
  const gone = calls === 'foreign' ? [] : calls.filter(call => call.tab !== tab && !isTabLive(call.tab))
  if (calls === 'foreign' || gone.length === 0) {
    return
  }
  current.kept.save(
    calls
      .filter(call => !(call.sent && gone.includes(call)))
      .map(
        (call, i): KeptCall =>
          gone.includes(call) ? { ...call, tab, ...(i === 0 && { restored: true as const }) } : call,
      ),
  )
  touchTab()
  const ids: string[] = []
  for (const call of gone) {
    if (!call.sent) {
      ids.push(call.id)
      current.settling.add(call.id)
      current.mine.set(call.id, { call: 0, epoch: current.identityEpoch, madeUnder: call.anonymousId })
    }
  }
  if (ids.length > 0) {
    log.debug('identify() from an earlier page waits for the server.')
    setTimeout(() => {
      for (const id of ids) {
        current.settling.delete(id)
      }
      void current.hello.ready().then(() => sendNext(current))
    }, CLAIM_SETTLE_MS)
  }
}

/**
 * Another tab changed the stored calls: this page forgets the ones no longer stored as its own (landed,
 * dropped or replaced there) unless it has them out, takes over a gone tab's, and sends what is next.
 */
const reconcileKept = (current: PugState): void => {
  if (state !== current) {
    return
  }
  let calls = current.kept.load()
  const tab = currentTabId()
  // A tab that lost this one's registry entry takes it for gone, and can claim a call this page has out
  // from a read made before the sent mark: unsent in that claim, it would go again when the claim's window
  // ends. This page writes back the record it stored, inside that window. A claim marked sent is not
  // written over: the other tab has the call out too, and two write-backs would answer each other.
  const claimedOut = (call: KeptCall): KeptCall | undefined =>
    call.tab !== tab && !call.sent ? current.sending.get(call.id) : undefined
  if (calls !== 'foreign' && calls.some(claimedOut)) {
    calls = calls.map(call => claimedOut(call) ?? call)
    current.kept.save(calls)
    touchTab()
  }
  for (const id of [...current.mine.keys()]) {
    if (!current.sending.has(id) && (calls === 'foreign' || !calls.some(call => call.id === id && call.tab === tab))) {
      current.mine.delete(id)
    }
  }
  takeOver(current)
  void sendNext(current)
}

/** Removes a call that landed or failed, and this page's record of it. */
const settleKept = (current: PugState, id: string): void => {
  current.mine.delete(id)
  const calls = current.kept.load()
  if (calls !== 'foreign' && calls.some(call => call.id === id)) {
    current.kept.save(calls.filter(call => call.id !== id))
  }
}

/**
 * A landed call becomes the identity's external id unless a reset(), destroy() or consent change ran
 * since it entered the page, a later call landed first, or it was made under an anonymous id this page
 * doesn't hold, as one an earlier page restored may be: that one links its history on the server only.
 */
const applyLanded = (current: PugState, call: KeptCall, record: PendingIdentify): void => {
  if (record.epoch !== current.identityEpoch || !current.trackingConsent.isGranted()) {
    log.debug('identify() was not applied: reset(), destroy() or a consent change ran while it was in flight.')
  } else if (record.call < current.appliedIdentifyCall) {
    log.debug('identify() was not applied: a later identify() landed first.')
  } else if (record.madeUnder !== '' && record.madeUnder === getAnonymousId()) {
    // Applied even when a newer call is still out: that one may yet fail or be kept.
    markIdentified(call.externalId)
    current.appliedIdentifyCall = record.call
  }
}

const unsent = ({ sent: _, ...call }: KeptCall): KeptCall => call

/**
 * Sends the identify() that is next, and never throws: the first stored call, when this tab owns it,
 * it isn't out already, and Hello says identifies may run (spec 9.3). It is marked sent first, so no
 * other tab sends it again. Once destroy() has run, its answer changes nothing at all.
 *
 * Answered unimplemented, the server may have changed under the page: Hello is asked again, and if it
 * now holds, or brought no fresh answer, the call stays stored, unsent, and goes again once Hello next
 * settles. A reset(), consent change or newer call meanwhile has already dropped it.
 */
const sendNext = async (current: PugState): Promise<void> => {
  try {
    if (state !== current || !current.trackingConsent.isGranted()) {
      return
    }
    const calls = current.kept.load()
    const call = calls === 'foreign' ? undefined : calls[0]
    // Read again now, so a claim another tab wrote since is seen before anything goes out.
    if (
      !call ||
      calls === 'foreign' ||
      call.sent ||
      call.tab !== currentTabId() ||
      current.settling.has(call.id) ||
      !current.hello.may('sdk.profiles.v1')
    ) {
      return
    }
    const out: KeptCall = { ...call, sent: true }
    current.kept.save([out, ...calls.slice(1)])
    current.sending.set(call.id, out)
    touchTab()
    const record = current.mine.get(call.id) ?? { call: 0, epoch: current.identityEpoch, madeUnder: call.anonymousId }
    const landed = landedUnder(current, call.anonymousId)
    const req = create(IdentifyRequestSchema, {
      externalId: call.externalId,
      ...(Object.keys(call.traits).length > 0 && { traits: call.traits as Record<string, JsonValue> }),
      ...(!landed && { anonymousId: call.anonymousId }),
      ...(!landed && call.deviceId && { deviceId: call.deviceId }),
    })
    try {
      await unaryCall(
        current.config.endpoint,
        current.apiKey,
        ProfilesSDKService.method.identify,
        req,
        ONE_SHOT_TIMEOUT_MS,
        true,
      )
    } catch (err) {
      current.sending.delete(call.id)
      if (state !== current) {
        return
      }
      if (err instanceof RpcError && err.code === GrpcCode.Unimplemented) {
        const fresh = await current.hello.recheck()
        if (state !== current) {
          return
        }
        if (!fresh || !current.hello.may('sdk.profiles.v1')) {
          const now = current.kept.load()
          if (now !== 'foreign' && now.some(kept => kept.id === call.id)) {
            current.kept.save(now.map(kept => (kept.id === call.id ? unsent(kept) : kept)))
          } else {
            log.debug(
              'identify() dropped: reset(), destroy() or a consent change ran while the server was asked again.',
            )
          }
          return
        }
      }
      // The server is the sole validator by design, so a rejection here is the only signal that a
      // trait or externalId was invalid. Surfaced as-is, since RpcError carries the server's message.
      log.error('Failed to identify:', err)
      settleKept(current, call.id)
      await sendNext(current)
      return
    }
    current.sending.delete(call.id)
    if (state !== current) {
      return
    }
    if (req.anonymousId) {
      current.landed.add(req.anonymousId)
    }
    applyLanded(current, call, record)
    settleKept(current, call.id)
    await sendNext(current)
  } catch (err) {
    // Don't interpolate externalId: it is frequently PII (email, account id).
    log.error('Unexpected error in identify():', err)
  }
}

/** This function must never throw. Callers (e.g. monkey-patched history.pushState) rely on it being safe. */
export const track: TrackFn = (kind: string, props?: Record<string, unknown>, opts?: TrackOptions) => {
  try {
    if (typeof window === 'undefined') {
      return
    }

    if (!state) {
      reportNoState('track', 'track() called before init().')
      return
    }

    const consent = state.trackingConsent.getConsent()

    // An allow-list, not a deny-check: written the other way an unhandled state fell through to the
    // full-identity arm, so a fourth state meaning "more restrictive than granted" would silently
    // get full tracking plus persisted identifiers. Here it drops, and `unreachable` makes widening
    // TrackingConsent a compile error at this dispatch, the one place that must decide.
    //
    // The cookieless arm never touches the identity modules, so their lazy-create/refresh paths
    // cannot write anything. Scoped to track(): init() and setTrackingConsent() do reach them.
    let identity: EventIdentity | null = null
    if (consent === 'granted') {
      identity = { sessionId: resolveSessionId(), distinctId: resolveDistinctId() }
    } else if (consent === 'cookieless') {
      identity = { cookieless: true }
    } else if (consent === 'denied') {
      log.debug(`track("${kind}") dropped because tracking consent is denied.`)
    } else {
      unreachable(consent)
      log.error(`track("${kind}") dropped: unhandled tracking consent state ${safeStringify(consent)}.`)
    }
    if (!identity) {
      return
    }

    log.debug(`track("${kind}")`)
    const immediate = opts?.immediate ?? false
    const event = toEvent(state.config.projectId, kind, identity, props, opts)
    if (!event) {
      // toEvent logged the reason (error, or debug for a beforeSend drop)
      return
    }
    if (state.dryRun) {
      log.debug(`dryRun: would send "${kind}"`)
      return
    }
    state.transport.send(event, { immediate }).catch((err: Error) => log.error(`Failed to send event "${kind}":`, err))
  } catch (err) {
    log.error(`Unexpected error in track("${kind}"):`, err)
  }
}
