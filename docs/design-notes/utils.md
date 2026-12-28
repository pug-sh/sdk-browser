# `utils.ts` — shared primitives

**`utils.ts` deliberately imports nothing.** Adding `import { log }` broke every suite that
`vi.mock`s `./logger.js`, since the hoisted factory then runs before its own spies are initialized.
That constraint explains several placement decisions below.

---

## <a id="envelope"></a>The retention envelope

`encodeStored(value, expiresAt)` / `decodeStored(raw)` produce and parse
`<absolute expiry epoch ms>|<value>`.

### Why it lives here and not in `persistence.ts`

`persistence.ts` owns the *layering*, so the codec belongs there on responsibility grounds — but the
storage-asserting suites each hand-rolled the format, and importing the codec from `persistence.ts`
drags `logger.js` into them and trips the hoisting trap above. `storage-envelope.test-utils.ts` wraps
it for those suites.

### The `StoredEnvelope` brand

`encodeStored` returns `string & { __envelope }`, which `CookieLayer.set` requires. Enveloped and bare
values are otherwise the same `string`, and a bare value written through the cookie layer reads as
undecodable and is deleted by the store's next `getItem`. The brand makes that seam a compile error
(pinned in `cross-subdomain-types.test-d.ts`).

**Reads stay unbranded**: what comes off the device is not trustworthy enough to carry it.

### The non-finite clamp

`encodeStored` clamps a non-finite `expiresAt` to 0, so the brand cannot outrun the decoder: `NaN|v`
and `Infinity|v` were branded yet rejected by `decodeStored`, which `readItem` then reads as a
*pre-envelope* value — so `getItemOrLegacy` would have adopted a corrupt write as a recorded consent
choice.

