# `events/page_view.ts` and `waiting-view.ts`: page views

What counts as a page, and why a page view is sent a second after the visitor came to the page.

---

## A page is its path

Routers call `replaceState` on the page they are on: to keep the scroll position, to put a filter into the address, to
take a campaign out of it. A click on an anchor fires `popstate`. With a view for each of these, one page counted several
times. So a move sends a view only when `currentPage()` is another one than before.

- The query is left out, since it changes with a filter, a sort order or a campaign far more often than with the page.
  Where pages differ only by the query, the site sends those views itself, with `track('page_view')`.
- Of the fragment only a hash router's route counts (`#/about`, `#!/about`), again without a query or an anchor of its
  own (`#/about?page=2`, `#/about#top`). `#/` alone is no route, because such a router adds it to the address when it
  starts.
- A slash at the end makes no other page.

When tracking starts, a view is sent whatever the page was before: at `init()`, and when consent or `setAutoCapture()`
turns page views on again.

## Why a page view waits

A router changes the address first, and the title after that. In Chrome, on a fast connection, the new title came:

| Router | after a link | after back or forward |
| --- | --- | --- |
| Next.js App Router | in the same task | within 50 ms |
| Astro's `ClientRouter` | in the same task | within 250 ms |
| React Router | within 25 ms, or after 320 ms when the route's code was loaded first | within 300 ms |

Firefox and WebKit are alike: the last title came after 350 ms at most.

So the end of the task is too early. The first change of the title is no signal either: a router can go back to the title
of the HTML file before it sets the page's own, and where all pages share one title, no change comes at all. The view
waits for a second and takes the title it finds. A title that comes later than that is missed.

`Arrival` holds what can't wait: the address, the time and the event ID. A page may tidy its address up right after the
move, and when the visitor goes back within the second, the address is already the other page's. The ID is there for the
order: the server sorts events of the same millisecond by ID, and IDs grow with time, so the view comes before an event
that is tracked right after the move.

The visitor and the session are looked up when the view is sent, because the consent can change while it waits. But the
visitor is there already, so with consent `keepSessionAlive()` starts or extends the session right then. Otherwise a
move just before the end of a session would start a new one.

## The first page waits as well

An app that sets its titles in the browser has the title of its HTML file until it has rendered. With React Router and
`init()` before the router mounts, the page's own title came 6 to 9 ms after `init()`. Sent at once, the first view of
every visit was called "Loading", or whatever the file says.

With a script tag, the SDK is often there before the app is, so a second from `init()` can be too short. While scripts
of the page are still loading, the second begins at `DOMContentLoaded`. Five seconds after `init()` the wait ends in any
case, since a script can hang.

`document.readyState` doesn't say whether `DOMContentLoaded` is still to come. It is `interactive` before and after, and
before is when the app's bundle loads. `performance.timing` does.

The price is small. The first request leaves a second later, and a page that crashes within that second takes its view
with it. With consent, a view in the queue is stored, and would have been sent on the next visit.

## What ends the wait early

| What happens | The waiting view |
| --- | --- |
| the next move | is sent first |
| the page is left, closed or hidden | leaves with the beacon |
| `destroy()`, or page views are switched off | is sent |
| `reset()`, `rotate()` | is sent first, for the visitor and the session before |
| consent is given | is sent first, without identity |
| `track('page_view')` on the same page | gives way to that one |

Sent early, it has the title of that moment, which can still be the old one.

Consent that is withdrawn needs nothing here. The view has no identity until `track()` gives it one, so it goes by the
new state: without identity, or not at all.

Other events don't end the wait. An event in an effect of the new page often comes before the title, so those pages would
have had the wrong title every time. Neither does `identify()`, since the visitor stays the same person.

## Page views sent by hand

Some sites send a page view themselves, right after `init()` or in an effect of every new page. That one is kept and
ours dropped, since it can have properties of its own. It works only while ours waits. When the page starts slowly and
`init()` ran long before such an effect, both count.