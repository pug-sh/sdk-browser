import { create, isMessage } from '@bufbuild/protobuf'
import { DurationSchema, timestampFromMs, timestampNow } from '@bufbuild/protobuf/wkt'
import { uuidv7 } from 'uuidv7'
import { type PropertyValue, PropertyValueSchema } from './gen/common/v1/property_value_pb.js'
import { type Event, EventSchema } from './gen/sdk/events/v1/events_pb.js'
import { log } from './logger.js'
import { parseUserAgentData, parseUtmParams } from './parsers.js'
import { PASSIVE_EVENTS } from './passive-events.generated.js'
import type { DeferredSessionId } from './session.js'
import { scrubUrl } from './utils.js'
import { SDK_VERSION } from './version.js'
import type { PropValue, TrackOptions, WellKnownEventName } from './well-known-events.js'

export type {
  JsonValue,
  PropValue,
  TrackEventProps,
  TrackFn,
  TrackOptions,
  WellKnownEventName,
  WellKnownEventPropsMap,
} from './well-known-events.js'

/** Plain-JS view of an event, before protobuf conversion. Mutate the bags in place — they are
 * readonly because replacing one and returning nothing would send the un-redacted original. */
export type BeforeSendEvent = {
  readonly kind: WellKnownEventName | (string & {})
  readonly autoProperties: Record<string, string>
  /** What `track()` was given, `$passive` included. */
  readonly customProperties: Record<string, PropValue>
}

/** Return the event to send it, `null` to drop it, or nothing to keep in-place mutations. */
export type BeforeSendFn = (event: BeforeSendEvent) => BeforeSendEvent | null | void

let beforeSend: BeforeSendFn | null = null
// One flag per failure class — a throw must not silence a later malformed return.
let beforeSendThrewWarned = false
let beforeSendMalformedWarned = false

// Re-asserted after the hook: the backend keys on $projectId and cannot re-derive the other three.
const PROTECTED_AUTO_PROPERTIES = ['$projectId', '$platform', '$lib', '$sdkVersion'] as const

/** Wired from `init({ beforeSend })`; `undefined` clears it. Fails closed like the URL sanitizer:
 * a non-function drops every event rather than sending data the caller thought was scrubbed. */
export const configureBeforeSend = (fn?: BeforeSendFn): void => {
  if (fn !== undefined && typeof fn !== 'function') {
    log.warn('beforeSend must be a function; dropping all events to avoid sending unredacted data.')
    beforeSend = () => null
  } else {
    beforeSend = fn ?? null
  }
  beforeSendThrewWarned = false
  beforeSendMalformedWarned = false
}

// A Map/Set/array/class instance yields nothing from Object.entries, so accepting one would ship
// an event stripped to its re-asserted properties, silently.
const isPlainBag = (v: unknown): boolean => {
  if (typeof v !== 'object' || v === null) {
    return false
  }
  const proto = Object.getPrototypeOf(v)
  return proto === Object.prototype || proto === null
}

// Never throws. A hook that throws or returns garbage drops the event — there is no narrower thing
// to fail closed on, and the hook exists to keep something out of the payload.
const applyBeforeSend = (
  kind: string,
  autoProperties: Record<string, string>,
  customProperties: Record<string, PropValue>,
): { autoProperties: Record<string, unknown>; customProperties: Record<string, unknown> } | null => {
  if (!beforeSend) {
    return { autoProperties, customProperties }
  }

  // Snapshot first: the hook gets the live bag, so a `delete e.autoProperties.$projectId` would
  // otherwise empty the very thing we re-assert from.
  const protectedValues = PROTECTED_AUTO_PROPERTIES.map(k => autoProperties[k])

  // Held, not rebuilt: a hook that replaces a bag and returns nothing must not send the originals.
  const draft: BeforeSendEvent = { kind, autoProperties, customProperties }

  let returned: BeforeSendEvent | null | void
  try {
    returned = beforeSend(draft)
  } catch (err) {
    // Error type only — a hook that interpolates the value it was redacting would re-surface it.
    if (!beforeSendThrewWarned) {
      beforeSendThrewWarned = true
      log.warn(
        'beforeSend threw; dropping event to avoid sending unredacted data. Error type:',
        err instanceof Error ? err.name : typeof err,
      )
    }
    return null
  }

  if (returned === null) {
    log.debug(`Event "${kind}" dropped by beforeSend`)
    return null
  }
  // Undefined = mutated in place and fell off the end, which in-place editing invites.
  const shaped: BeforeSendEvent = returned === undefined ? draft : returned
  if (!isPlainBag(shaped) || !isPlainBag(shaped.autoProperties) || !isPlainBag(shaped.customProperties)) {
    if (!beforeSendMalformedWarned) {
      beforeSendMalformedWarned = true
      log.warn(
        'beforeSend returned a malformed event (expected the event, null, or nothing); dropping event to avoid sending unredacted data.',
      )
    }
    return null
  }

  const finalAuto: Record<string, unknown> = { ...shaped.autoProperties }
  PROTECTED_AUTO_PROPERTIES.forEach((key, i) => {
    finalAuto[key] = protectedValues[i]
  })
  return { autoProperties: finalAuto, customProperties: shaped.customProperties }
}