Unreachable today (`setItem`'s `Math.min` has finite operands by construction), which is why it is
pinned rather than annotated as impossible. **0 rather than a throw** because this module imports
nothing (no logger) and its callers promise not to throw; an already-expired stamp is dropped on the
next read, whereas the unsafe direction would be never expiring.

---

## <a id="scruburl"></a>`scrubUrl` / `configureUrlRedaction`

Replaces the values of known-sensitive query **and fragment** params (`token`, `code`, `email`,
`password` and the rest of the README's table) with `redacted`. Applied to `$url`, `$referrer` and the
query `$utm*` is read from in `toEvent`, and to `form.action` in `form.ts`, **before** `beforeSend` runs,
so the hook adds masking rather than being the only thing between a reset token and the backend.

### Why the fragment matters on its own

An OAuth implicit-flow `#access_token=...` is never sent to a server **except** through analytics, since
it is part of `location.href`.

### Why it scans the string instead of parsing it

It used to hand the query to `URLSearchParams`, which splits at a raw `&` and nowhere else. A token
that any other delimiter introduced became part of a harmless param's value and was sent:

| URL | what `URLSearchParams` saw |
|---|---|
| `#access_token=T&state=/orders?page=2` | `page`: only the text after the first `?` was parsed |
| `#/welcome?x=1#access_token=T` | `x` |
| `?lang=en?token=T` | `lang` |
| `?id=7&amp;token=T` | `amp;token` |
| `#/reset;token=T` | `/reset;token` |
| `/login?next=%2Finvite%3Ftoken%3DT` | `next` |

So `DELIMITER` lists everything a param can start after, raw or percent-encoded any number of times. A
URL inside another param's value is encoded once for each URL around it, so matching the encoded forms
reads it at any depth without decoding and re-encoding.

A URL can also be encoded into the path, as in `/go/https%3A%2F%2Fx.com%2Finvite%3Ftoken%3DT`, so the scan
starts at an encoded `?` or `#` too. That stretch stops at the page's own query. If it ran on,
`/go/%2Fa%3Ftoken%3DT?lang=en` would lose its `lang` with the token.

This also made the parse-and-reserialize path and its string-level fallback one path. A `form.action`
the browser cannot parse comes back as raw attribute text, template bugs and live reset tokens included,
and it is now read like any other URL. Nothing but the redacted values changes, so a redacted `$url` can
be compared with server logs byte for byte.

A slash is a delimiter, never a sign that the fragment is a route. A guard that read it that way
disabled redaction for `#access_token=...&state=/dashboard`, the ordinary shape of an OIDC callback.

### Where a redacted value ends

Only at an `&`, and only one encoded no more often than the param's own `=`:

- `token=a/b;c?d` is dropped whole. Any of those can be in a token, so stopping at one would send the
  rest. In a URL that joins its params with `;`, the ones after a redacted one go too.
- `password=a%26b` is dropped whole: that `&` belongs to the value. In
  `next=%2Fa%3Ftoken%3DT%26page%3D2` the same `%26` ends it, because the `=` is encoded as often.

The scan keeps looking for sensitive names inside a value it is dropping. In
`next=%2Fa%3Ftoken%3DA?code=B%26C`, `token` ends at the `%26` but `code`, which started inside it, does
not. Without that, `C` was sent. A fuzz run against the old implementation found it.

### Which names match

A name is reduced to its letters, so `resetToken`, `reset-token`, `resettoken` and `user[token]` need no
entries of their own. The old rule was an exact name or a `_token` suffix, and missed all four.

Most names match at the end of a longer one, as in `payment_intent_client_secret`. Tried on 18,700 param
names from the source of other analytics tools, Keycloak and our own repos, this caught everything the old
rule did. Test data aside, what it added was nearly all credentials, identifiers and page tokens such as
`nextToken`. The exceptions:

- `password` and `secret` match anywhere: `password_confirmation` holds the password again.
- `token` does not, because `token_type` and `max_tokens` say nothing private. `token_hash` (Supabase) and
  `token_hint` (the ID token in an OIDC logout's `id_token_hint`) are listed instead.
- `code` and `auth` match only as the whole name, because of `promo_code`, `country_code` and
  `require_auth`. `oobCode` (Firebase) is listed.
- `ticket` (CAS) is left out: `ticket_id` and `ticket` are ordinary params on support and event sites.
- `passwordless`, `secretary` and `microphone` are ordinary words with a listed name in them, and are passed
  over. `passwordless_token` still ends in `token`.
- `issn`, a journal's number, ends in `ssn` and is passed over, but only as a word of its own: `e-issn`,
  `eissn`, `journalIssn`. It used to be cut out wherever it came up, so `apissn`, which is `api_ssn`, was
  sent. A run-together `journalissn` is redacted for the same reason.

A name can hold a delimiter itself, as `api%2Fkey` does, so these rules are tried on the whole name and on
the part after its last delimiter. In a route (`#/reset;token=`) or after a `;` only that part is the name.
A whole name that starts with a `/` is a route, and one is never read across a `;`, which is why
`#/reset-password;step=2` and `?password;step=2` keep their `step`.

In a query only the whole name counts, unless a `/` comes first (`?/reset/token=`), so `promo%2Fcode` is not
`code`, and a listed `id` is not `user%2Fid`. v0.1.14 redacted both. A fragment can be a route, so `#user/id=`
is read as `id` too.

A *replacement* list is exact-match by name, still case-insensitive, being the integrator's own
statement. It is looked for in all the same places, and its names can hold a delimiter too: the text before
the `=` only has to end in one, after a delimiter (a `/` only where it can be a route's), so `Order #` and
`d[/data/phone]` are found. A name with an `=` in it is found in the page's own params, but not inside
another param's value. Each name is kept both decoded and as written, so `user%5Bid%5D` is `user[id]`, and a
literal `%74oken` is still found.

A space and a `+` count as one character. The `+` that stands for a space is encoded again inside another
param's value, so a listed `Order ID` is `Order%2BID` in `next=%2Fcb%3FOrder%2BID%3D7`.

### How far back a name is looked for

To the last raw `=` for a raw param, and to the last `=` of any kind for an encoded one. Going back to the raw
one for both would find a name with an `=` in a nested URL too, but it reads the whole nested query again for
each of its params: a link of 64,000 characters took 1.4 s instead of 16 ms.

### What it does not see

The path's own params (`/reset;token=...`), and anything inside a JSON or base64 value.

### Non-string input passes through untouched

`form.action` is element-typed when a form control is named `action` (named-property shadowing on
`HTMLFormElement`), so the leading `typeof` check is what keeps the never-throws promise. Nothing after it
can throw: names are decoded with `URLSearchParams` because `decodeURIComponent` throws on a malformed
escape.

### `redactUrlParams: []` warns

An empty list is truthy and matches nothing, so `[]` disabled redaction exactly like `false` but
silently — which `userList.filter(...)` coming up empty reaches without anyone meaning to. It warns and
falls back to the default list. So does a list of blank names, which `''.split(',')` gives.

Validation lives in `pug.ts` because of this module's no-imports rule.

---

## <a id="storage-probe"></a>`isStorageAvailable()`

Writes a **per-call token** under a **per-call key**, **reads it back**, then removes it (best-effort,
in a `finally`).

- The **read-back** catches a Storage shim or extension proxy that no-ops `setItem` without throwing.
- The per-call **key** stops two tabs probing a shared name concurrently from clobbering each other and
  both downgrading a working store to memory-only.
- The per-call **token** stops residue reading back as this run's own write.

### Residue is bounded by `strandedProbeKey`, not by the sweep

On a store whose `removeItem` never lands, a fresh key per probe strands a new one every call (~2–3 per
`init()`), accumulating across visits, outside the retention envelope and every teardown — and **the
sweep cannot reclaim any of them**, since it removes through that same failing `removeItem`.

So the key this tab already stranded is reused until a removal lands: one key, overwritten in place.
Reuse cannot collide across tabs, since each minted its own key before stranding it.

The sweep is the complementary half: it reclaims keys an *earlier* failure stranded once the store
recovers, taking only demonstrably stale ones (judged from the timestamp each key carries) so another
tab's in-flight probe is never touched.

### Only the write is verified

A removal that no-ops is narrower (values still persist) and `PersistentStore.removeItem` checks that
one per call, so failing the whole layer on it would cost the default install its session and anonymous
ID on every load.

---

## `getSafeElementText(el, maxLength)`

The element's **direct child text nodes only**, whitespace-collapsed and truncated (trailing whitespace
the cut exposes is dropped). Returns `''` when capture is suppressed or the text is user input — a
`<textarea>`, or anything under a `contenteditable` ancestor.

### It replaced `innerText`, which returned the whole subtree

A click target is often a wrapper rather than the leaf under the pointer, so clicking a card sent every
name, email and total it wrapped — and a `data-pug-no-capture` marker on the sensitive leaf never ran,
because the read happened at the ancestor.

**The old tests could not see this**: jsdom does not implement `innerText`, so they stubbed it with
`Object.defineProperty` and asserted against a fake with no subtree semantics at all.

### The `contenteditable` check resolves inheritance

`closest('[contenteditable]')`, honoring a nested `contenteditable="false"` island. Reading the
attribute off the click target alone caught only a bare `<div contenteditable>text</div>` and missed
every real editor, which puts the attribute on a root while the pointer lands on the `<p>`/`<span>`
holding the typed text — **so a draft shipped as `click.text`.**

Deliberately not `HTMLElement.isContentEditable`, which resolves inheritance natively but is
`undefined` in jsdom, making any guard built on it untestable here.

---

## <a id="control-label"></a>`getSafeLabel(el, maxLength)`

What the link, button or other control at or around the clicked element is called. `text` is the
clicked element's own, so it is empty for an icon, a logo, and the padding of a button that wraps its
text in a `<span>`.

### Why it is not the full accessible name

A screen reader names a control without an `aria-label` by all the text inside it. For a link around a
card, that is a customer's name, email and total: what `getSafeElementText` stopped sending. So nested
text counts only when it is in one piece, which a click on the element that holds it sends anyway.
`<p>Jane Doe<br>Order 8817</p>` is two pieces in one element, so any element between two texts splits
them, even one that is not read.

Two things a screen reader does are left out. `aria-labelledby` is not followed. CSS is not asked
either, so text hidden by a class counts: a link with one text for phones and another for desktops has
two, and sends none.

### Why a field has none

On a button, the label can be the visitor's answer. A dropdown built from a `<button>` shows what was
picked, and a row that ticks a box is called what the box is. The tag does not tell these from other
buttons, so `FIELD` goes by role. It is looked for from the clicked element upward, so a click on a
dropdown inside a link does not fall through to the link.

Two kinds of answer have no role to go by:

- **The button that removes a choice.** In react-select 5 and MUI 5's Autocomplete it is called
  "Remove Diabetes" or just "Diabetes", and sits beside the `role="combobox"` input. `isInDropdown`
  looks two levels up, which is where both put that input. The cost is the label of any other button
  that close to one, such as the microphone in a search box. A link or a `type="submit"` button keeps
  its label.
- **A date, which can be a birthday.** A day in react-datepicker is a `<div role="button"
  aria-label="Choose Wednesday, March 4th, 1987">` with no grid around it, and the button that opens a
  picker shows the date picked. Only the words tell, so `PERSONAL` reads them, and looks for email
  addresses and phone and card numbers too. It would rather send none, so "Q4 2026 results" has no
  label either. It knows the digits 0 to 9 only.

What is left looks like any other button: one that shows the name of the chosen file, one that removes
a tag the visitor typed, one that shows what was picked in its menu. README asks integrators to mark
those.

### Why a marker inside a control leaves its label out

An integrator who marked the `<span>Jane Doe</span>` in an account button could not know that the
button's `aria-label="Account: Jane Doe"` would be read one day. `querySelector` does not look into a
web component, so a marker in its shadow root counts only for a click that goes through it.

### Why a contact link has none

`getSafeLinkTarget` sends `tel:redacted` so that calls can be counted without recording whom they
reach, and the text of such a link is usually the number. The test is whether `href` ends in
`redacted`, so a link to a page whose own path ends in that word has no label either. A menu item
around such a link does not read it: `UNREAD` leaves out every control inside another.

---

## `safeStringify(value)`

`JSON.stringify` for log interpolation of untrusted values, falling back to `String()` (and to a literal
placeholder if even that throws).

The validators interpolate the very values they reject, and those (bigint, circular refs, a throwing
`toJSON`) are exactly what makes `JSON.stringify` itself throw — out of `createTrackingConsent` (the one
factory `init()` calls unguarded) and out of `set()`, which the public `setTrackingConsent` reaches.

`JSON.stringify`'s `undefined` results (undefined itself, functions, symbols) fall through to `String()`
rather than interpolating as the literal text "undefined" of a missing value.

---

## <a id="automation"></a>`isAutomatedBrowser()`

The browser half of the three bot signals in the backend's
[`docs/architecture/bot-detection.md`](https://github.com/pug-sh/pug/blob/main/docs/architecture/bot-detection.md).
The other two are server-side and *tag* rather than drop: a crawler user-agent list, and datacenter
ASNs. This one can drop, and `init()` is where it fires — but only when
`excludeAutomatedBrowsers` asks it to.

### Why tracking is the default

The platform's rule everywhere else is **tag, never drop**: the server marks bot traffic and every
query decides for itself via `include_bots`. A client-side drop is the one place that rule could be
broken, and breaking it silently is worse than the traffic it removes — an integrator whose e2e
suite asserts "the SDK sent a `page_view`" would watch it stop working on a patch upgrade, with a
console line as the only explanation.

So the default matches the rest of the platform, and the drop is opt-in.

### What the opt-in actually buys

Cost. A tagged event is still stored and still counted in the project's metered
`uniqExact(event_id)`; an e2e suite that runs on every deploy inflates the integrator's own bill.
Not sending is the only version of that which costs nothing, and `excludeAutomatedBrowsers: true` is
how someone who cares buys it.

### What this actually catches that the server does not

User agents below are the shapes these tools emit; the `server signal 1` column is what the
backend's crawler list does with them. Re-check both against the backend before trusting the
conclusion — nothing in this repo can:

| scenario | user agent | `navigator.webdriver` | server signal 1 |
|---|---|---|---|
| Chrome `--headless` (new headless, no driver) | `…HeadlessChrome/151.0.0.0…` | false | matches |
| Playwright `headless: true` | `…HeadlessChrome/151.0.7922.34…` | true | matches |
| Playwright `headless: false` | `…Chrome/151.0.0.0…` | **true** | **no match** |

So **headless is already covered server-side.** Chrome's new headless mode (`--headless`, the only
one left since 132) still ships the `HeadlessChrome` token, and the crawler list matches it.

The row that earns this signal is the last one: **headed** automation. A `--headed` Playwright run,
Selenium driving a visible Chrome, `puppeteer.launch({ headless: false })` — an ordinary Chrome UA,
and on a developer's laptop a residential IP, so the ASN check misses it too. `navigator.webdriver`
is the only one of the three signals that sees it.

The UA and brand-list branches here are therefore belt-and-braces rather than the point. They are
kept because they close the case where a driver rewrites one identifier and forgets the other —
`chrome-headless-shell` puts `HeadlessChrome` in the brand list, where full Chrome headless does not
— and because removing both saves 36 B gzip off the CDN bundle (measured: 48,437 → 48,401 B).

### Why each signal gets its own `try`

The three reads started life inside one `try`. That made the belt-and-braces claim above false: a
throwing `navigator.webdriver` getter returned `false` without ever reaching the UA check, so a
headless browser that also hid the flag went undetected — and so did one whose `userAgentData`
carried a brand entry with no `brand` string, since the `TypeError` from `.includes` escaped
`.some()` into the same shared `catch`. Each signal is now probed on its own, and `brand` is
type-guarded rather than trusted. Fail-open is per signal, which is the only version of it that
leaves three signals worth having.

### The caveat worth knowing

Under the default, the headed-automation row reaches ClickHouse **untagged**: no server signal saw
it, so no `include_bots: false` query excludes it either. The SDK cannot close that by tagging —
`$bot`/`$bot_reason` are server-only auto-properties and a client-sent value is stripped before
enrichment. Covering it without dropping would need a server change to accept a client-asserted
hint.

### Why a stealth driver is out of scope

A driver that hides the flag is not caught here, deliberately. That is the server signals' problem,
and they are the ones an adversary cannot edit.

### Why it fails open

Every read is inside one `try`, returning **false** — a real visitor. A privacy extension shadowing
`navigator` with a throwing getter is a live population; silencing their analytics to catch a bot
that is not there is the wrong trade in both directions.
