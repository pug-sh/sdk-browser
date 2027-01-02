import { create, equals, fromJson, toBinary, toJson } from '@bufbuild/protobuf'
import { DurationSchema, durationFromMs, timestampFromMs } from '@bufbuild/protobuf/wkt'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { EventSchema } from './gen/sdk/events/v1/events_pb.js'
import { type BeforeSendFn, configureBeforeSend, type EventIdentity, toEvent } from './track.js'
import { SDK_VERSION } from './version.js'

const PROJECT_ID = 'test-project'
const SESSION_ID = '01234567-0123-7123-8123-012345678901'
const DISTINCT_ID = 'anon-01234567-0123-7123-8123-012345678901'
const ID: EventIdentity = { sessionId: () => SESSION_ID, distinctId: DISTINCT_ID }

let warnSpy: ReturnType<typeof vi.spyOn>
let errorSpy: ReturnType<typeof vi.spyOn>

beforeEach(() => {
  warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
  errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
})

afterEach(() => {
  vi.restoreAllMocks()
})

// Well-known event names are a compile-time typing affordance only — there is no runtime
// schema, so a well-known name serializes through the exact same JS heuristic as a custom
// event. These tests lock in that runtime behavior (esp. int-vs-double, which the backend
// coalesces — see docs/ and the sdk-web bundle-size work).
describe('well-known event names (runtime heuristic, no schema)', () => {
  it('serializes an integer on a well-known numeric field as intValue (schema no longer forces double)', () => {
    const ev = toEvent(PROJECT_ID, 'purchase', ID, {
      productId: 'sku-1',
      amount: 5,
      currency: 'USD',
    })
    expect(ev).not.toBeNull()
    // 5 is a safe integer → intValue. The backend reads Int64 and Float64 slots together.
    expect(ev!.customProperties.amount?.value.case).toBe('intValue')
    expect(ev!.customProperties.amount?.value.value).toBe(5n)
    expect(ev!.customProperties.productId?.value.case).toBe('stringValue')
    expect(ev!.customProperties.currency?.value.case).toBe('stringValue')
  })

  it('serializes a fractional value on the same field as doubleValue', () => {
    const ev = toEvent(PROJECT_ID, 'purchase', ID, {
      productId: 'sku-1',
      amount: 5.5,
      currency: 'USD',
    })
    expect(ev!.customProperties.amount?.value.case).toBe('doubleValue')
    expect(ev!.customProperties.amount?.value.value).toBe(5.5)
  })

  it('includes an explicitly passed 0 and maps only the keys the caller provided', () => {
    const ev = toEvent(PROJECT_ID, 'scroll', ID, { percent: 0, scrollY: 250 })
    expect(ev).not.toBeNull()
    expect(ev!.customProperties.percent?.value.case).toBe('intValue')
    expect(ev!.customProperties.percent?.value.value).toBe(0n)
    expect(ev!.customProperties.scrollY?.value.value).toBe(250n)
  })

  it('does not fabricate unset fields', () => {
    const ev = toEvent(PROJECT_ID, 'click', ID, { tag: 'button' })
    expect(ev).not.toBeNull()
    expect(ev!.customProperties.tag?.value.case).toBe('stringValue')
    expect(ev!.customProperties.id).toBeUndefined()
    expect(ev!.customProperties.text).toBeUndefined()
    expect(ev!.customProperties.x).toBeUndefined()
    expect(ev!.customProperties.y).toBeUndefined()
  })

  it('builds the event even when a value would violate a server-side constraint (server is the authority)', () => {
    const ev = toEvent(PROJECT_ID, 'purchase', ID, {
      productId: 'sku',
      amount: -1, // would violate double.gt = 0 server-side
      currency: 'USD',
    })
    expect(ev).not.toBeNull()
    expect(ev!.customProperties.amount?.value.case).toBe('intValue')
    expect(ev!.customProperties.amount?.value.value).toBe(-1n)
    expect(errorSpy).not.toHaveBeenCalled()
  })

  it('serializes a well-known Duration field as durationValue', () => {
    const ev = toEvent(PROJECT_ID, 'video_seeked', ID, {
      videoId: 'v1',
      fromPosition: { seconds: 12n, nanos: 500_000_000 },
      toPosition: durationFromMs(90_000),
    })
    expect(ev!.customProperties.fromPosition?.value).toEqual({
      case: 'durationValue',
      value: create(DurationSchema, { seconds: 12n, nanos: 500_000_000 }),
    })
    expect(ev!.customProperties.toPosition?.value).toEqual({
      case: 'durationValue',
      value: create(DurationSchema, { seconds: 90n }),
    })
  })

  it('serializes every provided prop — a well-known name gets no special-casing', () => {
    const ev = toEvent(PROJECT_ID, 'click', ID, { tag: 'button', extraNote: 'hello' })
    expect(ev!.customProperties.tag?.value.case).toBe('stringValue')
    expect(ev!.customProperties.extraNote?.value.case).toBe('stringValue')
    expect(ev!.customProperties.extraNote?.value.value).toBe('hello')
  })

  it('warns per key on function/symbol values and silently drops undefined', () => {
    const ev = toEvent(PROJECT_ID, 'click', ID, {
      tag: 'button',
      cb: () => {},
      sym: Symbol('x'),
      gone: undefined,
    })
    expect(ev).not.toBeNull()
    expect(ev!.customProperties.tag?.value.case).toBe('stringValue')
    expect(ev!.customProperties.cb).toBeUndefined()
    expect(ev!.customProperties.sym).toBeUndefined()
    expect(ev!.customProperties.gone).toBeUndefined()
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('"cb" on event "click" not representable (function)'))
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('"sym" on event "click" not representable (symbol)'))
    // `gone: undefined` is dropped silently (common + unactionable), same as custom events.
  })
})