// The proto's `string.max_len = 1024` is enforced server-side as a *code-point* count, so
// truncating by UTF-8 bytes is strictly more conservative.
const MAX_STRING_BYTES = 1024

const utf8ByteLength = (s: string): number => new TextEncoder().encode(s).byteLength

const truncateToBytes = (s: string, max: number): string => {
  const bytes = new TextEncoder().encode(s)
  if (bytes.byteLength <= max) {
    return s
  }
  // Step back from the cut to a UTF-8 leading byte (high two bits != 10).
  let cut = max
  while (cut > 0 && (bytes[cut] & 0xc0) === 0x80) {
    cut--
  }
  return new TextDecoder().decode(bytes.subarray(0, cut))
}

const makeStringValue = (raw: string): PropertyValue => {
  let value = raw
  // length * 3 is a strict upper bound on UTF-8 bytes, so most strings skip the TextEncoder.
  if (raw.length * 3 > MAX_STRING_BYTES && utf8ByteLength(raw) > MAX_STRING_BYTES) {
    log.warn(`Property string exceeds ${MAX_STRING_BYTES} bytes, truncating`)
    value = truncateToBytes(raw, MAX_STRING_BYTES)
  }
  return create(PropertyValueSchema, { value: { case: 'stringValue', value } })
}

const NANOS_PER_SECOND = 1_000_000_000n
// Duration's ±10,000-year range. Past it toJson throws, failing every write of the persisted queue
// while the event sits there, though toBinary would take anything inside int64.
const MAX_DURATION_NANOS = 315_576_000_000n * NANOS_PER_SECOND + 999_999_999n

type DurationFields = { seconds?: unknown; nanos?: unknown }

const isDuration = (v: object): v is DurationFields => {
  if (isMessage(v, DurationSchema)) {
    return true
  }
  if (!isPlainBag(v)) {
    return false
  }
  const { seconds, nanos } = v as DurationFields
  return (
    Object.keys(v).every(k => k === 'seconds' || k === 'nanos') &&
    (seconds !== undefined || nanos !== undefined) &&
    (seconds === undefined || typeof seconds === 'bigint' || typeof seconds === 'number') &&
    (nanos === undefined || typeof nanos === 'number')
  )
}

// A number is how plain JS writes `seconds`, fraction and all; split so the fraction keeps its precision.
const secondsToNanos = (seconds: unknown): bigint | null => {
  if (typeof seconds === 'bigint') {
    return seconds * NANOS_PER_SECOND
  }
  if (typeof seconds !== 'number' || !Number.isFinite(seconds)) {
    return null
  }
  const whole = Math.trunc(seconds)
  return BigInt(whole) * NANOS_PER_SECOND + BigInt(Math.round((seconds - whole) * 1e9))
}

