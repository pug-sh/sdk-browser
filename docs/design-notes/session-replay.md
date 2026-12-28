# `session-replay.ts` / `src/replay/` — session replay

`session-replay.ts` decides which sessions are recorded. `src/replay/recorder.ts` records them with rrweb
and uploads the result in chunks. Only the first is part of the SDK's own bundle; the recorder is fetched
once there is a session to record.

| module | does |
|---|---|
| `session-replay.ts` | reads the project's settings, picks sessions, starts and stops the recorder |
| `replay/load.ts`, `replay/load-cdn.ts` | fetch the recorder: `import()` for npm, a `<script>` for the CDN |
| `replay/recorder.ts` | runs rrweb, cuts its events into chunks, follows the session |
| `replay/redact.ts` | takes out what rrweb's masking leaves in |
| `replay/encode.ts` | writes the upload message |
| `replay/upload-queue.ts` | uploads in order, retries, gives up |
| `replay/vendor.ts` | the only module that imports rrweb and fflate |

---

## What it takes to be recorded

Three separate yeses: `sessionReplay: true` from the integrator, the project's settings, and the visitor's
`'granted'` consent. The option takes only a literal `true`, because a one-tag install supplies untyped
JSON, where `"false"` is truthy, and recording must never be on by accident.

The gate is `isGranted()`, not `isTracking()`: a recording is filed under a session and a distinct id, and a
cookieless visitor has neither. Withdrawing consent discards what is not uploaded yet, as it does the event
queue. That includes the recordings of earlier sessions, whose last chunks can wait minutes to be sent again:
`stoppedRecorders` keeps hold of them, outside the controller, because an `init()` after `destroy()` makes a
new one. That `init()` can have replay off, so `pug.ts` discards them itself, with or without a controller.
An upload under way is cancelled too, as far as a page can: the server may have it by then, and Chromium sends
a `keepalive` request to its end all the same.

Everything hangs off `track()`. A session is recorded once an event has carried it, and not before: on a page
being recorded, `reset()` and `rotate()` begin one that may never send any. So only an event sets `picked`, the
session to record. `currentSession()` never starts or extends one either: recording must not keep a session
alive that its events let expire.

An event counts for the session it was sent in and no other. The settings and the recorder arrive later, and
with `track('signed_out')` and then `reset()`, the next visitor would be recorded for what the last one did.
`track()` hands over the id that the event carries, because a `reset()` in `beforeSend` comes even before that.

The settings are read for each session, not once for the page. A page can stay open for days, and would go on
recording plain text after the project has chosen to mask it. That is why `maskAllText` comes with the session
and not with the recorder, which goes on from one session to the next. The price is that the input which begins
a session on an open page is not in its recording, since it comes before the settings do.

## Why the share is worked out from the session id

Drawing a random number needs the result stored, or a session's pages and tabs disagree about it. The last
32 bits of a UUIDv7 are random, so comparing them with the share gives every page the same answer with
nothing stored.

A trigger does need storing, and goes on the session record itself (`replayTrigger`). There the session's
other pages and tabs find it, and every teardown that clears the session clears it. It is written only after
the settings have arrived, so it leaves alone what another tab has stored meanwhile: later activity, or a
trigger of its own.

## Why the recorder is a second file on the CDN

It is 35 KB gzipped, against 53 KB for the rest of the SDK, and most visitors are never recorded. A classic
script cannot be split with `import()`, so `build-cdn.mjs` swaps `load.ts` for `load-cdn.ts`, which adds a
`<script>` for the file beside the one it came from. jsDelivr and unpkg also serve `pug.min.js` at the
package's own address, such as `…/npm/@pug-sh/browser@1`, which has no file beside it, so from there the
recorder is fetched by its full path in the package.

The two files share no module state. That is why the recorder imports nothing stateful of the SDK's and is
handed a `ReplayHost` instead: an `import { log }` in it would get its own copy, with debug logging off. The
build fails if the recorder's file holds any other module of ours.

The page's `nonce` and `crossorigin` are passed on. If the page pinned `pug.min.js` with `integrity`, the
recorder is pinned too, to a hash the build puts into `pug.min.js`; without it the pin would vouch for a
script that runs an unpinned one.

