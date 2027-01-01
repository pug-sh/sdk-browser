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
| `replay/css.ts` | repairs the recorded page's CSS: relative addresses, values that the browser leaves out, `@import`s, and `<link>`s that show another file |
| `replay/encode.ts` | writes the upload message |
| `replay/upload-queue.ts` | uploads in order, retries, gives up |
| `replay/vendor.ts` | the only module that imports rrweb and fflate |

---

## What it takes to be recorded

Three separate yeses: `sessionReplay` from the integrator, the project's settings, and the visitor's
`'granted'` consent. The option takes only a literal `true` or an object with a `maskUrl` function, because a
one-tag install supplies untyped JSON, where `"false"` is truthy, and recording must never be on by accident.

`maskUrl` is no option of its own, because then a version without it would ignore it and record the addresses that it
was to mask. An object is no `true` to such a version, so it records nothing. Nor does this one without the function,
as in `{}` or in JSON, where `"maskUrl"` can only be a string.

The gate is `isGranted()`, not `isTracking()`: a recording is filed under a session and a distinct id, and a
cookieless visitor has neither. Withdrawing consent discards what is not uploaded yet, as it does the event
queue. That includes the recordings of earlier sessions, whose last chunks can wait minutes to be sent again:
`stoppedRecorders` keeps hold of them, outside the controller, because an `init()` after `destroy()` makes a
new one. That `init()` can have replay off, so `pug.ts` discards them itself, with or without a controller.
One that has uploaded everything is dropped when the next is stopped.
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

The event also sets off the session's snapshot, because on a page where nothing moves nothing else would. It does not
while the visitor is away, or a page that sends events on a timer would be recorded with nobody there.

### When only passive events come in