// Rounded because durationFromMs() leaves float noise in nanos, which toBinary rejects. Summed and
// re-split because toJson rejects nanos past ±1s or signed against seconds.
const makeDurationValue = ({ seconds = 0n, nanos = 0 }: DurationFields): PropertyValue | null => {
  const secondsAsNanos = secondsToNanos(seconds)
  if (secondsAsNanos === null || typeof nanos !== 'number' || !Number.isFinite(nanos)) {
    return null
  }
  const total = secondsAsNanos + BigInt(Math.round(nanos))
  if (total > MAX_DURATION_NANOS || total < -MAX_DURATION_NANOS) {
    return null
  }
  const value = create(DurationSchema, { seconds: total / NANOS_PER_SECOND, nanos: Number(total % NANOS_PER_SECOND) })
  return create(PropertyValueSchema, { value: { case: 'durationValue', value } })
}

/**
 * Maps an untyped JS value to a PropertyValue oneof. Every property on every event flows through
 * here — there is no runtime schema, so well-known names get no special serialization. Returns null
 * when the value cannot be represented; the caller omits the property.
 *
 * Mapping:
 *   - string         → stringValue (truncated to 1024 UTF-8 bytes if needed)
 *   - boolean        → boolValue
 *   - number         → intValue when Number.isSafeInteger, else doubleValue;
 *                      NaN/±Infinity dropped (non-finite doubles aren't representable)
 *   - bigint         → intValue
 *   - Date           → timestampValue (Date(NaN) dropped)
 *   - Duration       → durationValue, rounded to the nanosecond: a protobuf Duration, or a plain
 *                      object of only a bigint or number `seconds` and/or a number `nanos`;
 *                      dropped past ±10,000 years
 *   - object/array   → JSON.stringify → stringValue (subject to truncation);
 *                      circular structures and toJSON returning undefined dropped
 *   - null/undefined → dropped (no oneof case fits)
 */
const jsValueToPropertyValue = (v: unknown): PropertyValue | null => {
  if (v === null || v === undefined) {
    return null
  }
  if (typeof v === 'string') {
    return makeStringValue(v)
  }
  if (typeof v === 'boolean') {
    return create(PropertyValueSchema, { value: { case: 'boolValue', value: v } })
  }
  if (typeof v === 'number') {
    if (!Number.isFinite(v)) {
      return null
    }
    if (Number.isSafeInteger(v)) {
      return create(PropertyValueSchema, { value: { case: 'intValue', value: BigInt(v) } })
    }
    return create(PropertyValueSchema, { value: { case: 'doubleValue', value: v } })
  }
  if (typeof v === 'bigint') {
    return create(PropertyValueSchema, { value: { case: 'intValue', value: v } })
  }
  if (v instanceof Date) {
    const ms = v.getTime()
    if (!Number.isFinite(ms)) {
      return null
    }
    return create(PropertyValueSchema, { value: { case: 'timestampValue', value: timestampFromMs(ms) } })
  }
  if (typeof v === 'object') {
    let json: string
    // isDuration inside the try: a getter or proxy that throws must cost only this property.
    try {
      if (isDuration(v)) {
        return makeDurationValue(v)
      }
      json = JSON.stringify(v)
    } catch {
      return null
    }
    if (json === undefined) {
      return null
    }
    return makeStringValue(json)
  }
  return null
}

const mapPropsViaHeuristic = (
  source: Record<string, unknown>,
  kind: string,
  isCustom: boolean,
): Record<string, PropertyValue> => {
  const mapped: Record<string, PropertyValue> = {}
  for (const [k, v] of Object.entries(source)) {
    if (v === null || v === undefined) {
      continue
    }
    // A server can refuse the whole event for such a name, so it goes without the property.
    if (isCustom && k.startsWith('$')) {
      log.warn(`Property "${k}" on event "${kind}" was dropped: keys starting with '$' are reserved`)
      continue
    }
    if (k === '$passive' && typeof v !== 'boolean') {
      log.warn(`Property "${k}" on event "${kind}" was dropped: expected true or false, got ${typeof v}`)
      continue
    }
    const pv = jsValueToPropertyValue(v)
    if (pv) {
      mapped[k] = pv
    } else {
      log.warn(`Property "${k}" on event "${kind}" not representable (${typeof v}), skipping`)
    }
  }
  return mapped
}

// Lives here, not in events/page_view.ts: `toEvent` gates $pageTitle on it, and core importing a
// tracker module breaks every test that vi.mocks it.
export const eventPageView = 'page_view' satisfies WellKnownEventName

