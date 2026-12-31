# `session.ts`: sessions

Module-level state, no classes. Sessions are lazily initialized on the first `resolveSessionId()` and
persisted through the `PersistentStore` under `__pug_<projectId>_session__`. Expiry is evaluated
lazily on each call — no timers. Cross-tab sync is re-reading storage on every call.

---

## The activity-persist throttle

`resolveSessionId()` persists on every event in origin-scoped mode (localStorage is cheap). In
cross-subdomain mode the `lastActivityTime` write is throttled (`ACTIVITY_PERSIST_THROTTLE_MS`, 10s)
so the shared cookie is not rewritten on every event. In-memory state stays exact, and session-id
changes (`rotate()`, `resetIdentity()`) still persist immediately.

**The throttle clock (`lastPersistMs`) advances only on a persist that actually lands**, so a dropped
cookie write leaves it stale and is retried on the next event rather than suppressed for the window.

## Why `rotate()` and `resetIdentity()` are consent-gated

Both are public API — `rotate` via the barrel and `STUB_METHODS`, `resetIdentity` via `pug.reset()` —
and so reachable while cookieless or denied, where writing a fresh session/device id would plant
exactly the identifier those states promise not to store.

While not granted, `rotate()` rotates **in memory only** and `resetIdentity()` **clears rather than
writes** — `reset()` means "forget this user", and in those states there is nothing that should be
stored.

`resetIdentity()` returns a boolean and logs an error on a failed persist; both its failure arms log
and return rather than throwing, so `reset()` can aggregate the return value. A catch-only guard
reported success while the previous user's session and device id were still on the device.

## Why `configureSession` retains the gate at module scope

Consent became runtime-mutable with `setTrackingConsent`, so gating only at configure time would guard
*creation* while leaving `rotate()` and `resetIdentity()` unguarded.

Contrast `configureProfile`, which only needs the gate for its init-time refresh.

`resolveSessionId()`'s activity persist is **ungated**, and is safe only because both callers look at the consent before
reaching it: `track()` branches on it, and `keepSessionAlive()`, which a move to another page calls, asks the gate.

`configureSession` assigns `fallbackSessionId` *before* its head guard — see
[`tracking-consent.md`](tracking-consent.md#the-head-guards) for why.

---

## When a session ends

30 minutes after its last event or a day after it began, in every storage mode; `init({ session })` changes both.
`rotate()`, `reset()` and a withdrawn consent end it at once. Closing the tab or the browser does not end it.

Up to 0.1.16 it also ended once every tab was closed. Each tab wrote itself into a list in `localStorage` and took
itself out on `pagehide`, and `init()` started a new session when it found nobody else in the list. But `pagehide`
fires on every navigation, not only when a tab closes, so with one tab open the list was empty at every page load. On
a site without client-side routing, each page view of a visitor with full consent was then a session of its own: four
pages opened one after the other in one tab gave four sessions, in Chrome, Firefox and WebKit. Two tabs that opened at
the same moment could also lose one of their entries, and with it the session they shared (#114).

Nothing else used the list, so it is gone. `configureSession()` removes the one that an older version has left,
whatever the consent is: leaving `'granted'` is meant to delete all we have stored, and nothing else would find it.

A marker in `sessionStorage` could tell a page load from a reopened browser. It was not worth adding: the idle timeout
already ends the session of a visitor who left, so the rule could only split the session of one who closes the browser
and is back within 30 minutes. That session now goes on.

---

## `destroySession()` vs `clearSession()`

| | `destroySession()` | `clearSession()` |
|---|---|---|
| trigger | `pug.destroy()` | `optOutTracking()`, every non-granted transition |
| persisted session | **left in place** | removed |
| module config | reset to defaults | left configured |

`destroySession()` is a runtime teardown, not a logout. In cross-subdomain mode removing the shared
cookie would end sessions site-wide from one page's teardown, so a later `init()` resumes it.

`clearSession()` returns a boolean (false when a removal could not be confirmed) and logs an error in
cross-subdomain mode, where an unremoved shared cookie would resurface the identity.

If no persistence layer is usable, sessions continue in memory only.

### <a id="fail-closed"></a>The `?? false` in `mayWriteToDevice`

An absent gate reads as **withheld**, like everywhere else in the gate chain.

With the head guard in `configureSession`, a configured module always holds a real gate, so the
`?? false` covers only the unconfigured windows (before `configureSession`, after `destroySession`),
where `rotate`'s write and `resetIdentity`'s clear are inert with `store` null.

**Defense in depth, not a live gate.** The fail-open `?? true` it replaced was the one place an untyped
caller's omitted argument silently wrote identity with full permission.

### Why `read()` distinguishes malformed from absent

Absent is the ordinary first visit — silent. Present-but-malformed must not share that silence: falling
through quietly rotated the session with no trace of why analytics saw a new one.

The value is omitted from both messages because a stored-session fragment (and a parse error's message)
can echo identity.
