export const DEVICE_ID_KEY = 'pug_device_id'

/** Prefixes of the ids the server derives itself: Identify refuses them, ingest drops events carrying one. */
const RESERVED_DISTINCT_ID_PREFIXES = ['cookieless-', 'crawler-'] as const

export const reservedPrefixOf = (id: string): string | undefined =>
  RESERVED_DISTINCT_ID_PREFIXES.find(prefix => id.startsWith(prefix))

/** Default backend base URL used when `init()` is called without an explicit `endpoint`. */
export const DEFAULT_ENDPOINT = 'https://api.pugs.dev'

export const makeStorageKey = (projectId: string, name: string): string => `__pug_${projectId}_${name}__`

export const SECONDS_PER_DAY = 24 * 60 * 60

/**
 * Default retention for values persisted through the `PersistentStore`; override with
 * `init({ maxAgeDays })`. Not everything on the device: the batch queue, the tab registry and
 * `pug_device_id` stay on raw localStorage outside the store: the `maxAgeDays` JSDoc in `pug.ts`
 * names all three and why.
 */
export const DEFAULT_MAX_AGE_DAYS = 365

/**
 * An enveloped stored string, as opposed to a bare value. The brand keeps the two apart where
 * persistence meets cookies: `CookieLayer.set()` and the store's localStorage write accept only
 * enveloped strings, because a bare value written through either reads as undecodable and is
 * deleted by the store's next `getItem`: silent identity loss with no compile error. Reads stay
 * unbranded (`string`): what comes back off the device is not trustworthy enough to carry the brand.
 */
export type StoredEnvelope = string & { readonly __envelope: true }

/**
 * Wraps a value in the retention envelope every persisted value carries:
 * `<expiry epoch ms>|<value>`. The deadline is stamped once, at the first write, so refreshing a
 * value cannot extend how long it is kept: localStorage has no expiry of its own, so without this
 * the default install kept identity forever.
 *
 * The codec lives in this import-free module rather than in `persistence.ts`, which owns the
 * layering: the suites that assert against raw storage need to spell the format, and importing it
 * from there would drag `logger.js` into each of them, where a `vi.mock` factory is hoisted above
 * its own spies.
 */
export const encodeStored = (value: string, expiresAt: number): StoredEnvelope =>
  // Clamped so the brand cannot outrun the decoder. A non-finite deadline stamps `NaN|v` or
  // `Infinity|v`, branded and rejected by decodeStored, which readItem then reads as a
  // *pre-envelope* value, so getItemOrLegacy would hand a corrupt write back as a recorded consent
  // choice. 0 rather than a throw or a silent skip: this module imports nothing (no logger), the
  // callers promise not to throw, and an already-expired stamp is dropped on the next read, which
  // is what the undecodable value did anyway. The unsafe direction would be never expiring.
  `${Number.isFinite(expiresAt) ? expiresAt : 0}|${value}` as StoredEnvelope

/** Unwraps `encodeStored`'s envelope; null for a bare pre-envelope value or a malformed one. */
export const decodeStored = (raw: string | null): { value: string; expiresAt: number } | null => {
  if (raw === null) {
    return null
  }
  // A bare value from an older build has no separator and reads as absent: the pre-1.0 migration.
  const separator = raw.indexOf('|')
  if (separator <= 0) {
    return null
  }
  const expiresAt = Number(raw.slice(0, separator))
  return Number.isFinite(expiresAt) ? { value: raw.slice(separator + 1), expiresAt } : null
}

/**
 * Names of the params whose values are redacted out of captured URLs by default: credentials and direct
 * identifiers that ride reset links, magic links and OAuth callbacks. Without this, PII reaches
 * analytics because of how a URL was built, not because anyone decided to collect it.
 *
 * Tested on a name's letters alone, so resetToken and reset-token are one spelling, and user[token] ends in `token`.
 * passwordless, secretary and microphone are passed over, without lookbehind, which Safari before 16.4 can't compile.
 */
const REDACTED_NAME =
  /passw(?:or)?d(?!less)|secret(?!ar[iy])|(?:token(?:hash|hint)?|pwd|otp(?:code)?|jwt|apikey|sig(?:nature)?|email(?:address)?)$|^(?!.*microphone$).*phone(?:number)?$/

// Only as the whole name: promo_code and require_auth hold no credential.
const REDACTED_WHOLE_NAME = /^(?:auth(?:orization)?|(?:oob)?code)$/