describe('JS heuristic (custom events)', () => {
  it('maps bigint to intValue', () => {
    const ev = toEvent(PROJECT_ID, 'my_event', ID, { id: 9007199254740993n })
    expect(ev!.customProperties.id?.value.case).toBe('intValue')
    expect(ev!.customProperties.id?.value.value).toBe(9007199254740993n)
  })

  it('maps Date to timestampValue', () => {
    const d = new Date('2026-01-15T10:30:00.000Z')
    const ev = toEvent(PROJECT_ID, 'my_event', ID, { ts: d })
    expect(ev!.customProperties.ts?.value.case).toBe('timestampValue')
  })

  describe('Duration', () => {
    const eventWith = (value: unknown) => toEvent(PROJECT_ID, 'my_event', ID, { d: value as never })!
    const durationOf = (value: unknown) => eventWith(value).customProperties.d?.value

    it.each([
      ['a protobuf Duration', durationFromMs(1_500), 1n, 500_000_000],
      ['a { seconds, nanos } init', { seconds: 1n, nanos: 500_000_000 }, 1n, 500_000_000],
      ['seconds alone', { seconds: 3n }, 3n, 0],
      ['a number seconds', { seconds: 5 }, 5n, 0],
      ['a fractional number seconds', { seconds: 1.1, nanos: 5 }, 1n, 100_000_005],
      ['a negative fractional number seconds', { seconds: -12.5 }, -12n, -500_000_000],
      ['nanos alone', { nanos: 250 }, 0n, 250],
      ['a negative Duration', durationFromMs(-1_500), -1n, -500_000_000],
      ['a negative sub-second Duration', { nanos: -500_000_000 }, 0n, -500_000_000],
      ['nanos past one second', { seconds: 1n, nanos: 2_500_000_000 }, 3n, 500_000_000],
      ['nanos signed against seconds', { seconds: 2n, nanos: -500_000_000 }, 1n, 500_000_000],
      ['an unnormalized message', create(DurationSchema, { seconds: 1n, nanos: 2_500_000_000 }), 3n, 500_000_000],
      ['a fractional-ms durationFromMs, rounded', durationFromMs(2_500.1), 2n, 500_100_000],
      ['nanos rounding up into the next second', durationFromMs(999.9999999999999), 1n, 0],
      ['negative nanos rounding into the next second', durationFromMs(-999.9999999999999), -1n, 0],
      ['the +10,000-year edge', { seconds: 315_576_000_000n, nanos: 999_999_999 }, 315_576_000_000n, 999_999_999],
      ['the -10,000-year edge', { seconds: -315_576_000_000n, nanos: -999_999_999 }, -315_576_000_000n, -999_999_999],
    ])('maps %s to a normalized durationValue', (_, value, seconds, nanos) => {
      const ev = eventWith(value)
      expect(ev.customProperties.d?.value).toEqual({
        case: 'durationValue',
        value: create(DurationSchema, { seconds, nanos }),
      })
      // The persisted queue stores events with toJson, which rejects Durations toBinary accepts.
      expect(equals(EventSchema, fromJson(EventSchema, toJson(EventSchema, ev)), ev)).toBe(true)
    })

    it.each([
      ['infinite nanos', { seconds: 1n, nanos: Infinity }],
      ['NaN nanos', { nanos: NaN }],
      ['seconds past +10,000 years', { seconds: 315_576_000_001n }],
      ['seconds past -10,000 years', { seconds: -315_576_000_001n }],
      ['seconds past int64', { seconds: -(2n ** 63n) - 1n }],
      ['NaN seconds', { seconds: NaN }],
      ['a message past ±10,000 years', create(DurationSchema, { seconds: 315_576_000_001n })],
      ['a Duration message with string seconds', { ...durationFromMs(0), seconds: '5' }],
      [
        'a seconds getter that throws',
        {
          get seconds(): bigint {
            throw new Error('boom')
          },
        },
      ],
    ])('drops a Duration with %s, keeps the event, warns', (_, value) => {
      const ev = toEvent(PROJECT_ID, 'my_event', ID, { d: value as never, ok: 'kept' })
      expect(ev!.customProperties.d).toBeUndefined()
      expect(ev!.customProperties.ok).toBeDefined()
      expect(() => toBinary(EventSchema, ev!)).not.toThrow()
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('"d" on event "my_event" not representable'))
    })

    it('leaves an empty object to the JSON path', () => {
      expect(durationOf({})).toEqual({ case: 'stringValue', value: '{}' })
    })

    it('leaves a Temporal.Duration-like object to the JSON path', () => {
      const temporalLike = Object.create({ minutes: 1, seconds: 30, toJSON: () => 'PT1M30S' })
      expect(durationOf(temporalLike)).toEqual({ case: 'stringValue', value: '"PT1M30S"' })
    })

    it('does not read a Timestamp message as a Duration', () => {
      expect(durationOf(timestampFromMs(0))).toBeUndefined()
    })

    it('leaves a bigint seconds beside other keys to the JSON path, which drops it', () => {
      expect(durationOf({ seconds: 5n, unit: 'ms' })).toBeUndefined()
    })
  })

  it.each([NaN, Infinity, -Infinity])('drops non-finite number %p, keeps event, warns', n => {
    const ev = toEvent(PROJECT_ID, 'my_event', ID, { weird: n, ok: 'kept' })
    expect(ev).not.toBeNull()
    expect(ev!.customProperties.weird).toBeUndefined()
    expect(ev!.customProperties.ok?.value.case).toBe('stringValue')
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('"weird" on event "my_event" not representable'))
  })

  it('drops Date(NaN) without dropping the event', () => {
    const ev = toEvent(PROJECT_ID, 'my_event', ID, { ts: new Date(NaN), ok: 'kept' })
    expect(ev).not.toBeNull()
    expect(ev!.customProperties.ts).toBeUndefined()
    expect(ev!.customProperties.ok).toBeDefined()
  })

  it('JSON-stringifies a plain object as stringValue', () => {
    const ev = toEvent(PROJECT_ID, 'my_event', ID, { meta: { a: 1, b: 'x' } })
    expect(ev!.customProperties.meta?.value.case).toBe('stringValue')
    expect(ev!.customProperties.meta?.value.value).toBe('{"a":1,"b":"x"}')
  })

  it('drops circular structures, keeps event', () => {
    const cyc: Record<string, unknown> = {}
    cyc.self = cyc
    const ev = toEvent(PROJECT_ID, 'my_event', ID, { cyc, ok: 'kept' })
    expect(ev).not.toBeNull()
    expect(ev!.customProperties.cyc).toBeUndefined()
    expect(ev!.customProperties.ok).toBeDefined()
  })

  it('drops object whose toJSON returns undefined', () => {
    const ev = toEvent(PROJECT_ID, 'my_event', ID, {
      weird: { toJSON: () => undefined },
      ok: 'kept',
    })
    expect(ev!.customProperties.weird).toBeUndefined()
    expect(ev!.customProperties.ok).toBeDefined()
  })

  it('silently drops null and undefined (no warn)', () => {
    const ev = toEvent(PROJECT_ID, 'my_event', ID, { a: null, b: undefined, ok: 'kept' })
    expect(ev!.customProperties.a).toBeUndefined()
    expect(ev!.customProperties.b).toBeUndefined()
    expect(ev!.customProperties.ok).toBeDefined()
    expect(warnSpy).not.toHaveBeenCalled()
  })

  it('drops function and symbol values with per-key warn, keeps event', () => {
    const ev = toEvent(PROJECT_ID, 'my_event', ID, {
      fn: () => {},
      sym: Symbol(),
      ok: 'kept',
    })
    expect(ev).not.toBeNull()
    expect(ev!.customProperties.fn).toBeUndefined()
    expect(ev!.customProperties.sym).toBeUndefined()
    expect(ev!.customProperties.ok).toBeDefined()
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining('"fn" on event "my_event" not representable (function)'),
    )
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining('"sym" on event "my_event" not representable (symbol)'),
    )
  })

  it('drops object containing bigint (JSON.stringify throws), keeps event', () => {
    // JSON.stringify({ id: 1n }) throws TypeError; jsValueToPropertyValue's catch returns null,
    // and the per-key warn fires at the call site.
    const ev = toEvent(PROJECT_ID, 'my_event', ID, { meta: { id: 1n }, ok: 'kept' })
    expect(ev).not.toBeNull()
    expect(ev!.customProperties.meta).toBeUndefined()
    expect(ev!.customProperties.ok).toBeDefined()
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('"meta" on event "my_event" not representable'))
  })
})

