# `events/page_view.ts` and `waiting-view.ts`: page views

What counts as a page, and why the page view of a move is sent a second after it.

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

## Why the view of a move waits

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

`Move` holds what can't wait: the address, the time and the event ID. A page may tidy its address up right after the move,
and when the visitor goes back within the second, the address is already the other page's. The ID is there for the order:
the server sorts events of the same millisecond by ID, and IDs grow with time, so the view comes before an event that is
tracked right after the move.

The visitor and the session are looked up when the view is sent, because the consent can change while it waits. But the
move is what shows that the visitor is there, so with consent `keepSessionAlive()` extends the session right then.
Otherwise the view of a move just before the end of a session would start a new one.

## What ends the wait early

| What happens | The waiting view |
| --- | --- |
| the next move | is sent first |
| the page is closed or hidden | leaves with the beacon |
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

Some sites send a page view themselves at every move, in an effect of the new page. That one is kept and ours dropped,
since it can have properties of its own. It works only while ours waits. The view at `init()` doesn't, so on the first
page both count.