It is also pinned when `pug.min.js` was loaded with a relative `src`. A deferred script is requested first and
run later, and markup injected in between can hold a `<base>`, which then leads `script.src`, and the recorder
with it, to someone else's server. The nonce would let that file run, and the hash does not. An absolute `src`
cannot be led astray, so it gets no hash, since checking one across origins needs CORS on the server.

A script counts as the recorder only once it has set `window.__pugReplay`. A server can answer for a file it
lacks with the site's index page, which fires `load` like any other script.

## Why rrweb is bundled into the npm package

As dependencies, rrweb and fflate would bring every consumer 14 packages and 15 MB, recording or not.
`scripts/build-vendor.mjs` bundles them into `dist/replay/vendor.js`, with the licence notice from the top of
`vendor.ts`. It then fails the build if `dist/` imports anything that is not in `dependencies`: a stray
`import … from '@rrweb/types'` works in this repo and breaks the build of every consumer. Both are pinned
exactly, because `redact.ts` depends on the shape of rrweb's events, so an upgrade needs testing.

## Why no protobuf descriptors

The settings are read as JSON with a Connect GET, and `encode.ts` writes the upload field by field. The
messages' descriptors and the runtime behind `toBinary` come to 21 KB gzipped, which the second file would
have to carry again. `encode.test.ts` decodes the result with the generated schema.

---

## What rrweb leaves in

rrweb masks field values, and hides or masks the elements it is told to. Planting a secret in each corner of
a page showed what it lets through, for two reasons.

**It looks for the marker in the wrong places.** It asks `closest()`, which stops at a shadow root, so a
marked web component played back with everything it came to show. It asks the element's own `matches()`, which
is something else on a form with a field of that name, and takes the error for a no. And it asks when an
element is added but not when it changes, so a marker set later did not count.

So `redact.ts` decides by itself. A node is shown, masked or hidden, whichever is strictest for itself and for
what it is shown in, and that leads out through slots, shadow roots and same-origin frames up to the document.
Built-in properties are read off their prototypes, and nothing is remembered from one event to the next. A
node that is not on the page counts as hidden, because nothing says that it may be recorded.

rrweb is still told to mask what is typed into fields, which `redact.ts` relies on, and to block what is marked,
which saves it the work.

**It does not know everything that holds text.** `redact.ts` takes out:

- **the first value of a field the visitor has cleared.** rrweb falls back to the `value` attribute, or a
  `<textarea>`'s own text, unmasked.
- **other traces of what a visitor entered**: `selected` on an `<option>`, the attributes of a mention or an
  image inside an editor, the `value` of a web component, and the copies a page keeps, such as
  `data-replicated-value` around a `<textarea>` that grows with its text. Also the pictures and media in an
  editor, background images included, and `<selectedcontent>`, where a customizable `<select>` copies the
  chosen option.
- **where on a marked region the visitor points or clicks**, which on a keypad says what they enter.
- **a document in a `data:` URL**, and under "mask all text" an SVG image in one, whether in an attribute of
  its own, a `srcset` or a `style`.
- **what nobody sees**: a `<meta>`'s `content`, inline event handlers, a sandboxed iframe's
  `srcdoc`, and JSON in an attribute. Astro, Inertia and Livewire keep a page's state in one, such as
  `data-page='{"user":…}'`.
- **a link's address**, down to what the click tracker would send, using its own rule.
- **URL params that `redactUrlParams` covers**, in attributes and CSS. A URL that the page shows as text is recorded as text. CSS alone reaches an event six ways
  (style attributes, sheets, inserted rules, adopted sheets…), so its URLs are looked for in
  every string of the event.
- **under "mask all text", text in attributes**: `alt`, `title`, `placeholder`, ARIA labels, and what is there
  for scripts, which is `data-*` and whatever a web component is given. Common states are kept, as in
  `data-state="open"`, because the page's CSS asks for them. They are a list, and not any single word, since a
  name or a social security number is one too.

It works on the finished events because rrweb has no option for any of these. `redact.test-d.ts` fails when an
rrweb upgrade adds a kind of change, until somebody has looked at what it holds.

**Large inline files** are replaced with a blank image. They hardly compress, every snapshot repeats them,
and a big one is often the preview of a file the visitor has just picked. Fonts are kept, or icon fonts
would play back as empty boxes.

**Hidden and file inputs and `<noscript>`** are blocked, as `data-pug-no-capture` regions are.

## Chunks