// A journal's number ends in ssn too. Only as a word of its own, because an apissn is an api_ssn.
const ISSN = /(?:^|[^a-zA-Z]|[a-z](?=[A-Z]))[eEpP]?(?:[iI]ssn|ISSN)[^a-zA-Z]*$/

// What a param's name comes after. A `/` counts only in what can be a route, after a `#`, `;`, `=` or `?/`. Elsewhere
// it is part of the name, so promo%2Fcode is not a `code`.
const BEFORE_NAME = '(?:[?&]|(?:[?&]/|[#;=])(?:[^?&#;=]*/)?)'
const ENDS_BEFORE_NAME = new RegExp(`${BEFORE_NAME}$`)

// The end of the text before a param's `=`. Both are tried, because `#api/key` can be a param named api/key or a
// route with a param named key.
const FULL_NAME = /[?&#](?!\/)([^?&#;=]*)$/
const LAST_PART = new RegExp(`${BEFORE_NAME}([^?&#;/=]*)$`)

const REDACTED = 'redacted'

// undefined is the default list, and false disables redaction entirely.
let redactedParams: readonly string[] | false | undefined

/**
 * Wired from `init({ redactUrlParams })`: `undefined` restores the default list, `false` disables
 * redaction, an array replaces the list. `init()` validates the untrusted value first (this module
 * stays free of imports so test suites can mock the logger).
 */
export const configureUrlRedaction = (params?: readonly string[] | false): void => {
  // Re-defends what init() already validated: this module must never throw, and a one-tag install
  // can reach init() with anything. An empty array falls back to the default list too: it is
  // truthy and matches nothing, so [] would disable redaction exactly like `false` but
  // silently. init() owns the warning for that case; this module imports nothing and cannot log.
  redactedParams =
    params === false
      ? false
      : !Array.isArray(params) || params.length === 0
        ? undefined
        : // As written too: a listed name can hold a literal `%74`.
          params.flatMap(p => [String(p), decode(String(p))]).map(name => name.toLowerCase())
}

// Not decodeURIComponent, which throws on a malformed escape. A `+` and a space are one character here, because
// the `+` for a space is `%2B` inside another param's value.
const decode = (text: string): string =>
  (new URLSearchParams(`=${text.replace(/%(?:25)+/g, '%').replace(/&/g, '%26')}`).get('') ?? '').replace(/\+/g, ' ')

/**
 * Whether `text`, everything since the last `=`, ends in a name to redact. A replacement list is the integrator's
 * exact statement, so only the default one sees past spelling: widening theirs behind their back would redact
 * params they deliberately kept.
 */
const endsInRedactedName = (text: string): boolean => {
  const decoded = decode(text)
  if (redactedParams) {
    const lowerCase = decoded.toLowerCase()
    return redactedParams.some(
      name => lowerCase.endsWith(name) && ENDS_BEFORE_NAME.test(lowerCase.slice(0, lowerCase.length - name.length)),
    )
  }
  return [FULL_NAME, LAST_PART].some(pattern => {
    const name = pattern.exec(decoded)?.[1] ?? ''
    const letters = name.toLowerCase().replace(/[^a-z]/g, '')
    return (
      REDACTED_NAME.test(letters) || REDACTED_WHOLE_NAME.test(letters) || (letters.endsWith('ssn') && !ISSN.test(name))
    )
  })
}

// Everything a param can start after. A URL inside the path or another param's value has them percent-encoded,
// once for each URL it is inside: %3D, then %253D.
const DELIMITER = /([?&#;/=]|%(?:25)*(?:3f|26|23|3b|2f|3d))/i

// The first alternative is the query of a URL encoded into the path. It stops at the page's own query, so that a
// value redacted in it does not take that along.
const QUERY_OR_FRAGMENT = /%(?:25)*(?:3f|23)[^?#]*|\?[^#]*|#[^]*/gi

/**
 * Redacts the params of a query or a fragment. A redacted value ends at the next `&` only, because a token can
 * hold any other delimiter, and an `&` encoded more often than the param's own `=` is part of the value.
 */
const redactParams = (part: string): string => {
  const pieces = part.split(DELIMITER)
  let out = ''
  // How often the `=` before the value being dropped is encoded. Infinity between values.
  let dropping = Infinity
  let end = 0
  let lastEquals = 0
  for (let i = 0; i < pieces.length; i += 2) {
    const delimiter = pieces[i + 1] ?? ''
    const start = end + pieces[i].length
    end = start + delimiter.length
    // `=` is 0, `%3D` is 1, `%253D` is 2.
    const depth = delimiter.length >> 1
    if (dropping === Infinity) {
      out += pieces[i] + delimiter
    } else if (depth <= dropping && /&|26/.test(delimiter)) {
      out += delimiter
      dropping = Infinity
    }
    if (/=|3d/i.test(delimiter)) {
      // Back past an encoded `=`, because a listed name can hold one. Not for the params of a nested link, or a long
      // one would take seconds to read.
      const from = depth === 0 ? Math.max(0, part.lastIndexOf('=', start - 1)) : lastEquals
      // Looked for inside a dropped value too: one that is encoded less often ends later.
      if (depth < dropping && endsInRedactedName(part.slice(from, start))) {
        out += dropping === Infinity ? REDACTED : ''
        dropping = depth
      }
      lastEquals = start
    }
  }
  return out
}

/**
 * Redacts sensitive query/fragment params out of a captured URL, and leaves every other byte as it was. Never
 * throws. It reads the string rather than a parsed URL, so one too malformed to parse (a form's `action` with a
 * template bug in the host) does not pass through carrying a live token.
 */
export const scrubUrl = (raw: string): string =>
  // Not always a string: a form control named "action" shadows `form.action` with the element itself.
  typeof raw !== 'string' || redactedParams === false ? raw : raw.replace(QUERY_OR_FRAGMENT, redactParams)

/**
 * `el`'s own `key`. A form's fields replace its properties and methods of the same name, so that
 * `form.id` is its `<input name="id">`, and any element a click goes through can be a form.
 */
export const native = <K extends keyof Element>(el: Element, key: K): Element[K] => {
  const value: unknown = Reflect.get(Element.prototype, key, el)
  return (typeof value === 'function' ? value.bind(el) : value) as Element[K]
}

/**
 * True when `el` or any ancestor carries `data-pug-no-capture`, the marker integrators put on
 * sensitive DOM regions, covering everything inside it.
 *
 * Only free *text* and a link's address are left out; structural fields (`id`, `class`, `tag`,
 * coordinates) are still sent so the interaction keeps counting, so keep PII out of `id`/`class`.
 */
export const isCaptureSuppressed = (el: Element | null): boolean =>
  !!el && native(el, 'closest')('[data-pug-no-capture]') !== null

const isMarked = (el: Element): boolean => native(el, 'hasAttribute')('data-pug-no-capture')

/**
 * True when anything a click went through is marked. That finds a marker inside an open web component
 * too: around a slot that shows an element from outside it, or around the clicked part, where
 * `event.target` is only the component. Ask while the event is being handled, because its path is empty
 * afterwards.
 */
export const isClickSuppressed = (event: Event): boolean =>
  event.composedPath().some(node => isElement(node) && isMarked(node))

// Not `instanceof Element`: that fails for an element created in another realm, such as a same-origin iframe.
// A form is told by its class too, because its field named `nodeType` replaces its own. Not `native`, which
// throws for `window`.
export const isElement = (target: EventTarget | null | undefined): target is Element =>
  (target as Node | null | undefined)?.nodeType === 1 /* ELEMENT_NODE */ ||
  Object.prototype.toString.call(target) === '[object HTMLFormElement]'

/**
 * `<textarea>` content is a child text node and `contenteditable` is user input; both are skipped.
 * `contenteditable` is inherited and editors put it on a root the pointer never hits, so this walks
 * to the nearest declaring ancestor. Not `isContentEditable`: jsdom leaves it undefined.
 */
const holdsUserEnteredText = (el: Element): boolean => {
  if (el.tagName === 'TEXTAREA') {
    return true
  }
  const editableHost = native(el, 'closest')('[contenteditable]')
  return editableHost !== null && native(editableHost, 'getAttribute')('contenteditable')?.toLowerCase() !== 'false'
}

/**
 * True when nothing about `outer`, the link or control at or around a clicked `el`, may be read. This looks
 * upward from `el`, so a marker between the two counts. An uneditable part of a link the visitor typed passes
 * the editor's guard, so `outer` is checked too.
 */
const isPrivate = (el: Element, outer: Element): boolean =>
  isCaptureSuppressed(el) || holdsUserEnteredText(el) || holdsUserEnteredText(outer)

/**
 * True when `el`, or anything it is shown in, is marked. What is put into a web component is shown by
 * one of its slots, and a click elsewhere on the component does not go through that slot.
 */
const isShownMarked = (el: Element | null): boolean => {
  for (let at = el; at; at = native(at, 'parentElement')) {
    if (isMarked(at) || isShownMarked(native(at, 'assignedSlot'))) {
      return true
    }
  }
  return false
}

const cut = (text: string, maxLength: number): string =>
  // trimEnd after the cut: truncating mid-gap would otherwise re-expose interior whitespace.
  text.replace(/\s+/g, ' ').trim().substring(0, maxLength).trimEnd()

/**
 * The element's own text, capped at `maxLength`: direct child text nodes only, never the subtree.
 * `innerText`/`textContent` return every descendant's, so clicking a card sent every name and email
 * it wrapped, and a `data-pug-no-capture` marker on the sensitive leaf never ran.
 */
export const getSafeElementText = (el: Element | null, maxLength: number): string => {
  if (!el || isCaptureSuppressed(el) || holdsUserEnteredText(el)) {
    return ''
  }
  let text = ''
  for (const node of Array.from(native(el, 'childNodes'))) {
    if (node.nodeType === 3 /* TEXT_NODE */ && !isShownMarked((node as Text).assignedSlot)) {
      // Collapsed as we go so the bail is exact: appending never alters the trimmed prefix.
      text = `${text}${node.nodeValue ?? ''}`.replace(/\s+/g, ' ')
      if (text.trim().length >= maxLength) {
        break
      }
    }
  }
  return cut(text, maxLength)
}

// What follows these schemes is whom they reach. Some sites write it after `//`, which the parser
// takes for a host, and a message to nobody can start at `&` or `;`, as in sms:&body=Look.
const NAMES_SOMEBODY = /^(?:tel|sms|mailto|callto|facetime(?:-audio)?|skype|sips?):\/*[^/?#&;]/

// These can name them in a parameter instead: mailto:?to= is tested as mailto:to, and
// whatsapp://send?phone= as whatsapp:phone.
const QUERY_NAMES_SOMEBODY = /^(?:mailto|whatsapp|tg):(?:to|b?cc|phone|invite)$/i

// WhatsApp and Telegram addresses whose path is a number, or a private code that reaches somebody or
// lets its holder join a group. Telegram's public names start with a letter, and stay. A `%` can hide
// a private address, as in t.me/j%6Finchat/, and no public one on either site needs it.
const WHATSAPP_PRIVATE =
  /^(?:wa\.me|(?:call|chat)\.whatsapp\.com|(?:api|web)\.whatsapp\.com(?!\/+send\/?$)|whatsapp\.com(?:(?=.*%)|\/+(?:catalog|product)))\/+[^/]/i
const TELEGRAM_PRIVATE =
  /^(?:t\.me|telegram\.(?:me|dog))(?:\/.*%|\/+(?:[^a-z@$/]|(?:joinchat|addlist|call|contact|m)\/))/i

/**
 * Where the link at or around `el` goes, or undefined for a place on this page or a script. The query and
 * fragment of a web address can carry a token or somebody's details, so only its origin and path are
 * kept, and only the scheme of any other link. The number, address or private code of whom a link
 * reaches reads `redacted`, which tells it from one that shares the page: `mailto:?subject=...`
 * names nobody.
 */
export const getSafeLinkTarget = (el: Element): string | undefined => {
  const link = native(el, 'closest')('a[href], area[href]')
  // The attribute, not `link.href`: that is an object on an SVG link.
  const href = link?.getAttribute('href')?.trim()
  if (!link || !href || isPrivate(el, link)) {
    return undefined
  }
  try {
    const url = new URL(href, document.baseURI)
    const { protocol, hostname, origin, pathname, searchParams } = url
    // A fragment on the page's own address scrolls, even when the link spells the address out. Without
    // one, the link loads the page again, so its address is sent.
    const samePage = href.includes('#') && url.href.split('#')[0] === location.href.split('#')[0]
    if (samePage || protocol === 'javascript:') {
      return undefined
    }
    if (protocol !== 'https:' && protocol !== 'http:') {
      const named =
        NAMES_SOMEBODY.test(url.href) ||
        [...searchParams].some(([name, value]) => value && QUERY_NAMES_SOMEBODY.test(protocol + name))
      return named ? `${protocol}${REDACTED}` : protocol
    }
    // `www.` and a dot after the host lead to the same place.
    const address = hostname.replace(/^www\.|\.$/g, '') + pathname
    const path = WHATSAPP_PRIVATE.test(address) || TELEGRAM_PRIVATE.test(address) ? `/${REDACTED}` : pathname
    // Empty in a link that shares the page, as in https://api.whatsapp.com/send?phone=&text=Look.
    const phone = /^(?:\w+\.)?whatsapp\.com\//.test(address) && searchParams.get('phone')
    return `${origin}${path}${phone ? `?phone=${REDACTED}` : ''}`
  } catch {
    return undefined
  }
}

// What a visitor clicks to do something or go somewhere. An <input> that is no button is a FIELD.
const CONTROL =
  'a[href], area[href], button, summary, input, [role="button"], [role="link"], [role="tab"], [role="menuitem"]'

// What a visitor ticks. In a menu the roles are menuitemcheckbox and menuitemradio.
const BOX = '[type="checkbox"], [type="radio"], [role$="checkbox"], [role$="radio"], [role="switch"]'

// The label here can be the visitor's answer: a ticked box, what a dropdown shows as picked, a day in a date picker.
// Many of these are buttons.
const FIELD =
  `${BOX}, select, textarea, ` +
  'input:not([type="submit"]):not([type="button"]):not([type="reset"]):not([type="image"]), ' +
  '[role="combobox"], [role="listbox"], [role="option"], [role$="grid"], [aria-haspopup="listbox"]'

// No part of a control's label: a field or another control in it, what a screen reader skips, code, and what a
// browser shows when it can't show the rest.
const UNREAD =
  `${CONTROL}, ${FIELD}, [contenteditable], [aria-hidden="true"], [hidden], ` +
  'script, style, noscript, desc, metadata, video, audio, canvas, object'

// An email address, a phone or card number, or a full date, however the page writes it. A date is a year near another
// number, so "2026 report" is none.
const PERSONAL = /\S@\S|\d(?:[^\da-z,]{0,2}\d){6}|\d\/\d\d?\/\d|\d\D{1,20}(?:19|20)\d\d|(?:19|20)\d\d\D{1,20}\d/i

/** The label an author wrote where there is no text to read, as on an icon button or an image. */
const getWrittenLabel = (el: Element): string => {
  const getAttribute = native(el, 'getAttribute')
  return getAttribute('aria-label')?.trim() || getAttribute('alt')?.trim() || ''
}

/**
 * True when `control` is one of a dropdown's own buttons. They sit beside its input, and one that removes a choice
 * is called after it. A link there, or the button that sends the form, is not the dropdown's.
 */
const isInDropdown = (control: Element): boolean => {
  const parent = native(control, 'parentElement')
  const box = parent && native(parent, 'parentElement')
  return (
    !!box &&
    !native(control, 'matches')('a[href], [type="submit"]') &&
    native(box, 'querySelector')(':scope > [role="combobox"], :scope > * > [role="combobox"]') !== null
  )
}

/**
 * The text inside `control` when it is in one piece, or the label of its only image when it has no text. A control
 * with more than that is a card, and the rest of a card is somebody's name, email or total.
 */
const getOnlyLabel = (control: Element, maxLength: number): string => {
  let holder: Element | null = null
  let split = false
  const images: Element[] = []
  const filter = (node: Node) => {
    if (!isElement(node)) {
      return 1 /* FILTER_ACCEPT */
    }
    // An element between two texts makes them two, even a <br> or a separator that is not read.
    split = true
    // Rejecting an element leaves out everything inside it too.
    return native(node, 'matches')(UNREAD) ? 2 /* FILTER_REJECT */ : 1 /* FILTER_ACCEPT */
  }
  // From the prototype, because an <img name="createTreeWalker"> on the page replaces the document's own.
  const walker = Document.prototype.createTreeWalker.call(document, control, 5 /* SHOW_ELEMENT | SHOW_TEXT */, filter)
  while (walker.nextNode()) {
    const node = walker.currentNode
    if (isElement(node)) {
      if (getWrittenLabel(node)) {
        images.push(node)
      }
    } else if (node.nodeValue?.trim()) {
      if (holder && (split || holder !== node.parentElement)) {
        return ''
      }
      holder = node.parentElement
      split = false
    }
  }
  const only = holder ?? (images.length === 1 ? images[0] : null)
  // A component can show it in a marked part, which the click did not go through.
  return !only || isShownMarked(only) ? '' : getWrittenLabel(only) || getSafeElementText(only, maxLength)
}

/**
 * What the control at or around `el` is called, or '' for none: its `aria-label`, or else its text, or else its
 * image's `alt`. A field has none, because its label can be the visitor's answer. Nor has a link that reaches
 * somebody, because its label tends to be the number or address that `getSafeLinkTarget` redacts. `title` is never
 * read: it often holds a full address, with the query that `getSafeLinkTarget` leaves out.
 * @see docs/design-notes/utils.md#control-label
 */
export const getSafeLabel = (el: Element, maxLength: number): string => {
  const control = native(el, 'closest')(CONTROL)
  if (
    !control ||
    native(el, 'closest')(FIELD) ||
    isInDropdown(control) ||
    getSafeLinkTarget(el)?.endsWith(REDACTED) ||
    isPrivate(el, control) ||
    // The label outside can repeat what is marked inside, or name the box inside.
    native(control, 'querySelector')(`[data-pug-no-capture], ${BOX}`)
  ) {
    return ''
  }
  // The text of an <input> button. In any other <input> it is what the visitor typed, but that is a FIELD.
  const value = native(control, 'matches')('input') ? control.getAttribute('value') : ''
  // Read past what is sent, or the cut could take the year off a date and let the rest of it through.
  const long = maxLength * 2
  const label = cut(
    getWrittenLabel(control) || value || getSafeElementText(control, long) || getOnlyLabel(control, long),
    long,
  )
  return PERSONAL.test(label) ? '' : cut(scrubUrl(label), maxLength)
}

/**
 * JSON.stringify for log interpolation of untrusted values: the values being *rejected* are
 * exactly the ones most likely to make JSON.stringify itself throw (circular refs, bigint, a
 * throwing toJSON), which turned a validation warning into an exception out of the validator.
 * Never throws; JSON.stringify's `undefined` results (undefined itself, functions, symbols) fall
 * through to String() rather than interpolating as the literal text "undefined" of a missing value.
 */
export const safeStringify = (value: unknown): string => {
  // Ahead of JSON.stringify, which maps these to the *string* "null" rather than to undefined, so
  // the fallback below never saw them. Every caller is interpolating a value it is rejecting, and
  // `Infinity` (what JSON.parse gives for a `1e999` in data-options JSON) is named by hand in
  // batch's validator as the value that disabled the queue bound. Reported as "null" it named the
  // other documented rejection instead.
  if (typeof value === 'number' && !Number.isFinite(value)) {
    return String(value)
  }
  try {
    return JSON.stringify(value) ?? String(value)
  } catch {
    try {
      return String(value)
    } catch {
      return '[unrepresentable]'
    }
  }
}

// Shared by the probe-key writer and the sweep below so the two cannot drift; same shape
// makeStorageKey('_', 'probe_...') produced, stated once. The leading timestamp is what lets the
// sweep judge staleness without reading a value.
const PROBE_KEY_PREFIX = '__pug___probe_'
// Far beyond a probe's real lifetime (sub-millisecond): anything older was stranded by a failed
// removal, not left by a probe in flight.
const PROBE_STALE_MS = 5000

/**
 * The probe key an earlier call wrote and could not remove, reused by every later probe for as long
 * as it survives. **This, not the sweep below, is what bounds probe residue**, since the sweep
 * removes through the same failing `removeItem`.
 *
 * Reuse cannot collide across tabs: each minted its own key before stranding it. What it *does*
 * expose is residue at the same key from this tab's earlier failure, which is why the probe writes a
 * fresh token per call rather than a constant.
 *
 * Cleared by the first removal that lands, so a store that recovers returns to per-call keys.
 * @see docs/design-notes/utils.md#storage-probe
 */
let strandedProbeKey: string | null = null

/**
 * Reclaims probe keys stranded by earlier failed removals. Effective only *after* a store recovers.
 *
 * Only demonstrably stale keys are swept: a fresh sibling may be another tab's probe in flight, and
 * deleting it mid-probe would fail that tab's read-back, the exact memory-only downgrade the
 * per-call key exists to prevent. A key without a parseable stamp is stale by construction (the
 * fixed key older builds used).
 * @see docs/design-notes/utils.md#storage-probe
 */
const sweepStaleProbeKeys = (currentKey: string): void => {
  // Backwards: removals shift the indices above them.
  for (let i = localStorage.length - 1; i >= 0; i--) {
    const k = localStorage.key(i)
    if (!k || k === currentKey || !k.startsWith(PROBE_KEY_PREFIX)) {
      continue
    }
    const stamp = Number.parseInt(k.slice(PROBE_KEY_PREFIX.length), 36)
    if (!Number.isFinite(stamp) || Date.now() - stamp > PROBE_STALE_MS) {
      try {
        localStorage.removeItem(k)
      } catch {
        // Per key, so one unremovable entry cannot abort the rest of the sweep.
      }
    }
  }
}

export const isStorageAvailable = (): boolean => {
  // Freshness rides both the key and the value, and each closes a different fault. The key: two tabs
  // probing a shared name concurrently would clobber each other's value and both report a working
  // store unavailable, downgrading two page loads to memory-only. The value: residue from an earlier
  // failed removal at *this tab's own* key (reachable whenever `strandedProbeKey` is reused) would
  // otherwise read back as this run's write and report a no-opping `setItem` as available, which is
  // the exact fault the read-back exists to catch.
  const token = `${Date.now().toString(36)}_${Math.random().toString(36).slice(2)}`
  const key = strandedProbeKey ?? `${PROBE_KEY_PREFIX}${token}__`
  try {
    const s = localStorage
    s.setItem(key, token)
    // Verify the write only. A shim that no-ops setItem stores nothing while reporting success, so
    // every later write would lie; that is a property of the Storage object, not of a key, which is
    // why it is checked here rather than on the store's per-event write path. A removal that no-ops
    // is a narrower fault (values still persist), and PersistentStore.removeItem verifies that one
    // per call, so failing the whole layer on it would turn a teardown defect into total identity
    // loss: no session, no anonymous ID, a fresh identity every page load.
    return s.getItem(key) === token
  } catch {
    return false
  } finally {
    try {
      localStorage.removeItem(key)
      // Learn whether removals land here. A key that survives is reused by the next probe rather
      // than joined by a fresh one; a removal that lands releases the reuse. Reuse is safe on its
      // own because freshness rides the *value*: the residue at a reused key is an earlier call's
      // token, so a store that also starts no-opping setItem still fails the `=== token` read-back
      // above rather than matching its own leftovers. See the header comment on that read-back:
      // the per-call key and the per-call token close different faults, and this is the one the
      // token closes.
      strandedProbeKey = localStorage.getItem(key) === null ? null : key
    } catch {
      // Name it again next time rather than stranding another: a probe that never landed costs
      // nothing to reuse, and one that did is now the only key this store will accumulate.
      strandedProbeKey = key
    }
    // Its own try, deliberately: sharing the removal's meant a throwing removeItem skipped the
    // sweep entirely, in exactly the failure mode that strands keys for it to reclaim later.
    try {
      sweepStaleProbeKeys(key)
    } catch {
      // Opportunistic: a store that is still failing sweeps nothing this time.
    }
  }
}

const HEADLESS_BRAND = 'HeadlessChrome'

// Per signal: a shared try let one throwing getter skip the other two.
const probe = (read: () => boolean): boolean => {
  try {
    return read()
  } catch {
    return false
  }
}

// `brand` is page-controlled whatever the .d.ts says.
const hasHeadlessBrand = (brands: readonly NavigatorUABrandVersion[] | undefined): boolean =>
  brands?.some(b => typeof b.brand === 'string' && b.brand.includes(HEADLESS_BRAND)) === true

/**
 * Whether the browser is driven by automation (WebDriver/CDP or a headless Chrome build). Fails
 * **open**: an unreadable signal counts as a real visitor.
 * @see docs/design-notes/utils.md#automation
 */
export const isAutomatedBrowser = (): boolean =>
  // The only signal that sees headed automation, whose UA the server's crawler list cannot match.
  probe(() => navigator.webdriver === true) ||
  probe(() => hasHeadlessBrand(navigator.userAgentData?.brands)) ||
  probe(() => navigator.userAgent.includes(HEADLESS_BRAND))

// pug.ts owns this bail, but session.ts must read it and cannot import pug.ts without a cycle.
let automationSuppressed = false

export const setAutomationSuppressed = (suppressed: boolean): void => {
  automationSuppressed = suppressed
}

export const isAutomationSuppressed = (): boolean => automationSuppressed
