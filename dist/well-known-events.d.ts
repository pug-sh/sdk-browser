import type { JsonValue, MessageInitShape } from '@bufbuild/protobuf';
import type { DurationSchema } from '@bufbuild/protobuf/wkt';
import type { WellKnownSchemaMap } from './well-known-events.generated.js';
/** Options passed to `track()`. `immediate` bypasses batching; `timestamp` overrides the current time (epoch ms). */
export interface TrackOptions {
    readonly immediate?: boolean;
    readonly timestamp?: number;
}
export type { JsonValue };
export type WellKnownEventName = keyof WellKnownSchemaMap;
export type WellKnownEventPropsMap = {
    [K in WellKnownEventName]: MessageInitShape<WellKnownSchemaMap[K]>;
};
/**
 * A property value the SDK can send: `JsonValue` plus `bigint` (→ `intValue`), `Date` (→
 * `timestampValue`) and a protobuf `Duration` or its `{ seconds, nanos }` init (→ `durationValue`).
 * Without the extras, well-known int64 fields could not be written at all, nor a Duration's `seconds`.
 * Looser than the runtime in one case: on a custom key, a Duration init with an extra key compiles but
 * is dropped.
 */
export type PropValue = JsonValue | bigint | Date | MessageInitShape<typeof DurationSchema>;
/** What an event can say about itself, whatever its name. */
interface PassiveProp {
    /**
     * `true` for an event that can come while the visitor isn't there, such as a message that arrives or a sync that runs
     * by itself. It begins no session, keeps none going, and doesn't count as activity. Some well-known events are passive
     * without it, and `false` makes one count, such as a `payment_failed` while the visitor is paying.
     */
    readonly $passive?: boolean;
}
/**
 * Properties accepted for an event: a well-known event's typed shape plus arbitrary extras, or a
 * loose bag for any other string.
 *
 * The `[E] extends [...]` tuple and the `E & WellKnownEventName` intersection both look like no-ops
 * and both defer expansion over the 119-name union. Without them a wrapper forwarding its own type
 * parameter hits TS2590 ("union type too complex to represent") — a compiler resource bailout that
 * names no cause. Pinned by `track-types.test-d.ts`, which catches only the fully-reverted form.
 */
export type TrackEventProps<E extends string> = ([E] extends [WellKnownEventName] ? WellKnownEventPropsMap[E & WellKnownEventName] & Record<string, PropValue> : Record<string, PropValue>) & PassiveProp;
/**
 * The `track()` signature: well-known names get typed, autocompleted properties; any other string is
 * a custom event with loose props. Compile-time only — both route through the same runtime path, and
 * every schema import is `import type`, so none of this reaches the bundle.
 *
 * One conditional signature rather than two overloads: with a permissive fallback overload, a wrong
 * type on a known field abandoned the first overload, matched the fallback and compiled. `(string &
 * {})` keeps autocomplete for the literals while still admitting any custom string.
 */
export type TrackFn = <E extends WellKnownEventName | (string & {})>(event: E, props?: TrackEventProps<E>, options?: TrackOptions) => void;