A chunk is cut every ten seconds, after 4 million characters, when the session changes and when the page is
hidden or left. The first snapshot is uploaded at once: nothing plays without it, and a visitor who leaves
within seconds would otherwise leave nothing.

The server takes at most 900 KiB compressed, so a larger chunk is split in two until its parts fit. A single
event over the limit loses its smaller inline files too, and if that is not enough, recording stops for the
page with one warning.

A chunk keeps the distinct id it was started under, so an `identify()` or `reset()` cannot relabel what
happened before it.

## The upload queue

One upload at a time and in order, since the server takes a session's start from the first chunk to arrive.
A chunk stays queued until it is acknowledged; the server overwrites a repeat, so resending is safe.

- A page being left sends what it can as `keepalive` requests, all at once, since nothing of ours runs after
  that. One can then arrive before the chunk ahead of it, or without it. Browsers allow 64 KiB of those in
  flight, and the events' own farewell needs its share, so recordings get 32 KiB. A request counts until it is
  settled, even if an ordinary upload has delivered its chunk meanwhile. It stops at the first chunk that does
  not fit, because later ones cannot play without it. `destroy()` sends the events first, since only a
  recording is sent again when it fails.
- `add` starts the upload in a microtask. Started at once, the last chunk of a page being hidden went out
  twice: once from `add`, and again from the `flush` right after.
- It gives up after ten retries in a row, which takes about five minutes, or once 4 MiB are waiting. A failed
  `keepalive` does not count towards the ten, or a visitor who switches tabs a few times would use them up in
  seconds. It gives up at once on an answer that retrying cannot change, and logs a refusal, such as a spent
  budget, at debug and a fault as a warning.

After giving up, a recorder does nothing more. A new one starts with the next page load, once consent was withdrawn
and given again, or after a session that is not recorded.

## Pausing

A page left open with a ticking clock on it would record all night. After five minutes without input it
pauses, and the next input takes a fresh snapshot in the same stream. Media events do not count as input:
rrweb reports one each time a looping video starts over.

## Keeping failures out of the page

rrweb calls back from the page's own event handlers and from DOM methods it wraps, such as `insertRule`, so
an exception of ours would surface in the page's code. `guarded` turns one into giving up. The other way
round, a `DOMException` that the page's own `insertRule` call caused is passed on, since the page may be
waiting to catch it. It is told by its tag, because one from an iframe is not of this window's class.

When rrweb itself fails, one change is missing, and the later ones build on it. The recorder then takes a new
snapshot, at most once a minute, since a snapshot blocks the page for a moment and the same error can come
with every change. When rrweb fails at the first snapshot, it logs that and returns nothing, and the recorder
gives up, because nothing plays without one.

Some of it cannot be helped from outside rrweb. When its code fails inside a wrapped `insertRule`, the page's
rule is not applied, and an error of the page's own that is not a `DOMException` is swallowed there. A click on
a form with a field named `matches` ends in an uncaught error of rrweb's, which does the page no harm but shows
up in its error tracking.

## Known limits

- With a single tab open, a full page load starts a new session: the old page leaves the
  [tab registry](session.md#the-tab-registry) before the new one looks. Each page of a multi-page site is
  then a recording of its own, and a trigger does not carry over to the next page. In cross-subdomain mode,
  which has no registry, sessions do carry over.
- Consent is withdrawn in one tab. Another that is open goes on recording until it is told as well.
- What is inside a `<canvas>`, a cross-origin iframe or a closed shadow root is not recorded. A marker inside a
  closed shadow root does not cover what is slotted into it.
- What a page copies out of a field into its own text, such as a preview, is recorded as text, unless it is
  marked or all text is masked.
- A recording whose first chunk was lost as the page closed cannot be played, even if later ones arrived.
- "Mask all text" leaves in what a style sheet writes with `content` or draws as an inline SVG, which is how
  many pages do their icons, and attributes of a site's own making that have no hyphen in their name, such as
  `<div user="…">`. A page styled by attribute values that are not on the list of states looks different when
  played back.
- An inline file of more than about 10 MB in a `url(…)` without quotes ends the recording, because a pattern
  of rrweb's fails on it.
- Images, videos and fonts load from their own URLs at playback, so one that needs a login or has expired
  does not show.
- `beforeSend` does not see recordings: its contract is one event with named properties, and a recording has
  none. A path that it masks in `$url` is therefore still in the recording.
