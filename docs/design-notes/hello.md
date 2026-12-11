# `hello.ts`: asking the server first

Section 9 of the SDK compatibility protocol, written up as `docs/architecture/protocol.md` in the
backend `pug` repo: an SDK asks the server's `CheckCompatibility` (Hello, in this SDK's names) which SDK-facing packages it serves, at which
minor, and holds an operation until the answer says it may run. `createHello(endpoint, queueCap)` is
that answer for this SDK, checked against `REQUIRES`, which `make protos` writes from
`protocol.json`.

---

## The request

A Connect GET with the JSON codec:
`{endpoint}/public.protocol.v1.ProtocolService/CheckCompatibility?connect=v1&encoding=json&message=...`. No
headers, no API key and `credentials: 'omit'`, which makes it a CORS simple request: the browser sends
no preflight. The answer is the same for every caller, so a key would add nothing. `message` carries
`sdk`, `sdkVersion` and `requiredMinors`, which the server logs when an SDK needs more than it serves, so a
self-hosted operator sees a mismatch without anyone's device logs.

JSON rather than the binary codec: both sides are tiny, and JSON needs no generated message types.
`proto/public` is vendored for the version table but left out of `buf generate`.

## Cache modes

The first ask of a page uses `cache: 'default'`, so a site's later page views can reuse an earlier
answer for as long as the server's caching headers allow. Every later ask (a recheck while holding,
the hourly refresh, a retry, a recheck after `unimplemented`) happens because the answer may have
changed, so it revalidates with `cache: 'no-cache'`.

## Refreshing

While holding, `Hello` is asked again every 5 minutes, +/-20%. An answer that lets everything run is
refreshed after an hour, on the next send rather than by a timer: timers sleep in a background tab.

## The beacon window

Spec 9.3 holds every send path, page hide included, with one exception in the browser: while the
page's first `Hello` is in flight, the page-hide beacon goes out as before. A site's first page view
never has a cached answer, so without the window every page closed before `Hello` answers would lose
its cookieless events, against every server. The window is one round trip, and in it the SDK loses
no more than before: a server that turns out to be behind drops what it can't read, as it always did.

The window closes for good on the first failure. In a browser a server older than `CheckCompatibility` looks
exactly like an unreachable one: its 404 carries no CORS headers, so `fetch` rejects as a network
error.

`destroy()` and `reset()`'s farewell beacon share the window, since each is a queue's last send, like
page hide. The spec names only page hide; `mayFarewell` in `batch.ts` is the one line that decides it.

## Failures

- Silent until the third failure in a row: pages go offline for a moment often, and one failure is
  not worth an error in the host's console.
- Retries start at 5 s and double up to 5 minutes, each +/-20%, so tabs that failed together don't
  retry together.
- A failed refresh keeps the last answer, so a page that was sending keeps sending through a blip.
- A 2xx JSON body without `packages` is a failure, not an answer: it is a proxy's or a captive
  portal's own page.

## Holding identify

The browser never queued identifies. Spec 9.3 keeps the latest held call in memory and sends it when
the hold ends; a newer call replaces it, since only the latest says who the user is. It replaces it
when made, as on Android, not once it is kept or goes out: a `Hello` settle in between would send the
replaced call alongside it. A call is kept only while it is the latest, whether `Hello` holds or it was
answered `unimplemented`. Each call takes a number when made, so two calls answered through one failed
re-ask keep the newer, and a call that finds `Hello` holding once a newer one was made is dropped,
since the newer one is decided after it.

`identify()` waits for the first answer, within the request's 5 s timeout, rather than holding at once,
or every page's first identify would be held for a round trip. After each wait, the server's answer
included, it checks that nothing replaced the world it was called in: the same instance, consent still
`'granted'`, and the same identity epoch. `reset()` and consent leaving `'granted'` bump the epoch.
Without it, an identify made before a logout could go out after it and link the next user's anonymous
id to the outgoing user, or land after it and mark the next user's events with the outgoing user's id.
A call that lands after a later one isn't applied either, so an older call never undoes a newer one;
one that lands first is applied, since the newer one may yet fail or be kept, as on Android. A kept
call goes again with its own number, past the same checks, rather than through `identify()`, which
would number it as a new call. `reset()`, consent leaving `'granted'` and `destroy()` also drop the
held identify.

## `unimplemented` from a data call

The server can change under a page: a rollback, or a proxy routing elsewhere. Every SDK used to drop
a batch answered `unimplemented` for good. Now the batch stays locked while `Hello` is asked again,
and only a fresh answer decides: if it holds, the batch rolls back and waits; if events may still run,
it is dropped as before. A re-ask that fails, or that `destroy()` overtakes, brings no fresh answer,
and the last one is what the `unimplemented` just contradicted, so the batch is kept. It goes back to
the head of the queue and waits for `Hello`'s next settled ask, answered or failed: the settle that
answered its own re-ask came first, so it waits for the one after. Only that settle's `resume()` wakes
it, so it goes again on `Hello`'s failure backoff, never at once, rather than every `maxWaitMs`, which
never grows: with a 50 ms `maxWaitMs`, the old rule sent a kept batch, and asked `Hello` again, 20
times a second. Events that arrive meanwhile wait behind it, an immediate one too; a page hide still
beacons them all, and a purge lets go of them. Entering `'denied'` is such a purge: it empties both
queues, and the park with them, before it pauses `Hello`, and nothing is queued while denied, so no
kept batch ever waits on a `Hello` that can't ask. Keeping costs one more try; dropping would lose the
events for good. Everything else goes on running on the last answer, as after any failed refresh. An
immediate event and `identify()` follow the same rule; a kept `identify()` goes again once `Hello`
next settles. A held or kept immediate event whose queues were
purged in flight (consent withdrawn, logout) is dropped instead, as `requeueRejectedBeacon` does for a
failed page-hide beacon.

## An unknown status

A status this release doesn't know (one added later), or none at all, holds. Holding loses nothing,
since events wait in the queue; running might send data the server can't take. The message asks
for an SDK upgrade.

## The messages

- A hold is logged with `log.error`, once per distinct text, and only for a package whose operation
  has asked to run: there is no identify message before the first `identify()`.
- The end of a hold is `log.info`, which is ungated like warnings: an integrator who saw the error
  should see it resolve.
- A deprecated package warns once per instance.

## Reset, destroy and consent while held

- `reset()` purges the queues as before. While held, its farewell beacon may not go out, so it warns
  how many held events it dropped: they belong to the outgoing user and cannot follow them.
- `destroy()` while held sends nothing. `dispose()` has already written the consented queue to disk,
  so the next `init()` sends it once `Hello` allows (spec 9.3); cookieless events are memory-only and
  go with the page. `destroy()` ends the transport before `Hello`, so its farewell beacon reads a live
  answer.
- `Hello` is a network call, so it follows consent like the device reads: not asked while consent is
  denied, on a dry run, or after the automation bail. A move into `'denied'` pauses it, timers
  included; an ask already in flight still lands, but schedules nothing. The move back into
  tracking asks again at once, past the cache, since the server may have changed meanwhile.
