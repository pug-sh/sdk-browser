export declare const DEVICE_ID_KEY = "pug_device_id";
export declare const reservedPrefixOf: (id: string) => string | undefined;
/** Default backend base URL used when `init()` is called without an explicit `endpoint`. */
export declare const DEFAULT_ENDPOINT = "https://api.pugs.dev";
export declare const trimSlashes: (url: string) => string;
export declare const makeStorageKey: (projectId: string, name: string) => string;
export declare const SECONDS_PER_DAY: number;
/**
 * Default retention for values persisted through the `PersistentStore`; override with
 * `init({ maxAgeDays })`. Not everything on the device: the batch queue and `pug_device_id` stay on
 * raw localStorage outside the store. @see docs/design-notes/pug.md#what-is-outside-the-retention-bound
 */
export declare const DEFAULT_MAX_AGE_DAYS = 365;
/**
 * An enveloped stored string, as opposed to a bare value. The brand keeps the two apart where
 * persistence meets cookies: `CookieLayer.set()` and the store's localStorage write accept only
 * enveloped strings, because a bare value written through either reads as undecodable and is
 * deleted by the store's next `getItem`: silent identity loss with no compile error. Reads stay
 * unbranded (`string`): what comes back off the device is not trustworthy enough to carry the brand.
 */
export type StoredEnvelope = string & {
    readonly __envelope: true;
};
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
export declare const encodeStored: (value: string, expiresAt: number) => StoredEnvelope;
/** Unwraps `encodeStored`'s envelope; null for a bare pre-envelope value or a malformed one. */
export declare const decodeStored: (raw: string | null) => {
    value: string;
    expiresAt: number;
} | null;
/**
 * Wired from `init({ redactUrlParams })`: `undefined` restores the default list, `false` disables
 * redaction, an array replaces the list. `init()` validates the untrusted value first (this module
 * stays free of imports so test suites can mock the logger).
 */
export declare const configureUrlRedaction: (params?: readonly string[] | false) => void;
/**
 * Redacts sensitive query/fragment params out of a captured URL, and leaves every other byte as it was. Never
 * throws. It reads the string rather than a parsed URL, so one too malformed to parse (a form's `action` with a
 * template bug in the host) does not pass through carrying a live token.
 */
export declare const scrubUrl: (raw: string) => string;
/**
 * `scrubUrl` for an address that the browser has made a full one. On a page opened as `https://name:password@…`
 * those start with that name and password, which `location.href` leaves out. Never sent, whatever `redactUrlParams` is.
 */
export declare const scrubResolvedUrl: (url: string) => string;
/**
 * `el`'s own `key`. A form's fields replace its properties and methods of the same name, so that
 * `form.id` is its `<input name="id">`, and any element a click goes through can be a form.
 */
export declare const native: <K extends keyof Element>(el: Element, key: K) => Element[K];
/**
 * True when `el` or any ancestor carries `data-pug-no-capture`, the marker integrators put on
 * sensitive DOM regions, covering everything inside it.
 *
 * Only free *text* and a link's address are left out; structural fields (`id`, `class`, `tag`,
 * coordinates) are still sent so the interaction keeps counting, so keep PII out of `id`/`class`.
 */
export declare const isCaptureSuppressed: (el: Element | null) => boolean;
/**
 * True when anything a click went through is marked. That finds a marker inside an open web component
 * too: around a slot that shows an element from outside it, or around the clicked part, where
 * `event.target` is only the component. Ask while the event is being handled, because its path is empty
 * afterwards.
 */
export declare const isClickSuppressed: (event: Event) => boolean;
export declare const isElement: (target: EventTarget | null | undefined) => target is Element;
/**
 * The element's own text, capped at `maxLength`: direct child text nodes only, never the subtree.
 * `innerText`/`textContent` return every descendant's, so clicking a card sent every name and email
 * it wrapped, and a `data-pug-no-capture` marker on the sensitive leaf never ran.
 */
export declare const getSafeElementText: (el: Element | null, maxLength: number) => string;
/**
 * Where the link at or around `el` goes, or undefined for a place on this page or a script. The query and
 * fragment of a web address can carry a token or somebody's details, so only its origin and path are
 * kept, and only the scheme of any other link. The number, address or private code of whom a link
 * reaches reads `redacted`, which tells it from one that shares the page: `mailto:?subject=...`
 * names nobody.
 */
export declare const getSafeLinkTarget: (el: Element) => string | undefined;
/**
 * JSON.stringify for log interpolation of untrusted values: the values being *rejected* are
 * exactly the ones most likely to make JSON.stringify itself throw (circular refs, bigint, a
 * throwing toJSON), which turned a validation warning into an exception out of the validator.
 * Never throws; JSON.stringify's `undefined` results (undefined itself, functions, symbols) fall
 * through to String() rather than interpolating as the literal text "undefined" of a missing value.
 */
export declare const safeStringify: (value: unknown) => string;
export declare const isStorageAvailable: () => boolean;
/**
 * Whether the browser is driven by automation (WebDriver/CDP or a headless Chrome build). Fails
 * **open**: an unreadable signal counts as a real visitor.
 * @see docs/design-notes/utils.md#automation
 */
export declare const isAutomatedBrowser: () => boolean;
export declare const setAutomationSuppressed: (suppressed: boolean) => void;
export declare const isAutomationSuppressed: () => boolean;
