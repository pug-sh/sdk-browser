# `kept-identify.ts`: identify() calls held for the server

`identify()` stores each call when it is made, under `__pug_<projectId>_kept_identify__` on raw
`localStorage`: origin-local like the event queue and the tab registry, never a cookie, and outside
`maxAgeDays` (the calls go once they are sent, and every consent teardown and `reset()` removes them).
A call waits on Hello's first answer before it can be held, and a page can close during that wait, so
it is stored from the start, not only once Hello holds it. A reload, a closed tab and `destroy()` then
lose nothing: the next page sends the call before any newer one.

## The format

`{"format":1,"calls":[...]}`, at most two calls in the order they go out: one an earlier page left
(`restored`), which goes first, and the latest, which any newer call replaces. Each call holds its `id`
(a uuidv7), `externalId`, `traits`, the `anonymousId` it was made under, the `deviceId` if one was
read, the owning `tab`, and `sent` once it has gone out. The reader is strict: the exact keys, each of
its type, no third call. A malformed format-1 value is removed and logged once.

**Any later change to a call's shape bumps the format.** Two SDK versions can run in two tabs of one
origin during a deploy, so a value whose `format` is another integer is left in place: not read, not
restored, not removed. A newer call from this version may still overwrite it, as any newer call
replaces the latest. Without the bump, an older version reading a newer value would delete another
tab's calls.

When `localStorage` is unavailable or throws, the calls are kept in memory for the page: one tab, no
claim and no sync, logged once. No public API throws.

## Who sends: the claim

Every tab reads the same key, so each call names the tab that owns it: the tab that made it, or that
claimed it. A tab sends only the first stored call, only if it is its own and not yet `sent`, and it
reads the key again just before dispatch.

A tab takes over the calls of a tab that is gone, as the registry tells it (see
[session.md](session.md#tab-liveness-for-the-stored-identify)): its entry went on pagehide, or went
stale after a crash. It writes the claim, waits `CLAIM_SETTLE_MS` (100 ms), and sends only what still
names it. localStorage has no compare-and-swap, and a tab's read can come from its own cache before
another process's write arrives, so two tabs that found the same gone owner both write; the window lets
both see whose write came last. A call the tab made itself needs no wait. The takeover runs at init (any
earlier page load's tab is gone by then), on each `identify()`, on each storage event and on the tab's
activity heartbeat. A tab refreshes its own registry entry whenever it claims, stores, sends or claims
back a call.

A tab can also take a live tab for gone. The registry is one value that every tab reads and rewrites,
so two tabs that open together can lose one's entry. The other tab can then claim a call the owner has
out, from a read made before the sent mark, and its write erases the mark: unsent in that claim, the
call would go again when the claim's window ends. On that storage event the owner writes back the
record it stored, inside the window, and the claimer finds the call no longer its own. The owner writes
back only a call it has out, only over a claim without `sent`, and never one another tab removed: a
claim marked `sent` is another tab's own send, and two write-backs would answer each other.

## A sent call

The owner marks a call `sent` before dispatch, and identify sends with `keepalive`, under the page's
one keepalive budget, shared with the farewell flush (an identify that doesn't fit goes without it). A
keepalive send the browser refuses as a TypeError goes again at once without keepalive, since a browser
that won't preflight a keepalive request refuses it before sending it. A tab closed mid-send leaves a
keepalive request to finish without it; a request sent without keepalive can be cut off with the page,
and that call is then lost. A gone tab's `sent` call is removed by the takeover, not sent by the tab
that took over. The cost: an answer nobody hears is lost, such as an `unimplemented` that would have
kept the call. A call answered `unimplemented` while its tab is alive is stored again, unsent, and goes
when Hello next settles.

One call can still reach the server twice. A TypeError can come after the request went out (a dropped
connection, or an answer without CORS headers), and the same tab then sends the call again without
keepalive. And a tab's main thread can be blocked past the claim window while another tab claims its
call: the owner's write-back then arrives too late, or the claimer's stale claim lands after the
owner's call already settled. Each is harmless, since it is the same call: it applies the same alias
and traits again.

## The landed-id rule

A call carries the anonymous id it was made under unless an identify has landed under that id, which
`landedUnder()` asks of this page's own landings, the page's identity, and the stored profile read
again (`profile.ts`'s `landedInStore()`, which another tab's landing reaches). A call made after such a
landing is stored with `anonymousId: ""` at once; every call is checked again when it goes. A restored
`""` call links nothing on landing; a call this page made keeps the id it was made under in memory, for
the link.

## Storage events

On a storage event for the key, or one with no key (`localStorage.clear()` in another tab), a tab
writes back a call it has out that another tab claimed unsent (see the claim above), forgets the calls
no longer stored as its own (landed, dropped or replaced there) unless it has them
out, runs the takeover, and sends what is now next: the latest goes once the restored call ahead of it
lands in another tab.

## Consent, reset, dryRun and destroy

`reset()`, an opt-out, leaving `'granted'` and a denial at `init()` (recorded or by default) remove the
stored calls, wherever the queue goes. Cookieless mode reads and stores none. `identify()` in dryRun
stores nothing and removes nothing. `destroy()` keeps the calls, and once it has run, an answer to a
call it had out settles, saves, links and logs nothing.