describe('string truncation (UTF-8 bytes, not codepoints)', () => {
  it('truncates ASCII strings exceeding 1024 bytes', () => {
    const long = 'a'.repeat(2000)
    const ev = toEvent(PROJECT_ID, 'my_event', ID, { notes: long })
    const v = ev!.customProperties.notes?.value as { value: string }
    expect(v.value).toHaveLength(1024)
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('exceeds 1024 bytes, truncating'))
  })

  it('truncates emoji string at a UTF-8 sequence boundary (no broken surrogate)', () => {
    // '😀' is 4 UTF-8 bytes, 2 UTF-16 units. 257 × 4 = 1028 bytes, exceeds cap.
    // Truncation should produce 256 complete emoji = 1024 bytes.
    const ev = toEvent(PROJECT_ID, 'my_event', ID, { e: '😀'.repeat(257) })
    const v = ev!.customProperties.e?.value as { value: string }
    expect(new TextEncoder().encode(v.value).byteLength).toBeLessThanOrEqual(1024)
    // Each emoji is exactly 2 UTF-16 units; if truncation split a surrogate pair, length would be odd.
    expect(v.value.length % 2).toBe(0)
  })

  it('does not truncate multi-byte strings under the cap', () => {
    const s = '€'.repeat(300) // 3 UTF-8 bytes each = 900 bytes
    const ev = toEvent(PROJECT_ID, 'my_event', ID, { e: s })
    const v = ev!.customProperties.e?.value as { value: string }
    expect(v.value).toBe(s)
    expect(warnSpy).not.toHaveBeenCalled()
  })

  it('truncates schema-driven string fields too (not just custom)', () => {
    // search.query passes through scalarToPropertyValue → makeStringValue, so the well-known
    // path should also truncate (this was the C2 bug being fixed).
    const ev = toEvent(PROJECT_ID, 'search', ID, { query: 'a'.repeat(2000) })
    const v = ev!.customProperties.query?.value as { value: string }
    expect(v.value).toHaveLength(1024)
  })
})