/**
 * A closed choice: either the server derives identity (cookieless — the flag and NO ids, which the
 * backend enforces at validation) or the caller supplies both ids. The session's comes from a function,
 * called once `beforeSend` has run, because a passive event must not touch the session.
 *
 * The `?: never` members are what close it. Without them the arms share no property, so there is no
 * discriminant, and excess-property checking against a union accepts anything present in *any*
 * constituent — so every spelling of "cookieless with ids" compiled, including the spread and
 * variable forms an explicit literal tag would still admit. Pinned by event-identity.test-d.ts.
 */
export type EventIdentity =
  | { readonly cookieless: true; readonly sessionId?: never; readonly distinctId?: never }
  | { readonly cookieless?: never; readonly sessionId: DeferredSessionId; readonly distinctId: string }

/**
 * What a page view that waits for its title keeps of the moment when the visitor came, and passes to `track()` as its
 * options. A class, so that no options of a page's own are taken for it.
 */
export class Arrival implements TrackOptions {
  readonly eventId = uuidv7()
  readonly timestamp = Date.now()
  readonly url = new URL(window.location.href)
}

export const toEvent = (
  projectId: string,
  kind: string,
  identity: EventIdentity,
  props?: Record<string, unknown>,
  opts?: TrackOptions,
): Event | null => {
  const arrival = opts instanceof Arrival ? opts : null
  const { href, search } = arrival?.url ?? window.location
  // Built plain, hooked, then converted — so beforeSend sees values, not PropertyValue oneofs.
  const rawAutoProperties: Record<string, string> = {
    $projectId: projectId,
    // Not derivable server-side from the UA header (unlike $browser/$os/$device), so every SDK
    // sends it. Value set is web | ios | android, matching devices.proto's `platform` constraint.
    $platform: 'web',
    // Scrubbed before beforeSend sees them, so the hook adds masking rather than being the only
    // thing standing between a reset token in the URL and the backend.
    $url: scrubUrl(href),
    $referrer: scrubUrl(document.referrer),
    $locale: navigator.language,
    $screenWidth: String(window.screen.width),
    $screenHeight: String(window.screen.height),
    // Page-view only: titles carry names and order numbers, and every later event on the page
    // shares its sessionId anyway.
    ...(kind === eventPageView ? { $pageTitle: document.title } : {}),
    // The repo's name, which the backend matches exactly against its SDK list; not the npm name.
    $lib: 'sdk-browser',
    $sdkVersion: SDK_VERSION,
    ...parseUserAgentData(),
    // Scrubbed too: in ?utm_campaign=spring?token=..., the token is part of the campaign.
    ...parseUtmParams(scrubUrl(search)),
  }

  const given = { ...props } as Record<string, PropValue>
  const shaped = applyBeforeSend(kind, rawAutoProperties, given)

  const { $passive: marked, ...custom } = shaped?.customProperties ?? given
  const $passive = shaped?.autoProperties.$passive ?? marked
  const isPassive = typeof $passive === 'boolean' ? $passive : PASSIVE_EVENTS.includes(kind)
  const eventId = arrival?.eventId ?? uuidv7()
  // Before the drop, since the visitor is there whether the event is sent or not.
  //
  // Value, not key presence: `'cookieless' in identity` was true for `{ cookieless: false }` and
  // would have emitted `cookieless: true` for it. The type now forbids that shape, so this only
  // keeps the runtime branch agreeing with the type rather than contradicting it silently.
  const ids =
    identity.cookieless === true
      ? { cookieless: true }
      : { sessionId: identity.sessionId(isPassive, eventId), distinctId: identity.distinctId }

  if (!shaped) {
    return null
  }

  let event: Event
  try {
    event = create(EventSchema, {
      eventId,
      // The server takes $passive from here. Without it, it goes by the kind.
      autoProperties: mapPropsViaHeuristic({ ...shaped.autoProperties, $passive }, kind, false),
      customProperties: mapPropsViaHeuristic(custom, kind, true),
      kind,
      ...ids,
      occurTime: opts?.timestamp && Number.isFinite(opts.timestamp) ? timestampFromMs(opts.timestamp) : timestampNow(),
    })
  } catch (err) {
    log.error(`Event "${kind}" dropped: failed to create Event proto:`, err)
    return null
  }

  return event
}