A [passive event](session.md#passive-events) begins no session and keeps none going, so nothing that it does is a visit
to record:

- **No session is running:** the event carries its own id, which is no session's, so `onTrack()` stops right there. The
  settings are not read, and no recorder is loaded. Without that check, each such event would ask for the settings
  again, since they are kept for one session at a time.
- **A session is running:** the event counts like any other. It gets the session recorded if the project's share has
  picked it, and it can be the event that the project starts recordings on, such as `payment_failed`. But the session
  still ends 30 minutes after the last event that isn't passive, and the recording with it. Mostly it has paused long
  before, since that takes five minutes without input.
- **The visitor is back:** moving the mouse begins no session, so nothing is recorded yet. The next event that isn't
  passive begins one, with settings and a recording of its own.

## Why the share is worked out from the session id

Drawing a random number needs the result stored, or a session's pages and tabs disagree about it. The last
32 bits of a UUIDv7 are random, so comparing them with the share gives every page the same answer with
nothing stored.

A trigger does need storing, and goes on the session record itself (`replayTrigger`). There the session's
other pages and tabs find it, and every teardown that clears the session clears it. It is written only after
the settings have arrived, so it leaves alone what another tab has stored meanwhile: later activity, or a
trigger of its own. Where storage is full, it counts on its own page only. It is not written again, since that would
fail too and leave the session's activity time as it was.

## Why the recorder is a second file on the CDN

It is 38 KB gzipped, against 54 KB for the rest of the SDK, and most visitors are never recorded. A classic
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
exactly, because `redact.ts` depends on the shape of rrweb's events, and `css.ts` and `recordReset` on how it works
inside, so an upgrade needs testing.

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
`data-pug-no-capture="mask"` masks, and with any other value the marker hides, so that a typo shows nothing. An SDK
from before the value was read hides the place too.
Built-in properties are read off their prototypes, and nothing is remembered from one event to the next. A
node that is not on the page counts as hidden, because nothing says that it may be recorded.

When a marker is taken off, what changed in there while it was marked is missing, or all of it if it was marked from the
start. So the recorder then takes a new snapshot, at most once a minute, for a page that takes markers off all the time.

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
- **what a script puts into a style sheet in a marked region**, which rrweb reports even when the `<style>` itself is
  marked. A constructed style sheet is left out as long as everything that has adopted it is. rrweb gives its rules only
  once, to the first that adopts it, so `redact.ts` adds them for the first that is recorded.
- **a document in a `data:` URL**, and under "mask all text" an SVG image in one, whether in an attribute of
  its own, a `srcset` or a `style`.
- **what nobody sees**: a `<meta>`'s `content`, a link's `ping`, inline event handlers, a sandboxed iframe's
  `srcdoc`, and a JSON object or list in an attribute. Astro, Inertia and Livewire keep a page's state in one, such as
  `data-page='{"user":…}'`.
- **a link's address**, down to what the click tracker would send, using its own rule.
- **the addresses of pages**, by the integrator's `maskUrl`: the page's own, and those that links, forms, embedded pages
  and a `<link>` such as `rel="canonical"` lead to. They are resolved first, since `maskUrl` is promised a full one, and
  in a masked place they are left out. Not those of files, which would not load. An `<object>` or `<embed>` can hold
  either, and only its `type` tells before it has loaded, so one that does not say is taken for a page. rrweb completes
  every `href`, so outside of drawings each counts, a web component's too. When `maskUrl` fails, the recorder gives up,
  like `beforeSend`, which drops the event: whatever else it did would record an address that should be masked. No other
  recorder is started on the page then: it would take one more snapshot, and likely fail at the same address.
- **the name and password that a page was opened with**, as in `https://name:password@…`. Every address that is
  completed with the page's own would repeat them. [`scrubResolvedUrl`](utils.md#scruburl) takes them out.
- **URL params that `redactUrlParams` covers**, in attributes and CSS. A URL that the page shows as text is recorded
  as text. CSS alone reaches an event six ways (style attributes, sheets, inserted rules, adopted sheets…), so its
  URLs are looked for in every string of the event. They are read without their escapes, as the browser reads them: it
  takes `/a\3f token=…` for `/a?token=…`.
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

## What rrweb misses

A page can also play back wrong because rrweb records too little of it.

**Relative addresses.** rrweb makes most addresses full ones, but not a `poster`, nor those in a constructed style
sheet, in an inserted rule or in a style that a script sets. The dashboard then looks for `/a.png` on its own domain.
`css.ts` puts the base in front, which for a rule in a `<link>`'s sheet is that of its file. Resolving the address
instead would mean undoing its CSS escapes and putting them back. Page text is left alone, and so are `url(#id)`,
which points into the page, and strings that are no address, as in `content`. rrweb itself takes a full address for a
relative one when it has escapes in it, as `CSS.escape()` puts them, which the patch in `patches/` corrects. So it does
for an `href="#id"` in a drawing, which rrweb left alone only on a `<use>`: elsewhere it put the page's address in front,
which no `maskUrl` saw, and a gradient that takes its colors from another played back without any.

**Values set with a variable.** Of `background: var(--photo); background-size: cover`, `cssText` gives
`background-image: ;`. The browser does not look into a value with `var()` or `env()` before it is used, so once a
part of the shorthand is overridden, it cannot say what the others are. Nor can it for a system font, as in
`font: menu; font-size: 15px`. Of 231 style sheets with `var()` that we looked at, 22 lost something this way, most
often a border.

`css.ts` takes such rules from the source, which is the text of the `<style>` or the file of the `<link>`:

- The browser splits the source into rules. Where a block has a `var()` or the like, its declarations are renamed to
  custom properties first, because those are read out as they were written.
- A rule is replaced only if the browser reads out the same for the page's rule and the one in the source. One that
  a script has changed stays as it is.
- If anything is missing, the file is fetched after the snapshot, usually from the browser's cache, and the style
  sheet is then sent again, whole. Sending only the rules would be smaller, but they are found by their position, and
  that differs between browsers: Firefox keeps a rule for `::-moz-range-thumb`, for one, and Chrome drops it.
- So are the files it imports, if anything is missing from them. It is sent again once, when all are there. If one were
  sent for each, a dozen imports would upload it a dozen times.
- A file that a script may not read is not fetched, nor is a `blob:`, which the page can have revoked: the browser
  could log an error. A name and password are taken out of the address, because `fetch` refuses one that has them.
- The player makes a `<link>` anew from its attributes in the snapshot, so its `media` goes along, which many pages
  switch from `print` to `all`. It would leave a `<style>` empty, so that one is sent as a change of its text.

**Style sheets that import others.** rrweb puts the rules of an imported file where its `@import` was. `css.ts` makes
up for what that changes, by reading out the style sheet again. It first compares what rrweb wrote for the `@import`s,
since that is right for most, such as a web font's. To read out 10,000 rules again took 100 ms.

- The rules lose the condition they were imported under, such as `print` or `layer(base)`, so they are put into an
  `@media`, `@supports` or `@layer` that says the same.
- An `@import` of a file that a script may not read stays one, for the player to load. It is moved ahead of all rules,
  because it does not count after one, except for an `@layer a, b;` at the start, which sets the order of the layers.
  Nor does it count inside an `@media`, so when the file that holds it has a condition itself, that file is left to
  the player too.
- rrweb fails on a style sheet while a file that it imports is still loading. A snapshot then has the text of the
  `<style>`, but one that a script adds is recorded empty. `readStyle` has it read out after all. Firefox has no sheet
  to read yet, so there the text is recorded.

**A `<link>` that shows another file.** rrweb looks for the CSS of a `<link>` by its `href`. That names another file
while the `<link>` is loading it, and, when it is relative, once `pushState` has led into another folder. Of two with
the same address, a preload is given the CSS that only the other shows. In a snapshot, `redact.ts` then records what
the `<link>` itself shows. rrweb also never looks again at one that had loaded by the snapshot, so a page that
switches its theme with `href` or `disabled` would be replayed in the old one. After a change to its attributes,
`followLink` in `css.ts` looks whether it has another sheet:

- It asks the `<link>` instead of waiting for a `load` event, which Chrome 131 does not send for a second file, though
  151 does. It asks less and less often, for 51 seconds. Each change starts that over, so of several within 100 ms only
  the last is read out.
- While the new file loads, Chrome and WebKit still give the old sheet and Firefox gives none, which is also what the
  visitor sees. The replay does the same.
- A file that a script may not read is recorded as an `@import` of it, for the player to load.
- When the `<link>` shows nothing, a blank is recorded. For an empty text the player would make a `<link>` again, and
  load the file it knows from before.
- The `title` is taken off. Of the style sheets that have one, a browser shows only the first and those with the same,
  so the player would leave out the one that the page has switched to.

**Style sheets added with `push()`.** rrweb sees when a page assigns `document.adoptedStyleSheets`, unless to an
empty list, but not when it changes the list that is there. The recorder compares the list after every event, and
assigns it to itself when it has changed. A new snapshot would do as well, but blocks the page for longer.

**Web components that are moved.** The player makes a moved element anew. rrweb reports the constructed style sheets of a
web component only when it is new to the page, so one that was moved would be played back without them. The recorder then
assigns the list to itself, which rrweb reports.

**Form resets.** A reset changes the fields without an `input` or a `change` event. rrweb also looks at a field
again when a script sets its value, and `recordReset` sets that off for each field without changing it. A
`<select>` is left out: its masked value matches none of its options, so it would turn blank.

**Radio buttons of the same name in two forms.** When one is ticked, rrweb reports all others of that name as
unticked, though only those in its own form are, and does not report them again once that is true. So the recorder keeps
the report of one that is still ticked, and sends it when it has come true.

**Fields that are empty or not ticked any more.** For those, a snapshot of rrweb's says what the page's HTML does.
`redact.ts` takes out `checked`, and masks `value` to the length that the field has now.

**Text edited in a `<style>` in the `<head>`.** rrweb's `slimDOMOptions: 'all'` leaves out white space there, and
takes the text of a `<style>`, which it keeps elsewhere, for that. So the recorder switches on all but that option.

## Chunks

A chunk is cut every ten seconds, after 4 million characters, when the session changes and when the page is
hidden or left. The first snapshot is uploaded at once: nothing plays without it, and a visitor who leaves
within seconds would otherwise leave nothing.

A style sheet that is sent again gets a chunk of its own, which the queue can pass over when the page is left. The rage
and dead clicks to count wait for the next chunk, as this one can get lost.

The server takes at most 900 KiB compressed, so a larger chunk is split in two until its parts fit. A single
event over the limit loses its smaller inline files too, and if that is not enough, recording stops for the
page with one warning. A style sheet that is sent again is only left out.

A chunk keeps the distinct id it was started under, so an `identify()` or `reset()` cannot relabel what
happened before it.

## The upload queue

One upload at a time and in order, since the server takes a session's start from the first chunk to arrive.
A chunk stays queued until it is acknowledged; the server overwrites a repeat, so resending is safe.

- A page being left sends what it can as `keepalive` requests, all at once, since nothing of ours runs after
  that. One can then arrive before the chunk ahead of it, or without it. Browsers allow 64 KiB of those in
  flight, and the events' own farewell needs its share, so recordings get 32 KiB. All recorders of the page share it,
  since one stopped a moment ago can still be sending. A request counts until it is settled, even if an ordinary
  upload has delivered its chunk meanwhile. It stops at the first chunk that does
  not fit, because later ones cannot play without it. They can without a style sheet that is sent again, so that is
  left to its ordinary upload, and takes no room from what the visitor did last. `destroy()` sends the events first,
  since only a recording is sent again when it fails.
- `add` starts the upload in a microtask. Started at once, the last chunk of a page being hidden went out
  twice: once from `add`, and again from the `flush` right after.
- It gives up after ten retries in a row, which takes about five minutes, or once 4 MiB are waiting. A failed
  `keepalive` does not count towards the ten, or a visitor who switches tabs a few times would use them up in
  seconds. It gives up at once on an answer that retrying cannot change, and logs a refusal, such as a spent
  budget, at debug and a fault as a warning.

After giving up, a recorder does nothing more. A new one starts with the next page load, once consent was withdrawn
and given again, or after a session that is not recorded. After a failure of `maskUrl`, only the first of these counts.
What an earlier session has recorded on the page is still uploaded then, since `maskUrl` worked for it.

## Pausing

A page left open with a ticking clock on it would record all night. After five minutes without input it
pauses, and the next input takes a fresh snapshot in the same stream. Media events do not count as input:
rrweb reports one each time a looping video starts over.

## Letting go of the page

A tab can stay open for days after its last recording, so a stopped recorder keeps nothing of the page. rrweb would,
even once it is stopped: every element in `record.mirror`, and the last snapshot in the event that it emitted. So the
one is emptied, and the other is taken out of the event once it is written as JSON. What is left is small, except on
the CDN, where each `init()` loads the recorder's file again, with a state of its own. That is why the controller
does not keep recorders that have uploaded everything.

## Keeping failures out of the page

rrweb calls back from the page's own event handlers and from DOM methods it wraps, such as `insertRule`, so
an exception of ours would surface in the page's code. `guarded` turns one into giving up. The other way
round, a `DOMException` that the page's own `insertRule` call caused is passed on, since the page may be
waiting to catch it. It is told by its tag, because one from an iframe is not of this window's class.

When rrweb itself fails, one change is missing, and the later ones build on it. The recorder then takes a new
snapshot, at most once a minute, since a snapshot blocks the page for a moment and the same error can come
with every change. When rrweb fails at the first snapshot, it logs that and returns nothing, and the recorder
gives up, because nothing plays without one.

rrweb leaves some of its callbacks out of this. The patch in `patches/` wraps them too:

- the listeners for clicks, focus and touches. Their first step is to call `matches()` on the element, which is
  something else on a form with a field of that name or a web component with such a property. Each click ended in an
  uncaught error in the page's error tracking.
- what reads a frame or a style sheet once it has loaded, and what watches a new shadow root. A new snapshot would have
  rrweb read these again and fail again, once a minute for as long as the page is open, so none is taken. A frame that
  cannot be read is left out, and the rest of the page is recorded on.

It also keeps our error handler after a stop, because scrolling and mouse moves can still have a delayed call waiting
then.

Some of it still cannot be helped from outside rrweb. When its code fails inside a wrapped `insertRule`, the page's
rule is not applied, and an error of the page's own that is not a `DOMException` is swallowed there. A web component
whose own `tagName`, `attributes` or `childNodes` is not what every element has ends the recording, unless it is in a
frame.

## Known limits

- On each page a recording begins with an event, once the settings and the recorder have loaded: with the page's first
  event if the session is in the project's share or was triggered before, and otherwise with the one that triggers it.
  What happens until then is not in the recording, and that includes the click behind the trigger. The first event is
  often the page view, which [waits for its title](page-view.md#the-first-page-waits-as-well): a second, or up to five
  while the page loads.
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
- A value set with a variable stays lost where there is no source to take it from: in the rules that styled-components
  and Emotion, in production, have inserted before a snapshot, in constructed style sheets, and in a `style` that a
  script sets part by part. So it does for a `<link>` whose file the page's Content Security Policy does not let
  scripts fetch.
- A style sheet pushed to the list of a shadow root or an iframe is recorded only once the page assigns that list, or
  with the next snapshot. When the page empties that list, only the next snapshot shows it.
- A style sheet that a script switches off with `sheet.disabled`, or a `<style>` with `disabled`, is still shown,
  because no attribute changes. For a `<link>`, `disabled` is one, but not while its file is still loading.
- An `@import` that is left to the player comes ahead of the files imported before it, so where its rules and theirs
  differ, theirs count.
- A relative address leads to the wrong place in a snapshot taken after `pushState` has led into another folder, except
  in the file of a `<link>`. The browser went by the path at the time it read the address, which nothing tells us.
- An address in an attribute of an SVG such as `mask="url(…)"`, or in the `background` of a `<tr>`, stays relative.
- An iframe with a `srcdoc` that is added while recording can play back empty.
- A form reset inside a shadow root is not replayed, because its `reset` event stays in there.
- When a replay is skipped ahead, rrweb's player can lose a change to a constructed style sheet, or to a radio
  button in an iframe or in a form that was added while recording. Played through, it shows both.
- An inline file of more than about 10 MB in a `url(…)` without quotes ends the recording, because a pattern
  of rrweb's fails on it.
- Images, videos and fonts load from their own URLs at playback, so one that needs a login or has expired
  does not show.
- `beforeSend` does not see recordings: its contract is one event with named properties, and a recording has
  none. A path that it masks in `$url` is therefore still in the recording, unless `maskUrl` masks it too.
- The address of a file that is relative to the page's path is completed with that path, which `maskUrl` does not see.