describe('opts.timestamp', () => {
  it('uses opts.timestamp for occurTime when finite', () => {
    const ev = toEvent(PROJECT_ID, 'my_event', ID, undefined, {
      timestamp: 1700000000000,
    })
    expect(Number(ev!.occurTime!.seconds)).toBe(1700000000)
  })

  it('falls back to current time when opts.timestamp is NaN', () => {
    const before = Date.now()
    const ev = toEvent(PROJECT_ID, 'my_event', ID, undefined, {
      timestamp: NaN,
    })
    const after = Date.now()
    const ms = Number(ev!.occurTime!.seconds) * 1000
    expect(ms).toBeGreaterThanOrEqual(before - 1000)
    expect(ms).toBeLessThanOrEqual(after + 1000)
  })
})

// Only the SDK's own `Arrival` carries an ID and an address.
it('takes no ID and no address from the options of a page', () => {
  const options = { immediate: false, eventId: 'mine', url: new URL('https://other.example.test/') }
  const ev = toEvent(PROJECT_ID, 'my_event', ID, undefined, options)
  expect(ev!.eventId).not.toBe('mine')
  expect(ev!.autoProperties.$url?.value.value).toBe(window.location.href)
})

describe('Event proto integrity', () => {
  it('generates a uuidv7 eventId', () => {
    const ev = toEvent(PROJECT_ID, 'my_event', ID)
    expect(ev!.eventId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
  })

  it('generates a fresh eventId each call', () => {
    const a = toEvent(PROJECT_ID, 'my_event', ID)
    const b = toEvent(PROJECT_ID, 'my_event', ID)
    expect(a!.eventId).not.toBe(b!.eventId)
  })

  it('includes auto-properties with $-prefixed keys', () => {
    const ev = toEvent(PROJECT_ID, 'my_event', ID)
    expect(ev!.autoProperties.$projectId.value.value).toBe(PROJECT_ID)
    expect(ev!.autoProperties.$sdkVersion).toBeTruthy()
  })

  // Both directions pinned — asserting only the omission would pass if $pageTitle were dropped
  // entirely.
  describe('$pageTitle is page-view only', () => {
    beforeEach(() => {
      document.title = 'Invoice #4417 — Dana Okonkwo'
    })

    it('sends $pageTitle on page_view', () => {
      const ev = toEvent(PROJECT_ID, 'page_view', ID)
      expect(ev!.autoProperties.$pageTitle?.value.value).toBe('Invoice #4417 — Dana Okonkwo')
    })

    // Every kind an automatic tracker emits, plus a custom one.
    it.each(['click', 'scroll', 'form_start', 'form_submit', 'rage_click', 'dead_click', 'my_event'])(
      'omits $pageTitle on %s',
      kind => {
        const ev = toEvent(PROJECT_ID, kind, ID)
        expect(ev!.autoProperties.$pageTitle).toBeUndefined()
      },
    )

    // The conditional spread must not swallow its siblings.
    it('still sends the other auto-properties on a non-page_view event', () => {
      const ev = toEvent(PROJECT_ID, 'click', ID)
      expect(ev!.autoProperties.$projectId.value.value).toBe(PROJECT_ID)
      expect(ev!.autoProperties.$platform.value.value).toBe('web')
      expect(ev!.autoProperties.$sdkVersion).toBeTruthy()
    })
  })

  // The redaction itself is covered in utils.test.ts; this pins that $url actually goes through it,
  // and that beforeSend sees the already-redacted value rather than being the only line of defence.
  describe('URL redaction', () => {
    const RESET_LINK = 'https://app.example.com/reset?token=s3cr3t&plan=pro'

    beforeEach(() => {
      window.history.replaceState({}, '', '/reset?token=s3cr3t&plan=pro')
    })

    afterEach(() => {
      window.history.replaceState({}, '', '/')
      configureBeforeSend(undefined)
    })

    it('redacts sensitive params from $url', () => {
      const ev = toEvent(PROJECT_ID, 'page_view', ID)
      const url = ev!.autoProperties.$url.value.value as string
      expect(url).toContain('token=redacted')
      expect(url).toContain('plan=pro')
    })

    it('redacts sensitive params from $referrer', () => {
      // The riskier of the two: the referrer carries the *previous* page's URL, so a visitor
      // arriving from their own magic-link page hands over that token — and unlike $url nobody
      // ever sees it in an address bar to notice.
      vi.spyOn(document, 'referrer', 'get').mockReturnValue('https://mail.example.com/open?token=s3cr3t&id=9')
      const ev = toEvent(PROJECT_ID, 'page_view', ID)
      const referrer = ev!.autoProperties.$referrer.value.value as string
      expect(referrer).toContain('token=redacted')
      expect(referrer).toContain('id=9')
      expect(referrer).not.toContain('s3cr3t')
    })

    it('redacts a token that a badly joined link leaves in a utm param', () => {
      window.history.replaceState({}, '', '/reset?utm_source=news&utm_campaign=spring?token=s3cr3t')
      const ev = toEvent(PROJECT_ID, 'page_view', ID)
      expect(ev!.autoProperties.$utmSource.value.value).toBe('news')
      expect(ev!.autoProperties.$utmCampaign.value.value).toBe('spring?token=redacted')
    })

    it('hands beforeSend the redacted value', () => {
      let seen = ''
      configureBeforeSend(e => {
        seen = e.autoProperties.$url
      })
      toEvent(PROJECT_ID, 'page_view', ID)
      expect(seen).not.toContain('s3cr3t')
      expect(RESET_LINK).toContain('s3cr3t') // the raw link really did carry it
    })
  })

  // The backend promotes $platform into a dedicated events column and never derives it from the UA
  // header, so an omitted or non-"web" value silently empties every platform breakdown/filter.
  it('sets $platform to "web"', () => {
    const ev = toEvent(PROJECT_ID, 'my_event', ID)
    expect(ev!.autoProperties.$platform.value.value).toBe('web')
  })

  it.each<[string, string, EventIdentity]>([
    ['a custom', 'my_event', ID],
    ['a well-known', 'purchase', ID],
    ['an autocaptured', 'page_view', ID],
    ['a cookieless', 'my_event', { cookieless: true }],
  ])('names the SDK and its release on %s event', (_label, kind, identity) => {
    const ev = toEvent(PROJECT_ID, kind, identity)
    expect(ev!.autoProperties.$lib?.value).toEqual({ case: 'stringValue', value: 'sdk-browser' })
    expect(ev!.autoProperties.$sdkVersion?.value).toEqual({ case: 'stringValue', value: SDK_VERSION })
  })

  it('sets sessionId and distinctId as top-level Event fields, not as customProperties', () => {
    const ev = toEvent(PROJECT_ID, 'my_event', ID, { x: 1 })
    expect(ev!.sessionId).toBe(SESSION_ID)
    expect(ev!.distinctId).toBe(DISTINCT_ID)
    expect(ev!.customProperties.sessionId).toBeUndefined()
    expect(ev!.customProperties.distinctId).toBeUndefined()
  })
})

describe('toEvent cookieless identity', () => {
  it('builds an identity-free event with the cookieless flag set', () => {
    const event = toEvent(PROJECT_ID, 'page_view', { cookieless: true })
    expect(event).not.toBeNull()
    expect(event?.cookieless).toBe(true)
    expect(event?.distinctId).toBe('')
    expect(event?.sessionId).toBe('')
  })

  it('builds a consented event exactly as before via the identity object', () => {
    const event = toEvent(PROJECT_ID, 'click', { sessionId: () => 's-1', distinctId: 'anon-1' })
    expect(event?.cookieless).toBe(false)
    expect(event?.sessionId).toBe('s-1')
    expect(event?.distinctId).toBe('anon-1')
  })
})

describe('property names that start with $', () => {
  const warnings = () => warnSpy.mock.calls.map(([text]) => text)

  afterEach(() => {
    configureBeforeSend(undefined)
  })

  it.each<[string, string, EventIdentity]>([
    ['a custom', 'sync_done', ID],
    ['a well-known', 'purchase', ID],
    ['a passive', 'payment_failed', ID],
    ['a cookieless', 'sync_done', { cookieless: true }],
  ])('sends $passive with the auto-properties of %s event', (_label, kind, identity) => {
    for (const isPassive of [true, false]) {
      const ev = toEvent(PROJECT_ID, kind, identity, { $passive: isPassive, items: 3 })
      expect(ev!.autoProperties.$passive?.value).toEqual({ case: 'boolValue', value: isPassive })
      expect(Object.keys(ev!.customProperties)).toEqual(['items'])
    }
    expect(warnSpy).not.toHaveBeenCalled()
  })

  // The server knows the passive kinds, and goes by its own list.
  it.each(['sync_done', 'payment_failed'])('sends no $passive that nobody has set, as on %s', kind => {
    const ev = toEvent(PROJECT_ID, kind, ID, { amount: 5 })
    expect(Object.keys(ev!.autoProperties)).not.toContain('$passive')
  })

  it.each([
    ['string', 'true'],
    ['number', 1],
    ['number', Number.NaN],
    ['object', {}],
    ['function', () => true],
  ])('drops a $passive that is a %s, and keeps the event', (type, value) => {
    const ev = toEvent(PROJECT_ID, 'sync_done', ID, { $passive: value, items: 3 })
    expect(Object.keys(ev!.autoProperties)).not.toContain('$passive')
    expect(Object.keys(ev!.customProperties)).toEqual(['items'])
    expect(warnings()).toEqual([
      `[Pug SDK] Property "$passive" on event "sync_done" was dropped: expected true or false, got ${type}`,
    ])
  })

  it('drops every other name, and keeps the event', () => {
    const ev = toEvent(PROJECT_ID, 'sync_done', ID, { $plan: 'pro', $: 1, plan: 'pro', us$: 5 })
    expect(Object.keys(ev!.customProperties)).toEqual(['plan', 'us$'])
    expect(Object.keys(ev!.autoProperties)).not.toContain('$plan')
    expect(warnings()).toEqual([
      `[Pug SDK] Property "$plan" on event "sync_done" was dropped: keys starting with '$' are reserved`,
      `[Pug SDK] Property "$" on event "sync_done" was dropped: keys starting with '$' are reserved`,
    ])
  })

  it.each([null, undefined])('says nothing about one that is %s', nothing => {
    const ev = toEvent(PROJECT_ID, 'sync_done', ID, { $passive: nothing, $plan: nothing })
    expect(Object.keys(ev!.autoProperties)).not.toContain('$passive')
    expect(ev!.customProperties).toEqual({})
    expect(warnSpy).not.toHaveBeenCalled()
  })

  it.each<[string, Record<string, unknown>, BeforeSendFn, boolean | undefined]>([
    ['sets it', {}, e => void (e.customProperties.$passive = true), true],
    ['changes it', { $passive: true }, e => void (e.customProperties.$passive = false), false],
    ['takes it away', { $passive: true }, e => void delete e.customProperties.$passive, undefined],
    // Its type has no room for a boolean there, but plain JavaScript can, and the server takes it from there first.
    [
      'sets it where it is sent',
      { $passive: false },
      e => void Object.assign(e.autoProperties, { $passive: true }),
      true,
    ],
  ])('sends the $passive of a `beforeSend` that %s', (_label, props, hook, expected) => {
    configureBeforeSend(hook)
    const ev = toEvent(PROJECT_ID, 'sync_done', ID, props)
    expect(ev!.autoProperties.$passive?.value.value).toBe(expected)
    expect(ev!.customProperties).toEqual({})
  })

  it('goes by where `beforeSend` puts any other name', () => {
    configureBeforeSend(e => {
      e.autoProperties.$plan = 'pro'
      e.customProperties.$seats = 5
    })
    const ev = toEvent(PROJECT_ID, 'sync_done', ID)
    expect(ev!.autoProperties.$plan?.value.value).toBe('pro')
    expect(ev!.customProperties).toEqual({})
    expect(warnings()).toEqual([expect.stringContaining('"$seats"')])
  })

  it('does not change the objects it is given', () => {
    const given = Object.freeze({ $passive: true, $plan: 'pro', items: 3 })
    configureBeforeSend(e => ({ ...e, customProperties: given }))
    const ev = toEvent(PROJECT_ID, 'sync_done', ID, given)
    expect(ev!.autoProperties.$passive?.value.value).toBe(true)
    expect(Object.keys(ev!.customProperties)).toEqual(['items'])
  })
})

describe('the session of an event', () => {
  const sessionId = vi.fn((_isPassive: boolean, _eventId: string) => SESSION_ID)
  const identity = { sessionId, distinctId: DISTINCT_ID }
  const asked = () => sessionId.mock.calls.map(([isPassive]) => isPassive)

  beforeEach(() => {
    sessionId.mockClear()
  })

  afterEach(() => {
    configureBeforeSend(undefined)
  })

  it.each<[string, Record<string, unknown>, boolean]>([
    ['sync_done', {}, false],
    ['sync_done', { $passive: true }, true],
    ['sync_done', { $passive: 'true' }, false],
    ['payment_failed', {}, true],
    ['payment_failed', { $passive: false }, false],
    ['payment_failed', { $passive: 0 }, true],
  ])('is asked for once, as of a passive event or not: %s with %j', (kind, props, isPassive) => {
    const ev = toEvent(PROJECT_ID, kind, identity, props)
    expect(sessionId).toHaveBeenCalledExactlyOnceWith(isPassive, ev!.eventId)
    expect(ev!.sessionId).toBe(SESSION_ID)
  })

  it('goes by what `beforeSend` makes of the event', () => {
    configureBeforeSend(e => void (e.customProperties.$passive = e.kind === 'sync_done'))
    toEvent(PROJECT_ID, 'sync_done', identity, { $passive: false })
    toEvent(PROJECT_ID, 'payment_failed', identity)
    expect(asked()).toEqual([true, false])
  })

  // The visitor is there, whether the event is sent or not.
  it('is asked for when `beforeSend` drops the event too', () => {
    configureBeforeSend(() => null)
    expect(toEvent(PROJECT_ID, 'sync_done', identity)).toBeNull()
    expect(toEvent(PROJECT_ID, 'sync_done', identity, { $passive: true })).toBeNull()
    expect(toEvent(PROJECT_ID, 'payment_failed', identity)).toBeNull()
    expect(asked()).toEqual([false, true, true])
  })
})

describe('beforeSend', () => {
  const str = (pv: { value: { value: unknown } } | undefined) => pv?.value.value

  afterEach(() => {
    configureBeforeSend(undefined)
  })

  it('is a no-op when unconfigured', () => {
    const ev = toEvent(PROJECT_ID, 'my_event', ID, { a: 1 })
    expect(str(ev!.customProperties.a)).toBe(1n)
    expect(str(ev!.autoProperties.$projectId)).toBe(PROJECT_ID)
  })

  it('rewrites an auto-property', () => {
    document.title = 'Invoice #4417 — Dana Okonkwo'
    configureBeforeSend(e => {
      e.autoProperties.$pageTitle = 'REDACTED'
      return e
    })
    const ev = toEvent(PROJECT_ID, 'page_view', ID)
    expect(str(ev!.autoProperties.$pageTitle)).toBe('REDACTED')
  })

  it('rewrites, adds and deletes custom properties', () => {
    configureBeforeSend(e => {
      delete e.customProperties.ssn
      e.customProperties.email = 'redacted@example.com'
      e.customProperties.tier = 'gold'
      return e
    })
    const ev = toEvent(PROJECT_ID, 'signup', ID, { ssn: '123-45-6789', email: 'dana@x.com' })
    expect(ev!.customProperties.ssn).toBeUndefined()
    expect(str(ev!.customProperties.email)).toBe('redacted@example.com')
    expect(str(ev!.customProperties.tier)).toBe('gold')
  })

  // The mutable bags invite `e => { e.x = y }` with no return; that must not read as a drop.
  it('keeps in-place mutations when the hook returns nothing', () => {
    configureBeforeSend(e => {
      e.customProperties.masked = true
    })
    const ev = toEvent(PROJECT_ID, 'my_event', ID, { a: 1 })
    expect(ev).not.toBeNull()
    expect(str(ev!.customProperties.masked)).toBe(true)
    expect(str(ev!.customProperties.a)).toBe(1n)
  })

  it('drops the event on null, at debug level (an intentional drop is not a warning)', () => {
    const debugSpy = vi.spyOn(console, 'debug').mockImplementation(() => {})
    configureBeforeSend(e => (e.kind === 'internal_ping' ? null : e))
    expect(toEvent(PROJECT_ID, 'internal_ping', ID)).toBeNull()
    expect(toEvent(PROJECT_ID, 'my_event', ID)).not.toBeNull()
    expect(warnSpy).not.toHaveBeenCalled()
    debugSpy.mockRestore()
  })

  // The bag the hook receives must be the one we send from. Rebuilding it from the arguments meant
  // a hook that replaced a bag and returned nothing had its redaction dropped and the raw original
  // sent — the one failure direction a privacy hook must never have.
  it('honors a replaced bag when the hook returns nothing', () => {
    configureBeforeSend(e => {
      ;(e as { autoProperties: Record<string, string> }).autoProperties = {
        ...e.autoProperties,
        $url: 'REDACTED',
      }
      ;(e as { customProperties: Record<string, unknown> }).customProperties = {}
    })
    const ev = toEvent(PROJECT_ID, 'my_event', ID, { ssn: '123-45-6789' })
    expect(str(ev!.autoProperties.$url)).toBe('REDACTED')
    expect(ev!.customProperties.ssn).toBeUndefined()
  })

  it('cannot reroute the event: kind is readonly and re-reading it after mutation is unsupported', () => {
    configureBeforeSend(e => {
      ;(e as { kind: string }).kind = 'spoofed'
      return e
    })
    const ev = toEvent(PROJECT_ID, 'my_event', ID)
    expect(ev!.kind).toBe('my_event')
  })

  describe('protected auto-properties survive the hook', () => {
    it.each(['$projectId', '$platform', '$lib', '$sdkVersion'])('re-asserts %s after a hook deletes it', key => {
      configureBeforeSend(e => {
        delete e.autoProperties[key]
        return e
      })
      const ev = toEvent(PROJECT_ID, 'my_event', ID)
      expect(ev!.autoProperties[key]).toBeDefined()
    })

    it('re-asserts them after a hook overwrites them', () => {
      configureBeforeSend(e => {
        e.autoProperties.$projectId = 'other-project'
        e.autoProperties.$platform = 'ios'
        e.autoProperties.$lib = 'sdk-node'
        e.autoProperties.$sdkVersion = '9.9.9'
        return e
      })
      const ev = toEvent(PROJECT_ID, 'my_event', ID)
      expect(str(ev!.autoProperties.$projectId)).toBe(PROJECT_ID)
      expect(str(ev!.autoProperties.$platform)).toBe('web')
      expect(str(ev!.autoProperties.$lib)).toBe('sdk-browser')
      expect(str(ev!.autoProperties.$sdkVersion)).toBe(SDK_VERSION)
    })

    it('survives a hook returning a wholly empty event', () => {
      configureBeforeSend(() => ({ kind: 'my_event', autoProperties: {}, customProperties: {} }))
      const ev = toEvent(PROJECT_ID, 'my_event', ID, { a: 1 })
      expect(str(ev!.autoProperties.$projectId)).toBe(PROJECT_ID)
      expect(str(ev!.autoProperties.$lib)).toBe('sdk-browser')
      expect(str(ev!.autoProperties.$sdkVersion)).toBe(SDK_VERSION)
      expect(ev!.customProperties.a).toBeUndefined()
    })
  })

  describe('fails closed', () => {
    it('drops the event when the hook throws, without leaking the error message', () => {
      configureBeforeSend(() => {
        throw new Error('dana@example.com was being redacted')
      })
      expect(toEvent(PROJECT_ID, 'my_event', ID)).toBeNull()
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('beforeSend threw'), 'Error')
      expect(warnSpy).not.toHaveBeenCalledWith(expect.stringContaining('dana@example.com'), expect.anything())
    })

    it.each([42, 'nope', [] as unknown, { autoProperties: {} }])('drops the event on malformed return %p', bad => {
      configureBeforeSend(() => bad as never)
      expect(toEvent(PROJECT_ID, 'my_event', ID)).toBeNull()
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('malformed event'))
    })

    // These pass a `typeof v === 'object'` check but yield nothing from Object.entries, so a laxer
    // guard sent a hollowed-out event — every property gone — with no warning at all.
    it.each([
      ['array bags', { autoProperties: [], customProperties: [] }],
      ['Map bags', { autoProperties: new Map([['$url', 'x']]), customProperties: new Map() }],
    ])('drops the event when the hook returns %s', (_label, bad) => {
      configureBeforeSend(() => bad as never)
      expect(toEvent(PROJECT_ID, 'my_event', ID)).toBeNull()
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('malformed event'))
    })

    it('drops every event when configured with a non-function', () => {
      configureBeforeSend('not a function' as never)
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('beforeSend must be a function'))
      expect(toEvent(PROJECT_ID, 'my_event', ID)).toBeNull()
    })

    it('warns once per configure, not once per event', () => {
      configureBeforeSend(() => {
        throw new Error('boom')
      })
      toEvent(PROJECT_ID, 'my_event', ID)
      toEvent(PROJECT_ID, 'my_event', ID)
      toEvent(PROJECT_ID, 'my_event', ID)
      expect(warnSpy).toHaveBeenCalledTimes(1)
    })

    // Separate flags: sharing one meant a throw at page load silenced every later malformed return
    // for the life of the page, and vice versa.
    it('warns for a malformed return even after a throw already warned', () => {
      let mode: 'throw' | 'malformed' = 'throw'
      configureBeforeSend(() => {
        if (mode === 'throw') {
          throw new Error('boom')
        }
        return 42 as never
      })
      toEvent(PROJECT_ID, 'my_event', ID)
      mode = 'malformed'
      toEvent(PROJECT_ID, 'my_event', ID)

      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('beforeSend threw'), 'Error')
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('malformed event'))
    })
  })

  // The only route to URL masking now that sanitizeUrl is gone.
  it('can mask $url and $referrer', () => {
    configureBeforeSend(e => {
      e.autoProperties.$url = (e.autoProperties.$url as string).replace(/\/orders\/\d+/, '/orders/:id')
      return e
    })
    window.history.replaceState({}, '', '/orders/12345?q=1')
    const ev = toEvent(PROJECT_ID, 'my_event', ID)
    expect(str(ev!.autoProperties.$url)).toContain('/orders/:id')
    expect(str(ev!.autoProperties.$url)).not.toContain('12345')
  })

  it('is cleared by configureBeforeSend(undefined)', () => {
    configureBeforeSend(() => null)
    expect(toEvent(PROJECT_ID, 'my_event', ID)).toBeNull()
    configureBeforeSend(undefined)
    expect(toEvent(PROJECT_ID, 'my_event', ID)).not.toBeNull()
  })
})
