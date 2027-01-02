# Pug Web SDK

Open-source product analytics SDK for the browser, from [Pug](https://pug.sh). It auto-captures page views, clicks, scrolls, form interactions, and frustration signals, and it starts cookieless: until the visitor makes a consent choice, it stores no identifier on the device. It works in any website or web app, with setup guides for [Next.js](https://pug.sh/integrations/nextjs), [React](https://pug.sh/integrations/react), and [Vue](https://pug.sh/integrations/vue).

## Installation

```bash
npm install @pug-sh/browser
```

### Script tag (CDN)

<details>
<summary>Loader snippet and one-tag install</summary>

No bundler? Load the SDK from the Pug CDN (`cdn.pugs.dev`) with the loader snippet: paste it into `<head>`. It fetches a single self-contained file (the whole SDK in one request, unless you turn on [session replay](#session-replay), whose recorder is a second file), and exposes the full npm API on `window.pug`. Calls made before the script loads are queued and replayed in order after it arrives; calls queued before the first `init` are dropped:

```html
<script>
  !(function (w, d) {
    if (w.pug) { if (!w.pug._q) console.warn('[Pug SDK] window.pug already defined by another script; not loaded.'); return; }
    var q = [];
    var pug = (w.pug = { _q: q, _v: 1 });
    var methods = ('init track identify reset destroy setAutoCapture setTrackingConsent optInTracking ' +
      'optOutTracking isTrackingEnabled getTrackingConsent isConsentPending rotate ready').split(' ');
    methods.forEach(function (m) {
      pug[m] = function () { if (q.length < 1000) q.push([m, [].slice.call(arguments)]); };
    });
    var s = d.createElement('script');
    s.async = true;
    s.src = 'https://cdn.pugs.dev/v0.1.18/pug.min.js';
    s.onerror = function () { console.warn('[Pug SDK] Failed to load ' + s.src); };
    d.head.appendChild(s);
  })(window, document);

  pug.init('your-project-id', { apiKey: 'your-api-key' });
</script>
```

Always call `pug.init()` first in the snippet; the SDK drops calls made before init. To keep the page free of inline JavaScript (e.g. under a strict CSP), use the one-tag install instead:

```html
<script
  async
  src="https://cdn.pugs.dev/v0.1.18/pug.min.js"
  data-project-id="your-project-id"
  data-api-key="your-api-key"
  data-options='{"trackingConsent":{"initial":"cookieless","persist":true},"maxAgeDays":390}'
></script>
```

`data-options` is JSON, so it carries any init option that is JSON-expressible, including the privacy ones: `trackingConsent`, `maxAgeDays`, `redactUrlParams`, `autoCapture`, `sessionReplay`, `session`, `batch`, `debug`. That matters here more than elsewhere, because `beforeSend` and session replay's `maskUrl` are functions and therefore **not** available on this install: [`redactUrlParams`](#sensitive-url-params-are-redacted) is the only URL masking a one-tag page gets, and it is on by default. If you need to mask paths or whole URLs, use the [loader snippet](#script-tag-cdn) with a queued `init` call, or the npm package.

The whole object is untrusted input that no compiler ever checks, so every field is validated at runtime and **fails closed**: an unknown `trackingConsent` key, an unparseable `data-options`, or a missing `data-project-id`/`data-api-key` aborts the auto-init or falls back to the most restrictive setting rather than the most permissive one.

#### `ready(cb)`: read state after the bundle loads

Calls made through the snippet's stub before the bundle arrives are queued, and they return `undefined` instead of their real value. That matters for anything that *reads* state or awaits a promise: a getter called too early answers `undefined`, not the truth. `pug.ready(cb)` runs `cb` once the SDK is loaded, at its queue position during replay, or synchronously if the bundle is already there:

```html
<script>
  // Wrong: queued before load, so isTrackingEnabled() returns undefined and the toggle renders "off".
  renderPrivacyToggle(pug.isTrackingEnabled())

  // Right: runs once the SDK has loaded and init has replayed, when the getter can actually answer.
  pug.ready(function () {
    renderPrivacyToggle(pug.isTrackingEnabled())
  })
</script>
```

`ready()` exists only on the CDN build; under `npm install` the module is fully loaded before your code runs, so there is nothing to wait for.

Note that `ready()` fixes *when* you read, not *which* getter you want. `isTrackingEnabled()` answers "are events flowing right now"; `getTrackingConsent()` answers "what state is the SDK acting on"; `isConsentPending()` answers "has the user actually chosen yet". That last one is the consent-banner gate. See the [API reference](#tracking-consent-api).

</details>

## Usage

### Analytics

```ts
import { init, identify, track, destroy } from '@pug-sh/browser'

init('your-project-id', {
  apiKey: 'your-api-key',
})

// Identify a signed-in user
await identify('user@example.com', {
  name: 'Ada Lovelace',
  plan: 'pro',
})

// Manual event
track('signup', { plan: 'pro' })

// Teardown (e.g. in SPA route cleanup)
destroy()
```

All standard events (page views, clicks, scrolls, forms, rage clicks, dead clicks) are captured automatically after `init()`.

A page view is sent at `init()` and whenever the path changes, or the route in `#/about`. A new query or anchor on the same page doesn't count. If your pages differ only by the query, send those views yourself with `track('page_view')`.

Each automatic view waits a second for the page's title, and up to five while the page is still loading. A `track('page_view')` of your own for the same page replaces it during that time.

To capture only some of them, pass an `autoCapture` object. It is an **allowlist**: name the trackers you want and every other one stays off. Pass `false` to disable automatic capture entirely.

```ts
init('your-project-id', {
  apiKey: 'your-api-key',
  autoCapture: {
    pageView: true,
    click: true,
  },
})
// Captures page views and clicks. scroll, form, rageClick and deadClick stay off.
```

Because it is an allowlist rather than a denylist, there is no way to spell "everything except X". Setting a key to `false` never turns *other* trackers on: `{ scroll: false }` enables nothing at all, and `{ pageView: true, scroll: false }` enables only page views: click, form, rage click and dead click are off too. So the values are typed `true` and TypeScript rejects an explicit `false`: list what you want enabled, or pass `false` as the whole value to turn everything off deliberately.

For a value known only at runtime, write `|| undefined` so the key is omitted rather than set to `false`:

```ts
autoCapture: { pageView: true, scroll: enableScroll || undefined }
```

Plain JS and the one-tag install aren't type-checked, so the SDK also warns at runtime whenever a selection ends up enabling nothing (whether from an explicit `false`, a non-`true` value like `"true"` or `1` from a template or config store, or a misspelled key), and names what it actually enabled.

Tracking consent starts at `'cookieless'` by default: events flow, but the SDK writes **nothing** to the device until the user actually chooses, apart from capability probes it deletes on the spot. So an install that never mentions consent still does not store an identifier before it has a basis to (see [Cookieless mode](#cookieless-mode)). Pass `'granted'` to opt into full identity from the first event, or `'denied'` to capture nothing at all. While denied, automatic listeners are not attached, and manual `track()` and `identify()` are dropped (events are not queued for later replay). Set `persist: true` to remember the user's choice across reloads: it is persisted like identity (through the cross-subdomain cookie when active, so an opt-out on one subdomain applies on siblings, plus `localStorage`); otherwise consent is in-memory and you pass the initial value yourself on each `init()`.

`persist: true` is recommended for consent-first flows. Once a visitor has actually made a choice, that recorded choice is what `init()` resolves, so if it is no longer `'granted'`, `init()` clears identity left over from an earlier consented visit. It leaves stored **identity** alone when the state came from your `initial` seed rather than from a stored choice, in either direction: adding a `'denied'` default to an existing site does not delete your existing visitors' identities, and a placeholder `'denied'` corrected by a later `optInTracking()` does not mint a new identity on every page load. (Queued events from a prior visit are still dropped unsent on any non-granted init, seed or not; see the [breaking-changes note](#v010-breaking-changes).)

```ts
import { init, optInTracking, optOutTracking, setAutoCapture } from '@pug-sh/browser'

init('your-project-id', {
  apiKey: 'your-api-key',
  trackingConsent: { initial: 'cookieless', persist: true },
  autoCapture: { pageView: true, click: true },
})

// After consent is granted, stored autoCapture selection is applied:
optInTracking()

// To change automatic listeners while opted in:
setAutoCapture({ pageView: true, click: true })

// If consent is revoked, listeners are torn down automatically:
optOutTracking()
```

### Init options

| Option | Type | Default | Description |
|---|---|---|---|
| `apiKey` | `string` | | **Required.** API key. |
| `endpoint` | `string` | `https://api.pugs.dev` | Backend base URL. |
| `fallbackEndpoint` | `string` | | Where to send while `endpoint` gives no answer from Pug. For sites whose `endpoint` is an address of their own. See [A second address](#a-second-address). |
| `batch` | `BatchOptions` | | Batching overrides (`maxSize`, `maxWaitMs`, `maxQueueSize`). |
| `debug` | `boolean` | `false` | Logs internal activity (each event tracked, plus the consent-denied and `dryRun` drops) to `console.debug`. Turn it on when events aren't arriving. Warnings and errors are always logged regardless, so this can only widen what you see. See [Debugging](#debugging). |
| `dryRun` | `boolean` | `false` | Builds events as normal but never sends them, and records no sessions. Does not change consent, or what `isTrackingEnabled()` reports. |
| `excludeAutomatedBrowsers` | `boolean` | `false` | Send nothing from browsers driven by automation (Playwright, Puppeteer, Selenium, headless Chrome). See [Automated browsers](#automated-browsers). |
| `autoCapture` | `boolean \| AutoCaptureSelection` | `true` | Controls SDK-owned automatic listeners. `false` disables all automatic capture; an object is an **allowlist** enabling only the keys set to `true`, with every omitted key off. |
| `session` | `SessionConfig` | | When a session ends: `idleTimeoutMinutes` after its last event that isn't [passive](#passive-events) (default 30), or `maxSessionMinutes` after it began (default 1440, a day). Closing the tab or the browser does not end it. |
| `sessionReplay` | `boolean \| { maskUrl: (url: string) => string }` | `false` | Records sessions, so you can play them back in the dashboard. The object form also masks the page addresses in them. Also needs session replay to be on in the project's settings, and the visitor's `'granted'` consent. See [Session replay](#session-replay). |
| `trackingConsent` | `'granted' \| 'cookieless' \| 'denied' \| TrackingConsentConfig` | `'cookieless'` | Initial consent. **Defaults to `'cookieless'`** (events flow, no identifier is written to the device), so the out-of-the-box install stores nothing before the user answers. While denied, automatic listeners stay off and `track()` / `identify()` are ignored; `'cookieless'` keeps events flowing without identity. Object form: `initial` seeds the state used until the user answers, `onReject` sets what `optOutTracking()` applies (`'denied'` by default, or `'cookieless'`), `persist: true` remembers the choice across reloads, `respectGpc: true` honors the browser's [Global Privacy Control](#global-privacy-control) signal. |
| `crossSubdomainTracking` | `boolean \| { domain: string }` | `false` | **Off by default**: sharing identity across subdomains weakens browser isolation from same-origin to same-site, so it is an explicit opt-in. `false` keeps persistence origin-scoped in `localStorage`; `true` shares identity (anonymous ID, external ID, session, consent) across subdomains via a first-party cookie on the auto-discovered registrable domain, and `{ domain }` pins that cookie domain explicitly. See [Cross-subdomain tracking](#cross-subdomain-tracking) for fallback behavior and the multi-tenant caveat. |
| `maxAgeDays` | `number` | `365` | How long the SDK's stored identifiers are kept. The deadline is **absolute**: stamped at first write, never extended by later visits. See [Retention](#retention). |
| `redactUrlParams` | `readonly string[] \| false` | built-in list | Query and fragment params whose values are replaced with `redacted` in `$url`, `$referrer`, `$utm*` and a form's `action`. See [Privacy controls](#privacy-controls). |
| `beforeSend` | `(event) => event \| null \| void` | | Redact, rewrite or drop any event before it's sent: mask URLs, strip PII from properties. See [Privacy controls](#privacy-controls). |

#### A second address

If you send events through an address of your own, for example a proxy on your domain, name Pug's address as the second one:

```ts
init('your-project-id', {
  apiKey: 'your-api-key',
  endpoint: 'https://data.example.com',
  fallbackEndpoint: 'https://api.pugs.dev',
})
```

Whatever gets no answer from Pug at the first address goes to the second one right away: events, `identify()` and recordings. An error page of your own server counts as no answer too. The SDK then stays with the address that answered last until that one fails. A batch that reaches Pug at both counts once.

- With a second address, the first event of a page goes out at once instead of after `batch.maxWaitMs`, so that the SDK soon knows which address answers. A page that closes before that has one try, at the first address. So while your address is down, visits of up to a few seconds can be lost. If the script came from `cdn.pugs.dev`, that one try goes to the second address instead.
- If your site has a Content Security Policy, allow both addresses in `connect-src`.
- Requests to the second address have `fallback=1` in their URL.
- On the one-tag install, set `data-endpoint` and `data-fallback-endpoint`.

There is no default. If you host Pug yourself, name your own server.

#### Automated browsers

By default, a browser driven by automation (Playwright, Puppeteer or Selenium over WebDriver or CDP, or a headless Chrome build) is tracked like any other traffic. That matches the rest of the platform, which tags bot traffic server-side rather than dropping it, and it means a test asserting the SDK fired still sees the event.

Pass `excludeAutomatedBrowsers: true` to keep it out entirely; `init()` then warns once and returns without attaching a listener, writing to storage or sending anything:

```js
// An e2e suite that runs on every deploy otherwise lands in dashboards as visitors,
// and each event counts against the project's metered usage.
pug.init('project-id', { apiKey: 'pub_...', excludeAutomatedBrowsers: true })
```

After that bail the SDK is inert: every other method does nothing and logs to `console.debug`, and `reset()`, `setTrackingConsent()`, `optInTracking()` and `optOutTracking()` return `false`. The two queries keep answering honestly rather than reporting suppression: `isConsentPending()` still returns `true` and `getTrackingConsent()` `undefined`, because nobody has answered a banner here either, so a consent banner behaves under e2e exactly as it does in production. Stored identity from an earlier visit is left untouched: the flag means "touch nothing on this browser", so a `trackingConsent: 'denied'` seed does not run its usual purge.

Detection is `navigator.webdriver`, plus the `HeadlessChrome` token in the user agent or `navigator.userAgentData.brands`. Each is read independently, so one unreadable signal does not decide for the others. A driver that hides all three is not caught here; that is what the server-side bot signals are for. If a check throws (a privacy extension shadowing `navigator`), the visitor is treated as real and tracking proceeds.

#### Cross-subdomain tracking

With `crossSubdomainTracking: true`, identity is written to a first-party cookie on the registrable domain (e.g. `.example.com`), auto-discovered with a write-probe. It degrades to a host-only cookie on localhost and IP hosts, and to `localStorage` when cookies are blocked; cookies set from HTTPS carry `Secure`, so identity is shared only among HTTPS subdomains.

**Warning:** on a custom multi-tenant domain not on the [Public Suffix List](https://publicsuffix.org/) (e.g. `a.myplatform.com` and `b.myplatform.com` as separate tenants), the write-probe returns the shared `myplatform.com`, letting sibling tenants read each other's identity; pin an explicit `{ domain }` there.

#### Retention

`maxAgeDays` (default 365) bounds the identifiers the SDK stores on the device: the anonymous ID, an `identify()`ed external ID, session state, and the persisted consent choice. It applies in both storage modes: plain `localStorage` has no expiry of its own, so without this the default install kept identity indefinitely.

Lowering it applies to existing visitors, not just new devices: a stored deadline is clamped to the current window on the next write, so tightening retention reaches the population that already has identifiers.

One thing it does not bound: the outbound event queue, which stays on raw `localStorage`. It is not a way for identity to survive a withdrawal: every teardown that *reduces* consent clears it (leaving `'granted'`, or landing on `'denied'`); it survives only a transition that reduces nothing: a consent callback re-asserting an unchanged `'cookieless'` (identity-free events by construction), or a `'denied'` to `'cookieless'` change, where the entry to `'denied'` already emptied it. `reset()` sends and drops it. A queue that cannot reach your endpoint is bounded by `batch.maxQueueSize`, not by this deadline. (Another key, `pug_device_id`, would sit outside it too, but it belongs to the push module, which is not currently shipped; nothing writes it today.)

```ts
init('your-project-id', {
  apiKey: 'your-api-key',
  maxAgeDays: 390, // CNIL's 13 months
})
```

The deadline is **absolute**: it is stamped when a value is first written and carried through every later write, so a returning visitor refreshes the value but not the retention window. (CNIL's 13-month rule is explicit that a tracker's lifetime must not be extended automatically on new visits.) A value past its deadline is deleted, not merely ignored, on the first read after it lapses, including the cross-subdomain cookie, whose `max-age` is set to the value's *remaining* lifetime so the two expire together.

When the consent record lapses, `isConsentPending()` is `true` again and your banner is shown afresh, which is what makes a stored choice a preference with a shelf life rather than a permanent one.

Two caveats. Chromium caps any cookie at 400 days regardless, and Safari's ITP caps script-written cookies far lower; a longer `maxAgeDays` cannot outlive those. And the device-local record is a preference cache, not proof of consent: if you need to *demonstrate* consent under Art. 7(1), that record belongs in your CMP or on your server, with a timestamp and the policy version.

### Tracking consent API

| Function | Description |
|---|---|
| `setTrackingConsent(state)` | Sets the consent state: `'granted'`, `'cookieless'`, or `'denied'`. Leaving `'granted'` deletes the stored identity (profile + session + any queued events, including the cross-subdomain cookie). Queued events are **dropped unsent**: transmitting them after the user chose Reject would be a fresh act of processing on the data they just refused. (`reset()`, a logout where consent is unchanged, still sends them first.) Granting later starts a fresh identity on the next event; pre-consent events are never linked to it. **Returns `false`** if the change did not fully take effect: an unrecognized state (consent then fails closed to `'denied'`), a choice that could not be persisted, or an identifier that could not be removed. See [Handling a failed consent change](#handling-a-failed-consent-change). |
| `optInTracking()` | Shorthand for `setTrackingConsent('granted')`: applies the stored `autoCapture` selection and allows `track()` / `identify()` to send with a persistent identity. Returns the same boolean. |
| `optOutTracking()` | Applies the rejection state: `'denied'` by default, or whatever `trackingConsent.onReject` is set to. With the default it tears down automatic listeners and drops future `track()` / `identify()` calls entirely. Returns the same boolean. |
| `isTrackingEnabled()` | Whether events are flowing right now: `true` for both `'granted'` and `'cookieless'` (use `getTrackingConsent()` to distinguish). Independent of `dryRun`, which suppresses delivery without changing consent. Warns and returns `false` before `init()`, which is accurate: nothing is being tracked yet. |
| `getTrackingConsent()` | The state the SDK is acting on: `'granted'`, `'cookieless'`, `'denied'`, or `undefined` before `init()`. It reports `undefined` rather than `'denied'` because a persisted choice is only read from storage during `init()`. Before the user answers this is the `initial` seed, so use `isConsentPending()`, not this, to decide whether to show a banner. |
| `isConsentPending()` | Whether the user has yet to choose. `true` before `init()` and until a stored choice is restored or `setTrackingConsent()` / `optInTracking()` / `optOutTracking()` runs. This is the banner gate: a seeded `'granted'` and a chosen `'granted'` are the same value to `getTrackingConsent()`, so keying a banner on that re-prompts users who already opted in. |
| `setAutoCapture(selection)` | Stores the desired automatic listener selection. Applies immediately while tracking is active (granted or cookieless); deferred until consent allows tracking when denied. |

#### Cookieless mode

`'cookieless'` is the middle consent state, **and the default**: events keep flowing, but the SDK
writes **no identifiers** to the device (no session, no profile, no cross-subdomain cookie, not
even the queued event payloads), and sends no identity. The server derives a daily-rotating
anonymous id instead, so consent-rejecting visitors still appear in traffic metrics while
staying anonymous and excluded from user counts by default.

It is the default because the alternative is worse: an install that has not configured consent yet
would otherwise write a 365-day identifier on the first page view, before the banner it is about to
show has been answered. Starting here means the only thing an unconfigured install can get wrong is
collecting too little.

The one thing still written is the consent choice itself, and only when you opt into
`persist: true`: a record of the user's refusal, so it survives a reload and applies across
sibling subdomains. That record is a strictly-necessary preference rather than analytics
identity. With `persist: false` (the default) no value is stored; `init()` still writes and
immediately deletes a capability probe to check whether storage is usable at all.

Events themselves are unchanged. A cookieless event carries the same automatic properties as any
other: page URL and referrer, screen dimensions, locale, and user-agent client hints (plus the page
title, on `page_view` only). Only the identity fields are dropped.

**What this settles, and what it doesn't.** Nothing identifying is stored on the device, and the id
the server derives cannot be reversed into one. It is an HMAC-SHA256 over the project, the
request's IP and its user agent, keyed by a salt that rotates daily and is deleted within 48 hours.
IP and user agent are hash inputs only (never stored, never returned), so once that salt is gone
the ids cannot be linked back to either, by us or by anyone.

It does not follow that the mode needs no consent banner. Reading device characteristics (screen
dimensions, locale, client hints) is itself within scope of ePrivacy Art. 5(3) under EDPB
Guidelines 2/2023, which extends "access to information stored in terminal equipment" beyond
cookies to fingerprinting surfaces, and the derivation above runs on IP and user agent regardless
of what the SDK stores.

Whether that is exempt in your jurisdiction is yours to decide as the controller. This mode
minimizes what is collected and stored; it does not by itself establish a lawful basis, and the SDK
does not assume one on your behalf.

Set `initial` and `onReject` and cookieless covers both ends of the flow (before the user answers
and after they decline), so the banner itself never has to know the state exists:

```js
pug.init('<project-id>', {
  apiKey: '<public-api-key>',
  trackingConsent: { initial: 'cookieless', onReject: 'cookieless', persist: true },
})

if (pug.isConsentPending()) showBanner()

onAccept(() => pug.optInTracking())   // now 'granted'
onReject(() => pug.optOutTracking())  // now 'cookieless', per onReject
```

`onReject` only redirects `optOutTracking()`; `setTrackingConsent('denied')` always means literally
denied. For a CMP that separates "reject analytics cookies" from "reject everything", drive the
three states directly instead:

```js
onAcceptAll(() => pug.setTrackingConsent('granted'))
onRejectAnalyticsCookies(() => pug.setTrackingConsent('cookieless'))
onRejectAll(() => pug.setTrackingConsent('denied'))
```

Granting consent later starts a **fresh** identity: pre-consent events are never linked
to it. Revoking from `'granted'` deletes the stored identity (including the
cross-subdomain cookie). `identify()` and [session replay](#session-replay) are disabled in
cookieless mode.

#### Global Privacy Control

[GPC](https://globalprivacycontrol.org/) is a browser-level "do not sell or share my data" signal, set by Brave (on by default), Firefox, DuckDuckGo and several privacy extensions. It is legally binding under CCPA/CPRA and a growing list of US state laws; under GDPR it is at most an Art. 21 objection.

Off by default. Opt in and a visitor sending the signal starts at your rejection state, with no banner needed:

```js
pug.init('<project-id>', {
  apiKey: '<public-api-key>',
  trackingConsent: { respectGpc: true, onReject: 'cookieless', persist: true },
})
```

Precedence, lowest first: the seed, then GPC, then a choice made on your site. GPC overrides `initial`, since it is the user's own standing preference rather than your placeholder, but a stored choice or a later `optInTracking()` overrides GPC: a visitor who explicitly accepts on your site has made the more specific decision, and without that rule your banner would loop forever.

Pair `respectGpc` with `persist: true`, as above. Without it there is nowhere to record that acceptance: GPC re-resolves on every load, `isConsentPending()` stays `false` so your banner never shows, and an `optInTracking()` dies with the page, leaving a GPC visitor no way to accept. The SDK warns when it resolves consent from GPC with persistence off.

A GPC visitor is not `isConsentPending()`, so a banner keyed on it stays hidden, and identity left over from an earlier consented visit is cleared at `init()`. The signal is read once per `init()`.

#### Handling a failed consent change

`setTrackingConsent()`, `optInTracking()` and `optOutTracking()` return a boolean. It is `true`
when the change fully took effect, and `false` in four cases worth handling in a consent banner:

- **It was called before `init()`.** Nothing is applied; this is the one case where `false` really
  does mean "ignored", and a banner racing initialization is the likeliest way to hit it. On the
  script-tag install use `ready()` (below); with `npm`, call it after `init()`.
- **The state was not recognized.** CMPs speak their own vocabulary (`'reject'`, `'opt-out'`, a
  boolean, or `null` before the user answers). Rather than keep the previous state (which for a
  user clicking *Reject* would silently mean staying fully tracked), consent **fails closed to
  `'denied'`**, matching how `init()` already treats the same untrusted input. Map your CMP's values
  explicitly rather than relying on this.
- **The choice could not be persisted** (`persist: true` with storage full or cookies blocked). The
  state applies in memory, but the next page load falls back to the `initial` seed, so an opt-out
  can quietly become a re-consent.
- **A stored identifier could not be removed.** With `crossSubdomainTracking` this means the identity
  cookie survived on the registrable domain and will resurface. This also covers the persisted event
  queue, whose payloads carry the identity attached at collection time.

```js
// Script-tag install: wrap in ready() so the call runs against the real SDK. Before the bundle
// loads, every stub method returns `undefined`, and `!undefined` is truthy, so the bare form
// below would report a failure that never happened, with a state of `undefined`.
pug.ready(function () {
  if (!pug.setTrackingConsent(choice)) {
    // Surface it: don't assume the device is clean or that the choice will survive a reload.
    reportConsentFailure(pug.getTrackingConsent())
  }
})
```

With an `npm` install there is no queue and no stub, so the direct form is fine:

```ts
import { getTrackingConsent, setTrackingConsent } from '@pug-sh/browser'

if (!setTrackingConsent(choice)) {
  reportConsentFailure(getTrackingConsent())
}
```

Once `init()` has run, a valid state is always applied in memory, so `false` then means "applied,
but not fully durable", not "ignored". Before `init()` it does mean ignored, which is why the
script-tag form above wraps the call in `ready()`.

### Privacy controls

Four device-side controls keep PII out of captured events. All run in the browser before anything is sent, so raw values never leave the device.

#### Sensitive URL params are redacted

`$url`, `$referrer` and a form's `action` have known-sensitive query and fragment params replaced with `redacted` before anything else sees them, including `beforeSend`. The `$utm*` properties are read from the redacted URL. The default list covers credentials and direct identifiers that ride reset links, magic links and OAuth callbacks. Names are compared without their case, punctuation and digits:

| Matches | Names | So it covers |
| --- | --- | --- |
| Anywhere in a name | `password`, `passwd`, `secret` | `user[password]`, `password_confirmation`, `payment_intent_client_secret`, but not `passwordless` or `secretary` |
| At the end of a name | `api_key`, `email`, `email_address`, `jwt`, `otp`, `otp_code`, `phone`, `phone_number`, `pwd`, `sig`, `signature`, `ssn`, `token`, `token_hash`, `token_hint` | `access_token`, `resetToken`, `user[email]`, but not `token_type`, `microphone` or `issn` |
| Only a whole name | `auth`, `authorization`, `code`, `oobCode` | `code`, but not `promo_code` |

```text
before: https://app.example.com/reset?token=s3cr3t&plan=pro
after:  https://app.example.com/reset?token=redacted&plan=pro
```

The fragment is covered too: an OAuth implicit-flow `#access_token=...` never reaches a server *except* through analytics. So is a URL carried in the path or in another param, as in `/login?next=%2Finvite%3Ftoken%3Ds3cr3t`, and a param that follows a `;`, a second `?` or an escaped `&amp;`. A redacted value ends at the next `&`, because a token can hold any other delimiter. Every other byte is sent as it was, and a URL too malformed to parse (a template bug in a form's `action`) is redacted the same way.

Pass `redactUrlParams` an array to replace the list (matched case-insensitively by exact name), or `false` to capture URLs verbatim:

```ts
init('your-project-id', { apiKey: 'your-api-key', redactUrlParams: ['token', 'orderId'] })
```

The name and password of a page opened as `https://name:password@app.example.com` are left out in any case.

This is a floor, not a full masking solution: it cannot know that `/orders/8817` is an order ID, and it does not look for the path's own params (`/reset;token=...`) or inside a JSON or base64 value. Use `beforeSend` for those.

#### Element text is the element's own text

The click and dead-click trackers capture the clicked element's **own** text (its direct child text nodes), never the text of everything nested inside it. A click on a card reports the card's own label, not the name, email or order total in the elements it wraps:

```html
<!-- Click the row: text is "Open", not "Open jane@example.com 4111 1111 1111 1111". -->
<div class="row">
  Open
  <span>jane@example.com</span>
  <span>4111 1111 1111 1111</span>
</div>
```

Nested text is captured only when that element is itself what the user clicked. `<textarea>` and `contenteditable` regions never report text at all, since their content is whatever the user typed, including clicks that land on an element *inside* an editable region, which is what a rich-text editor's markup produces. An explicit `contenteditable="false"` island inside one is not user input, so its own text is still captured.

#### A clicked link's address is cut short

A click on a link, or on anything inside one, also sends where the link goes, as `href`. A web address loses its query and fragment, which can carry a token or somebody's details, and any other link sends only its scheme. The number or address a link calls or writes to is replaced with `redacted`:

| Link | `href` |
| --- | --- |
| `/pricing?ref=nav#plans` | `https://shop.example.com/pricing` |
| `tel:+15550100` | `tel:redacted` |
| `mailto:jane@example.com?subject=Hi` | `mailto:redacted` |
| `mailto:?subject=Look` (shares the page, names nobody) | `mailto:` |
| `https://wa.me/15550100?text=Hi` | `https://wa.me/redacted` |
| `https://api.whatsapp.com/send?phone=15550100&text=Hi` | `https://api.whatsapp.com/send?phone=redacted` |
| `https://t.me/+15550100` | `https://t.me/redacted` |

An invite or chat code in a WhatsApp or Telegram link is redacted the same way, while a public name such as `https://t.me/pug_news` is kept. A link to a place on the same page (`#plans`) or to a script sends no `href`, and neither does one inside a `contenteditable` region, except in a `contenteditable="false"` island. A click on a web component's own markup counts as a click on the component, so a link in there sends no `href`. A link around the component, or one placed between its tags, does. The path is kept, so use `beforeSend` if yours hold names or numbers.

#### `data-pug-no-capture`: don't capture element text

Add the `data-pug-no-capture` attribute to any element whose text should not be tracked, for cases the own-text rule doesn't already cover: the sensitive value sits directly in the clickable element. The trackers blank the captured `text` and leave out a link's `href` for that element and everything inside it, while still recording the structural fields (`tag`, `id`, `class`, coordinates) so the interaction is still counted. It also works inside a web component, around a `<slot>` too, unless the component's shadow root is closed.

```html
<!-- The click still counts, but "jane@example.com" is never captured. -->
<button data-pug-no-capture>Account: jane@example.com</button>

<!-- On a container, it covers every element inside. -->
<div data-pug-no-capture>
  <span>Card ending 4242</span>
  <button>Pay $49.00</button>
</div>
```

Only the text and a link's `href` are left out; `id` and `class` are still sent, so keep PII out of those as well.

In a [session recording](#session-replay) the element is left out altogether, and an empty box of its size and `class` stands in for it. Write `data-pug-no-capture="mask"` to have it recorded with its text masked instead. For clicks the two are the same.

#### `beforeSend`: redact, rewrite or drop any event

`beforeSend` receives every property the SDK is about to send, as plain JavaScript values, and returns what should actually go out:

```ts
init('your-project-id', {
  apiKey: 'your-api-key',
  beforeSend: (event) => {
    if (event.kind === 'internal_health_check') return null // drop it

    delete event.customProperties.ssn
    delete event.autoProperties.$utmContent
    event.autoProperties.$locale = 'REDACTED'
    return event
  },
})
```

`event` is `{ kind, autoProperties, customProperties }`. `kind` is read-only, and so are the two bags themselves; mutate their contents in place (assign, or `delete` to remove a property) rather than replacing a bag wholesale.

- Return the event to send it, `null` to drop it, or nothing at all if you only mutated in place.
- `autoProperties` values are always strings. `customProperties` values are whatever you passed to `track()`, so narrow with `typeof` before using one as a string.
- `$projectId`, `$platform`, `$lib` and `$sdkVersion` are re-asserted after your hook: the backend keys on `$projectId` and cannot re-derive the other three, so removing them has no effect.
- `sessionId` and `distinctId` are not exposed. They're top-level fields on the event, already gated by [tracking consent](#tracking-consent-api); use `cookieless` mode or `optOutTracking()` to suppress them.
- Runs synchronously on every event; keep it cheap and side-effect-free.
- **Fails closed:** if it throws or returns something malformed, the whole event is dropped rather than sent unredacted, and the SDK warns once per failure kind. When it throws, only the error's type is logged, never its message, so a hook that interpolates the value it was redacting can't re-surface it in the console.
- Not available on the one-tag install: `data-options` is JSON, which can't carry a function. Passing a non-function `beforeSend` there drops **every** event. Use the [loader snippet](#script-tag-cdn) with a queued `init` call, or the npm package. One-tag pages still get the default param redaction above, which *is* JSON-configurable via `redactUrlParams`.

Masking URLs is the common case: `redactUrlParams` has already stripped known-sensitive params, so what is left is structural (IDs in paths, whole URLs). `$url` and `$referrer` are auto-properties, and a form's `action` on `form_submit` and a link's `href` on `click` are custom properties:

```ts
const maskUrl = (url: string) => {
  if (!url) return url // '' is a referrer-less page view; resolving it would fabricate a self-referral
  const u = new URL(url, window.location.origin)
  u.pathname = u.pathname.replace(/\/orders\/\d+/, '/orders/:orderId') // mask IDs
  u.searchParams.delete('email') // strip PII params
  return u.toString()
}

init('your-project-id', {
  apiKey: 'your-api-key',
  beforeSend: (event) => {
    event.autoProperties.$url = maskUrl(event.autoProperties.$url)
    event.autoProperties.$referrer = maskUrl(event.autoProperties.$referrer)
    const { action, href } = event.customProperties
    if (event.kind === 'form_submit' && typeof action === 'string') {
      event.customProperties.action = maskUrl(action)
    }
    if (event.kind === 'click' && typeof href === 'string') {
      event.customProperties.href = maskUrl(href)
    }
    return event
  },
})
```

A runnable demo of these controls lives in [`examples/privacy/`](./examples/privacy/).

### Session replay

Session replay isn't available yet: the dashboard has no setting to turn it on.

Session replay records what visitors see and do, so you can play it back in the dashboard. It is off until you turn it on:

```ts
init('your-project-id', { apiKey: 'your-api-key', sessionReplay: true })
```

That alone records nothing. A session is recorded only when:

- session replay is on in the project's settings, which choose the share of sessions to record, and the events, rage clicks and dead clicks that start a recording in the others. A change to them takes effect at a visitor's next page load or session;
- the visitor's [consent](#tracking-consent-api) is `'granted'`. Under the default, `'cookieless'`, nothing is recorded. When consent is withdrawn, recording stops, and what has not been uploaded yet is discarded. Your site's other open tabs go on recording until they are told too.

Rage and dead clicks can start a recording only while `autoCapture` captures them. A recording starts with an event that is sent, so with `autoCapture: false` it waits for your first `track()`, and `dryRun` turns it off. A [passive event](#passive-events) can start one only while a session is running. For most other reasons, [`debug: true`](#debugging) logs why nothing is recorded.

#### What a recording holds

A recording shows the page as the visitor saw it, with any names, emails or amounts on it, so check what your pages show before you turn it on. Hiding happens in the browser, before anything is sent:

| On the page | In the recording |
| --- | --- |
| Form fields and `contenteditable` regions | Masked: `*` for each character. Pictures and other media in an editor are left out. Which checkboxes and radio buttons are ticked does show. |
| Hidden inputs and file inputs | Left out. |
| [`data-pug-no-capture`](#data-pug-no-capture-dont-capture-element-text) elements | Left out, with everything inside them and where on them the visitor points or clicks. Their size and `class` stay. Once you take the attribute off, what is inside is recorded, so clear anything sensitive first. |
| `data-pug-no-capture="mask"` elements | Recorded with all text masked, and without the addresses of links, forms and embedded pages. Pictures, the shapes of a chart, and where the visitor points or clicks do show. To leave one of those out, such as somebody's photo or a PIN pad, put a plain `data-pug-no-capture` on it, which works in here too. Any other value, a typo included, leaves the element out. |
| JSON objects and lists in attributes, where frameworks keep a page's state | Left out. |
| Any other text, including URLs shown as text, and attributes such as `alt`, `title` or `data-*` | Recorded, unless the project's settings mask all text. Even then, these stay: common states such as `data-state="open"`, because the page's styles depend on them; attributes of your own with no hyphen in their name, such as `<div user="Jane">`; and text in your CSS, in `content` or an inline SVG. |
| Links | Their address is [cut short](#a-clicked-links-address-is-cut-short), as it is for a click, and then goes through [`maskUrl`](#maskurl-mask-the-addresses-in-a-recording). |
| Other URLs, in attributes and CSS | [Sensitive params](#sensitive-url-params-are-redacted) are redacted. |

If your page repeats what a visitor types, as a live preview does, the repetition counts as the page's own text, so mark it with `data-pug-no-capture`. The page's `<title>` is text as well, and can be marked too.

`beforeSend` does not see recordings, so whatever you remove there has to be hidden in one of these ways too, and what it masks in URLs with `maskUrl`.

Images, videos and fonts load from their own URLs when you play a recording, so one does not show if it needs a login, has been removed since, or has a redacted param in its URL, as signed URLs often do. An image embedded in the page as a `data:` URL shows if it is no larger than 24 KB. What is inside a `<canvas>` or an iframe from another site is not recorded.

#### `maskUrl`: mask the addresses in a recording

A recording says which page it is of, and where the links on it lead. If those addresses hold IDs or names, pass a function that masks them. It can be the one that your [`beforeSend`](#beforesend-redact-rewrite-or-drop-any-event) uses:

```ts
init('your-project-id', {
  apiKey: 'your-api-key',
  sessionReplay: { maskUrl },
})
```

It is called for every address of a page: the page's own, and those that links, forms, embedded pages and tags such as `<link rel="canonical">` lead to. It gets a full URL, in which [sensitive params](#sensitive-url-params-are-redacted) are already redacted, and what it returns is recorded. An `<object>` or `<embed>` counts as an embedded page, unless its `type` says that it is an image, audio or video. A page can hold thousands of links, so keep it cheap.

- The URLs of images, styles and fonts do not go through it, because these could not be shown without, and neither does a URL that the page shows as text. An image whose URL is relative to the page's is recorded with its full one, so `photo.png` on `/people/jane/` still tells that path.
- **Fails closed:** if it throws or returns anything but a string, recording stops until the next page load or `init()`, and nothing more of that recording is sent. As with `beforeSend`, only the error's type is logged. If `maskUrl` is not a function, nothing is recorded at all.
- Not available on the one-tag install, whose `data-options` is JSON.

#### What it costs the page

The recorder, built on [rrweb](https://github.com/rrweb-io/rrweb), is a separate download of about 38 KB gzipped, made only for a session that is recorded. The npm package loads it with a dynamic `import()`, which Vite, webpack, Rollup and Next.js put into a file of its own. A bundler that does not split code, such as esbuild without its `splitting` option, puts it into your main file instead, where every visitor downloads it. A bundler option that puts all packages into one file does the same, for example a `manualChunks` in Vite that returns `'vendor'` for everything in `node_modules`. Leave `@pug-sh/browser/dist/replay/` out of it. The CDN build fetches `pug-replay.min.js` from beside `pug.min.js`, so allow both files in your Content Security Policy. If you host the SDK yourself, serve both, unchanged and from the same release. A page that loads `pug.min.js` with a `nonce` gets the recorder with that nonce. If it loads `pug.min.js` with an `integrity` hash or from a relative URL, the recorder is held to its own hash.

A recording begins with a snapshot of the whole page, which blocks it for a moment: on a desktop computer, about 30 ms for a page of 1,000 elements and half a second for one of 40,000. Phones take longer. After five minutes without input from the visitor the recording pauses, and it goes on when they are back. Browsers do not give back every CSS value that is set with a variable, so the recorder may request a style sheet of yours a second time, normally from the browser's cache. If your Content Security Policy limits `connect-src`, allow your style sheets there too. Otherwise the browser logs an error and reports a violation, and recordings lack such values.

### API

#### `identify(externalId, traits?)`

Creates or updates a profile for a known user. Call it after `init()` when a visitor signs in or when you learn their stable user ID.

```ts
import { identify } from '@pug-sh/browser'

await identify('user_123', {
  email: 'user@example.com',
  name: 'Ada Lovelace',
  plan: 'pro',
})
```

- `externalId` must be a non-empty string that stays the same for the user: your database user ID, not an email, which can change.
- `traits` is an optional object of profile properties. Values should be JSON-compatible.
- On the first identify call, the SDK includes the anonymous ID so anonymous events can be merged into the identified profile.
- `identify()` returns a promise and never throws: invalid input, denied consent, cookieless mode, dry-run, and RPC failures are logged and the call resolves without sending.
- `externalId` must not start with `cookieless-` or `crawler-`: the server reserves those prefixes for ids it derives itself, refuses them in `identify()`, and drops any event carrying one.
- To branch on consent, check `getTrackingConsent() === 'granted'`, **not** `isTrackingEnabled()`, which is also `true` in cookieless mode, where `identify()` is disabled and resolves without doing anything.

Use `reset()` when a user signs out or switches accounts:

```ts
import { reset } from '@pug-sh/browser'

if (!reset()) {
  // The previous user's identity may still be on this device: worth surfacing on a shared machine.
}
```

It clears the stored profile, starts a fresh session and device ID, and drops any queued events
(sending them once first, since they were collected while that user was signed in) so the next
person on a shared device does not inherit them. Like `setTrackingConsent()`, it **returns `false`**
when something could not be removed: with `crossSubdomainTracking` that means an identity cookie
survived on the registrable domain, which is exactly the case a logout needs to know about.

#### `track(event, properties?, options?)`

Sends a manual event. Custom event names are allowed:

```ts
track('upgrade_clicked', { source: 'settings' })
```

Well-known event names get typed, autocompleted properties:

```ts
track('purchase', {
  productId: 'sku_123',
  amount: 49,
  currency: 'USD',
})
```

Pass `{ immediate: true }` to bypass batching for priority events, or `{ timestamp }` to set an explicit epoch-millisecond occurrence time:

```ts
track('error_occurred', { errorCode: 'PAYMENT_FAILED' }, { immediate: true })
```

Property names that start with `$` are reserved. A property with such a name is dropped with a warning, and the event is sent without it. The one exception is `$passive`.

#### Passive events

Some events come while the visitor isn't there, such as a sync that runs in a tab left open. Mark one with `$passive`, and it counts neither as a visit nor for when the visitor was last seen:

```ts
track('sync_done', { $passive: true })
```

It begins no session and keeps none going. If one is running, the event belongs to it.

Pug knows which [well-known events](./WELL_KNOWN_EVENTS.md) are passive, such as `chat_message_received` and `payment_failed`, so those need no mark. `$passive: false` makes one of them count, for example when a payment fails while the visitor is at the checkout:

```ts
track('payment_failed', { $passive: false, amount: 49, currency: 'USD' })
```

- Anything but `true` or `false` is dropped with a warning, and the event counts as its name says.
- [`beforeSend`](#beforesend-redact-rewrite-or-drop-any-event) finds `$passive` among the `customProperties`, and can set, change or delete it.
- The page views that `autoCapture` sends always begin a session or keep one going, since `beforeSend` gets them too late to change that. If your page moves on by itself, as a slide show does, leave `pageView` out of `autoCapture` and send your own with `$passive: true`.
- If you host the server yourself, update it first. An older one counts a passive event as activity, and shows one that comes outside a session as a session of its own.

### Debugging

If events aren't arriving, pass `debug: true` to `init()`. The SDK then logs every `track()` call, the drops this flag governs (denied consent, `dryRun`, and the calls ignored after an [automated-browser](#automated-browsers) bail), and whether auto-capture ended up with any trackers active:

```ts
init('your-project-id', { apiKey: 'your-api-key', debug: true })
```

On the one-tag install, pass it through `data-options`: `data-options='{"debug":true}'`.

Two things worth knowing:

- Debug output goes to `console.debug`, which browsers file under the **Verbose** log level. It is hidden until you enable Verbose in the DevTools console's level filter; an empty console does not mean the SDK is silent.
- Warnings and errors are never gated behind this flag, so it can only widen what you see, never narrow it. A rejected batch, a bad API key, a misconfigured option, or a `track()` call made before `init()` is reported whether or not `debug` is on.

Every line the SDK logs is prefixed with `[Pug SDK]`, so filtering the console on that string isolates its output.

The SDK never throws into your page: it logs what went wrong instead. After an `init()` without an `apiKey`, for example, nothing is tracked.

### Well-known events

The SDK ships a large set of **well-known event names** with typed, autocompleted properties: pass one to `track()` and your editor completes and type-checks the payload. Any other string is accepted as a custom event.

Typing is **compile-time only**: at runtime every event takes the same path and the SDK does not validate properties client-side. Extra properties beyond the typed ones are always allowed and sent as custom properties.

What the types do catch is a wrong type on a known field: `track('purchase', { amount: '49' })` is a compile error, since `amount` is a number. What they don't catch is a broken field constraint (`amount > 0`, `currency` matching `^[A-Z]{3}$`) or a missing required field, and nothing else does: those constraints are documentation, not validation, so an event that breaks one is stored as sent. The server checks only the rules every event shares, such as `kind` matching `^[a-zA-Z0-9_.-]+$`. It drops an event that breaks one, keeps the rest of its batch, and the SDK logs a warning naming the rule.

A few fields are 64-bit integers and take a `bigint` rather than a `number`: `sizeBytes` on the file, export and chat-attachment events. Write them with the `n` suffix: `track('file_uploaded', { fileId: 'f1', sizeBytes: 1024n })`. `WELL_KNOWN_EVENTS.md` marks each one `bigint`. Property values may also be `Date`, which is sent as a timestamp.

Fields marked `Duration` (media positions, a call's length, a mute's length) take `{ seconds, nanos }` with a `bigint` `seconds`: `track('video_play', { videoId: 'v1', position: { seconds: 12n, nanos: 500_000_000 } })`, or `durationFromMs(12_500)` from `@bufbuild/protobuf/wkt` (add `@bufbuild/protobuf` to your own dependencies to import it). From plain JavaScript a number `seconds` works too, fraction included: `{ seconds: 12.5 }`. They are stored as a number of seconds, so they can be summed and averaged. Any property can carry one, and a self-hosted server and events worker must be at v0.0.65 or later to accept it.

See **[WELL_KNOWN_EVENTS.md](./WELL_KNOWN_EVENTS.md)** for the full list (each event's properties, types, and documented constraints), grouped into these domains:

[Ad](./WELL_KNOWN_EVENTS.md#ad), [API](./WELL_KNOWN_EVENTS.md#api), [App](./WELL_KNOWN_EVENTS.md#app), [Auth](./WELL_KNOWN_EVENTS.md#auth), [Billing](./WELL_KNOWN_EVENTS.md#billing), [Chat](./WELL_KNOWN_EVENTS.md#chat), [Commerce](./WELL_KNOWN_EVENTS.md#commerce), [Discovery](./WELL_KNOWN_EVENTS.md#discovery), [Error](./WELL_KNOWN_EVENTS.md#error), [File](./WELL_KNOWN_EVENTS.md#file), [Form](./WELL_KNOWN_EVENTS.md#form), [Integration](./WELL_KNOWN_EVENTS.md#integration), [Invitation](./WELL_KNOWN_EVENTS.md#invitation), [Media](./WELL_KNOWN_EVENTS.md#media), [Navigation](./WELL_KNOWN_EVENTS.md#navigation), [Notification](./WELL_KNOWN_EVENTS.md#notification), [Social](./WELL_KNOWN_EVENTS.md#social), [Support](./WELL_KNOWN_EVENTS.md#support), [Workspace](./WELL_KNOWN_EVENTS.md#workspace)

## Upgrading

### v0.1.0: breaking changes

Several **runtime** changes affect every install, including JavaScript and one-tag:

- **Tracking consent now defaults to `'cookieless'`, not `'granted'`.** An install that does not configure `trackingConsent` keeps sending events, but no longer writes a session, anonymous ID or cross-subdomain cookie, and `identify()` is a no-op. To keep the previous behavior, pass `trackingConsent: 'granted'` explicitly, and satisfy yourself that you have a basis for it, since it stores identifiers before any banner is answered. One upgrade-day side effect: any events the previous build left in the persisted queue (a hard-killed tab, an offline session) are dropped unsent on the first non-granted load, since a device whose consent is not `'granted'` must not hold or transmit identified payloads.
- **Stored identifiers now expire** after `maxAgeDays` (default 365, absolute rather than sliding). Identity that used to live in `localStorage` forever now ages out, and the stored format changed: values written by an earlier version are unreadable, so they are treated as absent **and deleted** on first read; existing visitors get a fresh anonymous ID once, on upgrade, and any `identify()`ed external ID left by the old build leaves the device rather than sitting there under no deadline. The one exception is the consent record itself: a bare `granted`/`denied`/`cookieless` persisted by an earlier build is **adopted** as the user's recorded choice and re-persisted with a deadline, so a recorded opt-out survives the upgrade instead of silently reverting to your `initial` seed. On the CDN install, where each page pins its own `cdn.pugs.dev/vX.Y.Z` URL, roll the version out across all your pages together. The envelope rides `localStorage` as well as the cross-subdomain cookie, so pages on the old version and pages on the new one do not understand each other's stored format in *any* mode, including the default one, where same-origin pages thrash the anonymous ID back and forth. Worse for an `identify()`ed external ID: the old build has no envelope to unwrap, so it adopts the raw `1770000000000|you@example.com` as the profile's `distinctId` and sends it on every event until the upgrade is finished.
- **Sensitive URL params are redacted by default** in `$url`, `$referrer` and a form's `action` (`token`, `access_token`, `code`, `email`, `password`, ...; [full list](#sensitive-url-params-are-redacted)). Pass `redactUrlParams: false` for the old verbatim behavior.
- **Queued events are dropped, not sent, on consent withdrawal.** `optOutTracking()` / `setTrackingConsent()` leaving `'granted'` no longer beacons the queue out first. `reset()` still does.
- `crossSubdomainTracking.maxAgeDays` moved to the top-level `maxAgeDays`, which bounds `localStorage` too. `{ maxAgeDays }` as a cross-subdomain value no longer typechecks.
- `init()` warns when `endpoint` is not `https` (and is not localhost).

- The `click` and `dead_click` `text` property is now the clicked element's own text rather than its whole subtree (see [Privacy controls](#privacy-controls)). Text captured from wrapper elements gets shorter and stops carrying nested content; nothing else about the events changes.
- `$pageTitle` is sent on `page_view` only, not on every event. It used to ride every click, scroll, form and frustration event; titles routinely carry names and order numbers, and the title is still joinable to later events through `sessionId`.
- **`sanitizeUrl` is removed**, replaced by [`beforeSend`](#privacy-controls), which reaches every property rather than URL fields only. TypeScript consumers get a compile error. **JavaScript and one-tag installs do not**: the option is accepted and ignored, so `init()` logs a warning when it sees the stale key. `$url` / `$referrer` / `form.action` still get the default [`redactUrlParams`](#sensitive-url-params-are-redacted) pass, so what is lost is whatever structural masking your `sanitizeUrl` added on top. Migrate:

```ts
// Before
init('p', { apiKey: 'k', sanitizeUrl: maskUrl })

// After: note `action` on form_submit, which sanitizeUrl used to cover for you, and the newer `href` on click
init('p', {
  apiKey: 'k',
  beforeSend: (event) => {
    event.autoProperties.$url = maskUrl(event.autoProperties.$url)
    event.autoProperties.$referrer = maskUrl(event.autoProperties.$referrer)
    const { action, href } = event.customProperties
    if (event.kind === 'form_submit' && typeof action === 'string') {
      event.customProperties.action = maskUrl(action)
    }
    if (event.kind === 'click' && typeof href === 'string') {
      event.customProperties.href = maskUrl(href)
    }
    return event
  },
})
```

Two differences from `sanitizeUrl` to carry over into `maskUrl` itself. It no longer skips `''`, so a base-relative masker would resolve a referrer-less page view into a fabricated self-referral: guard with `if (!url) return url`. And `customProperties` values are typed as the caller's own, so narrow with `typeof` before treating one as a string, as above.

The rest are **compile-time** breaks for TypeScript consumers only.

| Change | What breaks | Fix |
|---|---|---|
| `autoCapture` values are `true`, not `boolean` | `{ scroll: false }` and any `boolean`-typed value | List only what you want enabled; for a runtime value write `scroll: flag \|\| undefined` |
| `track()` is one signature, not two overloads | A wrong type on a well-known field now errors instead of silently compiling | Correct the property type; the error names it |
| `getTrackingConsent()` returns `TrackingConsent \| undefined` | Code assuming a non-optional return under `strictNullChecks` | Handle `undefined`, which means "called before `init()`" |
| `TrackingConsent` has a third member, `'cookieless'` | Exhaustive `switch`es and `Record<TrackingConsent, ...>` maps stop compiling | Handle `'cookieless'`: events flow without identity |
| `optOutTracking()` applies `trackingConsent.onReject` | Nothing by default (`onReject` defaults to `'denied'`) | Opt in with `onReject: 'cookieless'` to keep identity-free counts after a rejection; `setTrackingConsent('denied')` is unaffected |
| `crossSubdomainTracking: { maxAgeDays }` | The object arm is now `{ domain: string }` only | Move it to the top-level `maxAgeDays`, which also bounds `localStorage`. **On a one-tag install this changes behavior at runtime:** an object with no `domain` used to auto-discover the registrable domain, and now resolves to *off* with a warning; pass `true` to keep cross-subdomain identity |
| `crossSubdomainTracking` is only enabled by `true` or `{ domain }` | A `data-options` JSON value of `{}`, `"true"`, `"false"` or a number no longer enables it (all four used to; `"false"` **enabled** it) | State the opt-in: `true` to discover the registrable domain, `{ domain: 'example.com' }` to pin one. TypeScript already rejected these |
| `sanitizeUrl` removed | `init(p, { sanitizeUrl })` no longer typechecks. JS/one-tag installs get no error: just a warning, and only the default param redaction rather than your own masking | Use `beforeSend`; see the migration above |
| `TrackingConsentConfig.default` renamed to `initial` | `init(p, { trackingConsent: { default: ... } })` | Rename the key. `default` is a reserved word, so `const { default } = cfg` was a SyntaxError; `initial` destructures normally. A stale key now warns and **fails closed to `'denied'`** rather than silently falling back to the `'cookieless'` default seed, including in `data-options` JSON, which no compiler checks |

The `track()` change also surfaced an int64 issue that the old permissive overload had been hiding: `sizeBytes` on the file, export and chat-attachment events is a `bigint`, so pass `1024n` rather than `1024`. It never encoded correctly as a plain number: the overload just made it compile.
