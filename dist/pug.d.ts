import { type AutoCaptureConfig, type AutoCaptureSelection } from './auto-capture.js';
import { type BatchOptions } from './batch.js';
import { type CrossSubdomainConfig } from './cookie.js';
import { type SessionConfig } from './session.js';
import { type SessionReplayConfig } from './session-replay.js';
import { type BeforeSendFn, type JsonValue, type TrackFn } from './track.js';
import { type RejectConsent, type TrackingConsent, type TrackingConsentConfig } from './tracking-consent.js';
export interface PugConfig {
    readonly endpoint: string;
    readonly projectId: string;
}
export interface InitOptions {
    readonly endpoint?: string | undefined;
    /**
     * A second address of Pug's, for when `endpoint` is a domain of your own. Whatever gets no answer from Pug at
     * `endpoint` goes there right away, so events keep arriving while your domain is down or set up wrong. The SDK uses
     * the address that answered last, and never a third one. None by default.
     */
    readonly fallbackEndpoint?: string | undefined;
    readonly apiKey: string;
    readonly batch?: BatchOptions | undefined;
    readonly dryRun?: boolean | undefined;
    /**
     * Send nothing at all from browsers driven by automation — WebDriver/CDP (Playwright, Puppeteer,
     * Selenium) and headless Chrome builds. **Off by default:** automation is tracked like any other
     * traffic, matching the rest of the platform, which tags bot traffic server-side rather than
     * dropping it.
     *
     * Turn it on to keep an e2e suite out of dashboards and off the project's metered event count.
     * Note that it also stops a test asserting the SDK sent an event from ever seeing one.
     *
     * On a match `init()` warns once and returns, leaving the API inert: every method does nothing and
     * logs to `console.debug`, the consent setters return `false`, and stored identity is left alone.
     * `isConsentPending()` still reports `true` — suppression is not an answer to a banner.
     */
    readonly excludeAutomatedBrowsers?: boolean | undefined;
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
    readonly debug?: boolean | undefined;
    readonly session?: SessionConfig | undefined;
    readonly autoCapture?: AutoCaptureConfig | undefined;
    /**
     * Records sessions for replay in the dashboard. **Off by default**, and `true` alone records nothing:
     * replay must also be on in the project's settings, which choose the share of sessions to record and
     * what else triggers a recording. Only sessions with `'granted'` consent are recorded.
     *
     * What visitors enter in form fields is masked, and everything inside `[data-pug-no-capture]` is left
     * out, or with the value `mask` recorded without its text. The rest of the page is recorded as it looks, so
     * mark what must not be. `beforeSend` does not see recordings; `redactUrlParams` applies to the URLs in them.
     *
     * Pass `{ maskUrl }` to also mask the addresses of pages: the page's own, and those that links, forms and
     * embedded pages lead to. It gets a full URL. If it throws or returns no string, recording stops.
     *
     * The recorder is a separate download, about 37 KB gzipped, made only for a session that is recorded, unless
     * your bundler does not split code.
     */
    readonly sessionReplay?: SessionReplayConfig | undefined;
    /**
     * The consent state to start from, or a `TrackingConsentConfig` (`initial`, `onReject`,
     * `persist`, `respectGpc`). **Defaults to `'cookieless'`**: events flow, but no identifier is
     * written to the device until the user actually answers — pass `'granted'` to opt into full
     * identity from the first event, or `'denied'` to capture nothing at all. A bare string is a
     * per-load seed; use the config form with `persist: true` to record the user's choice across
     * reloads.
     */
    readonly trackingConsent?: TrackingConsent | TrackingConsentConfig | undefined;
    /**
     * Shares identity (anonymous ID, external ID, session state, persisted consent) across subdomains
     * of the same site via a first-party cookie on the registrable domain (e.g. `.example.com`).
     *
     * **Off by default.** Cross-subdomain identity trades browser-enforced same-origin isolation for
     * the weaker same-site trust model, so it must be a conscious opt-in per integrator — see
     * `docs/cross-domain-tracking-threat-model.md` in the backend `pug` repo.
     *
     * - `false` (default) — origin-scoped `localStorage` only; no shared cookie.
     * - `true` — discover the widest settable domain (eTLD+1) with a write-probe. Degrades to a
     *   host-only cookie on localhost and IP hosts, and to `localStorage` when cookies are blocked.
     *   Cookies set from an HTTPS page carry `Secure`, so identity is shared only among HTTPS
     *   subdomains — an HTTP subdomain cannot read them. ⚠️ On a custom multi-tenant registrable
     *   domain that is not on the Public Suffix List (e.g. `tenant-a.myplatform.com` and
     *   `tenant-b.myplatform.com` run as separate customers), the probe returns the shared
     *   `myplatform.com`, letting sibling tenants read and overwrite each other's identity. Prefer
     *   an explicit `{ domain }` in that topology.
     * - `{ domain }` — pin an explicit cookie domain (falls back to a host-only cookie with a warning
     *   when the browser rejects it or it does not cover the current host).
     *
     * Cookie lifetime comes from the top-level `maxAgeDays`, which bounds every storage mode.
     */
    readonly crossSubdomainTracking?: CrossSubdomainConfig | undefined;
    /**
     * How long the SDK's stored identifiers are kept, in days. Default 365; pass 390 for CNIL's
     * 13 months.
     *
     * The deadline is absolute — stamped when a value is first written, never extended by later
     * writes — so a returning visitor's identifiers age out on schedule rather than being renewed on
     * every visit. It covers the anonymous ID, any `identify()`ed external ID, session state and the
     * persisted consent choice, in both `localStorage` and cross-subdomain cookie modes. When the
     * consent record lapses, `isConsentPending()` is true again and your banner is shown afresh.
     *
     * Lowering it applies to existing visitors too: a stored deadline is clamped to the current
     * window on the next write, so tightening retention reaches the population that matters.
     *
     * Not covered: the outbound event queue, which stays on raw `localStorage`. Identity does not
     * survive a withdrawal in it: every teardown that *reduces* consent clears it (leaving `'granted'`,
     * or landing on `'denied'`). It survives only a transition that does neither: a re-assert of an
     * unchanged cookieless state (identity-free events by construction), or a `'denied'` to
     * `'cookieless'` thaw, where the entry to `'denied'` already emptied it. `reset()` sends and drops
     * it. A queue that cannot reach the network is bounded by `batch.maxQueueSize`, not by this deadline.
     */
    readonly maxAgeDays?: number | undefined;
    /**
     * Query and fragment params whose values are replaced with `redacted` in `$url`, `$referrer`,
     * `$utm*` and a form's `action`. Defaults to a built-in list of credentials and direct identifiers
     * (`token`, `email`, `password`, …), most of which match at the end of a longer name too, such as
     * `resetToken` or `user[email]`. `code` and `auth` match only as the whole name, so `reset_code` is
     * sent. The README has the full list. Pass an array to replace it (matched case-insensitively by
     * exact name), or `false` to disable redaction and capture URLs verbatim. An empty array warns and
     * keeps the default list, because it would otherwise disable redaction exactly like `false`, but
     * silently. The name and password of a page opened as `https://name:password@…` are left out in any case.
     *
     * Applied before `beforeSend`, so a hook can still mask more.
     */
    readonly redactUrlParams?: readonly string[] | false | undefined;
    /**
     * Redacts, rewrites or drops each event before it is sent. Mutate `autoProperties` /
     * `customProperties` in place and return the event, `null` to drop it, or nothing at all.
     * `$url`, `$referrer`, `$utm*` and a form's `action` arrive with `redactUrlParams` already applied;
     * any further masking (path segments, whole URLs) is this hook's job.
     *
     * Runs synchronously on every event, so keep it cheap. Fails closed: a throw, a malformed return
     * or a non-function value drops the event (or every event) rather than sending it unredacted.
     * `$projectId`/`$platform`/`$lib`/`$sdkVersion` are re-asserted afterwards; `sessionId`/`distinctId` are
     * not exposed. Unavailable on the one-tag install — `data-options` is JSON, which holds no
     * functions.
     */
    readonly beforeSend?: BeforeSendFn | undefined;
}
export type { AutoCaptureConfig, AutoCaptureSelection, CrossSubdomainConfig, RejectConsent, SessionReplayConfig, TrackingConsent, TrackingConsentConfig, };
export declare const init: (projectId: string, options: InitOptions) => void;
export declare const setAutoCapture: (autoCapture: AutoCaptureConfig) => void;
/**
 * Sets the tracking consent state — the general form of optInTracking()/optOutTracking(),
 * covering the third state: 'cookieless' keeps events flowing with a server-derived,
 * daily-rotating anonymous identity and writes no identifiers to the device.
 *
 * Leaving 'granted' purges persisted identity (profile + session, including the cross-subdomain
 * cookie): no identifier may linger for a user who withdrew consent.
 * Granting later mints a fresh identity lazily on the next event; pre-consent events
 * stay permanently anonymous (no retroactive linking).
 *
 * Returns **false** when the change did not fully take effect: called before `init()`, an invalid
 * state (consent then fails closed to `'denied'`), a choice that could not be persisted, or an
 * identifier that could not be removed. After `init()` a valid state is always applied in memory, so
 * `false` means "applied, not fully durable" rather than "ignored" — only the pre-`init()` case and
 * an `excludeAutomatedBrowsers` bail are genuinely ignored, the first of which a banner racing
 * initialization is most likely to hit.
 */
