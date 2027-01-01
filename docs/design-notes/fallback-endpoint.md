# `endpoints.ts`: the second address

What `fallbackEndpoint` does, and why an answer has to name Pug before the SDK takes it for one.

---

## Why there is one

A site can send its events to an address on its own domain, which a proxy there passes on to Pug. Such an address can
break without anybody noticing: a DNS record is deleted in a clean-up, a certificate runs out, a new web server answers
in its place. The SDK used to try the same address again every five seconds, for as long as the page was open. Without
cookies nothing is kept for the next visit, so those events were lost.

There is no default. A site that sends to a server of its own must not find its events at Pug's.

## What counts as an answer from Pug

An address that answers isn't enough. A web server that knows nothing of Pug sends a 404 page, which made the SDK drop
the batch for good, or an empty 200, which it took for a delivery. With a second address to ask, `readReply` and
`readRefusal` tell three cases apart:

| What comes back | From | What follows |
| --- | --- | --- |
| a 2xx with the type the call asked for: protobuf, or JSON for the settings of session replay | Pug | done |
| a refusal in JSON that names `pug.sh` in its details | Pug | the call fails with its code, and there is no second try |
| a refusal with one of Connect's codes, at the second address | Pug, with its name or without | the same |
| a refusal with one of Connect's codes, at the first address and without that name | a stranger | the second address is asked. If Pug doesn't answer there, the events stay queued |
| anything else: no connection, a time-out, a page, a 2xx of another type, JSON that can't be read | nobody | the other address is asked. If Pug doesn't answer there either, the events stay queued |

**Why a code isn't enough at the first address.** The site's own server may speak Connect too. When its proxy is over
its limit, the server behind it answers, and an `unauthenticated` from there would drop every batch for good. So a
stranger never decides, not even when it is asked last: calls that begin at the second address go on to the first when
Pug is away for a moment.

**Why the name isn't asked for at the second one.** The library that Pug's server uses refuses a request that is too
large or damaged before the server's own code can put the name in. If such a batch only counted as unanswered, it would
be sent forever, and hold up everything behind it.

The name stands in a `google.rpc.ErrorInfo`, base64-encoded in `details[].value`. The same detail has a readable `debug`
field, but the library adds that only when it can, so it isn't read.

**Why only JSON that can't be read is "nobody".** Any server may call its pages JSON, but protobuf comes from Pug. An
answer in it that can't be read would be the same again, and the events have arrived. A `SyntaxError` in such a call
comes from a page that has replaced `fetch` and reads every answer as JSON. A second try would count the events twice.

Without a second address all of this is as it was: any 2xx without a type counts, and so does a code from anywhere.

## Which address is asked

Each address remembers who answered there last. An answer from Pug makes its address the current one, where the next
call begins. Any other outcome makes the other address the current one, however many calls fail at the same time.

An answer from Pug also clears what was known of the other address. That one failed some time ago and may work again, so
the call that finds the current one dead asks it at once.

**While nobody answers at either address, a call asks only one of them, in turns.** From `maxSize` waiting events on,
every new event flushes at once. With v0.1.16 an open page sends 11 requests a minute while its address is dead, or 53
if it has an event every second. Asking both each time would double that during an outage of Pug's own, in versions that
stay on sites for years. `identify()` is the exception. It is never repeated, so it always asks both.

A stranger is not nobody. During an outage a stranger's refusal still leads on to the other address in the same call,
because only a refusal there may drop a batch that is damaged.

## The first batch goes out at once

A closing page has one try and doesn't learn what came of it. So the SDK has to know early which address answers, and
`isUndecided()` sends the first batch without the usual wait of `maxWaitMs`. On most pages that is the first page view.

- It needs `keepalive`. A page that closes in that moment would cut a normal request off, and lose a visit that counts
  today. Where the browser has no `keepalive`, the first batch waits as usual. So does one that doesn't fit the 64 KiB
  that browsers allow for such requests. It stays in the queue meanwhile, and a closing page does with it what it does
  without a second address.
- It is "undecided" as long as Pug isn't known to answer and an address is left to try. A call that gets no answer tries
  both, which ends it. Otherwise a failing batch would be sent again without any wait, over and over.

## A closing page

`farewell()` is the address that answered last. As long as nothing was tried, it is the first one, unless the script
itself came from `cdn.pugs.dev`. A page that loads the SDK from its own address, and gets it from the CDN only when that
fails, tells this way that its address is down.

That decides only this one send. A site may well load the script from the CDN and send to its own address, and would
never use it otherwise.

When a page was only hidden, the events of a send that failed go back into the queue, and at once to the other address.

## A page that is left while its first batch waits

An address that hangs keeps the first batch waiting for up to five seconds, and after one of them its events are on disk
as well. When a visitor follows a link in that time, Chrome ends the request right after `pagehide`, while the scripts
of the page still run. So the call goes on to the second address and arrives. The next page then found the events on
disk and sent them again, together with its own. For the server that is another batch, so they counted twice, and once
more on every page after that.

Now `takeOffDisk()` takes them off the disk when the second try begins, if that request outlives the page. They stay in
memory. If the page is still there, or comes back, and this try gets no answer either, they are written back and sent
again. A batch that Pug refuses for good is dropped, as always.

What was queued behind the batch goes the same way: Chrome hides the page last of all, and by then the second address is
the current one. If that request fails while the page is only hidden, those events are written back too.

In Safari and Firefox, and in Chrome when the tab is closed, the first request isn't ended, so there is no second try.
The events stay on disk for the next page. They count twice if the address was only slow, took more than a second and
still got them. Giving them up whenever it hangs would be worse.

An address that refuses the connection is another matter. The queue leaves
[in `beforeunload` already](batch.md#the-queue-leaves-in-beforeunload-already), which gives Safari the time to hear the
refusal: a visit that ends after 0.3 seconds still reaches the second address.

## Consent

A second try is a new transmission. When consent is reduced while the first one is under way, `callOffRepeats()` keeps
the call from going on to the other address. It is called where the queue is dropped, so it covers events and
`identify()`. An upload of session replay ends through its own abort signal. `reset()` calls nothing off: what was
collected was agreed to.

## The mark

What goes to the second address has `fallback=1` in its URL, so that the server can count it and notice when an address
is down. A header would not do. The browser asks the server beforehand which headers it takes, and an older server would
refuse the whole call.

## Left out

- **Remembering the address for the next page.** It would be a write to the device, which `'cookieless'` rules out, and
  every page would have to find out anyway when the address works again.
- **A large first batch at once, with a copy on disk.** Firefox stops the requests of a page that is being left while its
  scripts still run. So the second address got the batch at that moment, and then once more from the next page.
- **A request that only asks whether the address works.** It would cost every page one more request. The first batch
  answers the same question.
- **A time-out for a closing page's send.** On a hidden page whose address hangs, its events wait until the browser gives
  up, as they do without a second address.