export declare const setTrackingConsent: (consent: TrackingConsent) => boolean;
export declare const optInTracking: () => boolean;
/**
 * Applies the rejection state: `'denied'`, or `trackingConsent.onReject` when configured — pass
 * `onReject: 'cookieless'` and the banner's reject branch keeps identity-free traffic counts without
 * naming the state itself. Either way persisted identity is torn down (see setTrackingConsent);
 * consent stays persisted so the rejection survives reloads.
 */
export declare const optOutTracking: () => boolean;
/**
 * Whether events are being tracked right now — true for granted **and** cookieless; use
 * `getTrackingConsent()` to distinguish them. Reflects consent only, independent of `dryRun`.
 * `false` before `init()` is accurate rather than a placeholder: nothing is being tracked yet.
 */
export declare const isTrackingEnabled: () => boolean;
/**
 * The consent state the SDK is acting on, or `undefined` before `init()` — a persisted choice is only
 * read from storage during `init()`, so before then there is genuinely no answer. `undefined` rather
 * than `'denied'`, which a banner would read as a real opt-out and re-prompt someone who opted in.
 */
export declare const getTrackingConsent: () => TrackingConsent | undefined;
/**
 * Whether the user has yet to make a choice — the banner gate. `getTrackingConsent()` cannot answer
 * this: before any answer it reports the `initial` seed, so a seeded state and a chosen one read
 * identically. `true` before `init()`, since nothing has been read from storage yet.
 */
export declare const isConsentPending: () => boolean;
export declare const destroy: () => void;
/**
 * Clears the current user's identity for a logout or account switch: a fresh session and device ID,
 * queued events beaconed once and then dropped off the device (consent is unchanged here, so they
 * were agreed to at collection time), and the stored profile removed — the next person on a shared
 * device must not inherit any of it. Not a consent change; that is optOutTracking()/
 * setTrackingConsent().
 *
 * Returns **false** when an identifier or queue key could not be verifiably removed — with
 * `crossSubdomainTracking` that means an identity cookie survived on the registrable domain. A
 * dropped farewell beacon logs at its own site but does not fail the reset: this boolean answers
 * for the device, and beacons fail routinely under content blockers.
 */
export declare const reset: () => boolean;
/**
 * Never throws — invalid input, calls before init(), denied consent, dryRun, and RPC failures are
 * logged and the promise resolves without sending. Callers may await it without their own try/catch.
 * On first identify, includes anonymousId (for profile merge) and, if available, deviceId (for push device linking).
 */
export declare const identify: (externalId: string, traits?: Record<string, JsonValue>) => Promise<void>;
/** This function must never throw. Callers (e.g. monkey-patched history.pushState) rely on it being safe. */
export declare const track: TrackFn;
