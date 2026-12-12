import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createKeptStore, type KeptCall } from './kept-identify.js'
import { log } from './logger.js'

const KEY = '__pug_p_kept_identify__'
const UNREADABLE = 'A stored identify() could not be read; it was dropped.'
const MEMORY_ONLY = 'localStorage is unavailable; identify() calls are kept in memory for this page only.'

const call = (externalId: string, more: Partial<KeptCall> = {}): KeptCall => ({
  id: `id-${externalId}`,
  externalId,
  traits: {},
  anonymousId: 'anon-1',
  tab: 'tab-1',
  ...more,
})

const logged = (spy: { mock: { calls: unknown[][] } }, message: string) =>
  spy.mock.calls.filter(([first]) => first === message).length

beforeEach(() => {
  localStorage.clear()
})

// The setup's in-memory localStorage is a plain object, so spies go on the instance: a Storage.prototype
// spy never fires here (see cookieless-storage.test.ts).
afterEach(() => {
  vi.restoreAllMocks()
})

describe('kept identify store', () => {
  it('round trips kept calls', () => {
    const store = createKeptStore(KEY)
    const calls = [
      call('user-1', {
        traits: { name: `Ren${String.fromCharCode(0xe9)}e`, plan: { tier: 'pro', seats: 3 }, tags: ['a', true, null] },
        deviceId: 'device-1',
        restored: true,
        sent: true,
      }),
      call('user-2', { anonymousId: '' }),
    ]

    expect(store.save(calls)).toBe(true)

    expect(store.load()).toEqual(calls)
    expect(JSON.parse(localStorage.getItem(KEY) ?? '')).toMatchObject({ format: 1 })
  })

  it('removes the key when no call is kept', () => {
    const store = createKeptStore(KEY)
    store.save([call('user-1')])

    store.save([])

    expect(localStorage.getItem(KEY)).toBeNull()
    expect(store.load()).toEqual([])
  })

  it('removes a value outside the format, and logs it once', () => {
    const one = JSON.stringify(call('user-1'))
    const withCall = (value: unknown) => JSON.stringify({ format: 1, calls: [value] })
    const unreadable: Record<string, string> = {
      'not JSON': 'not json',
      'no format': JSON.stringify({ calls: [] }),
      'a format that is not an integer': JSON.stringify({ format: '1', calls: [] }),
      'an unknown top-level key': JSON.stringify({ format: 1, calls: [], extra: 1 }),
      'calls that are not an array': JSON.stringify({ format: 1, calls: {} }),
      'three calls': `{"format":1,"calls":[${one},${one},${one}]}`,
      'a call without its tab': withCall({ ...call('user-1'), tab: undefined }),
      'a call without its id': withCall({ ...call('user-1'), id: undefined }),
      'an empty externalId': withCall(call('')),
      'traits that are an array': withCall({ ...call('user-1'), traits: [] }),
      'a number for anonymousId': withCall({ ...call('user-1'), anonymousId: 7 }),
      'sent that is not true': withCall({ ...call('user-1'), sent: false }),
      'an unknown key in a call': withCall({ ...call('user-1'), extra: 1 }),
    }

    for (const [reason, raw] of Object.entries(unreadable)) {
      localStorage.setItem(KEY, raw)
      const debug = vi.spyOn(log, 'debug').mockImplementation(() => {})

      expect(createKeptStore(KEY).load(), reason).toEqual([])
      expect(localStorage.getItem(KEY), reason).toBeNull()
      expect(logged(debug, UNREADABLE), reason).toBe(1)
      debug.mockRestore()
    }
  })

  it('leaves a value of another format in place', () => {
    const raw = JSON.stringify({ format: 2, calls: [{ anything: true }] })
    localStorage.setItem(KEY, raw)

    expect(createKeptStore(KEY).load()).toBe('foreign')
    expect(localStorage.getItem(KEY)).toBe(raw)
  })

  it('falls back to memory when storage throws', () => {
    const store = createKeptStore(KEY)
    const debug = vi.spyOn(log, 'debug').mockImplementation(() => {})
    vi.spyOn(localStorage, 'setItem').mockImplementation(() => {
      throw new Error('QuotaExceededError')
    })

    expect(store.save([call('user-1')])).toBe(false)
    expect(store.available).toBe(false)
    vi.spyOn(localStorage, 'getItem').mockImplementation(() => {
      throw new Error('SecurityError')
    })

    expect(store.load()).toEqual([call('user-1')])
    store.save([call('user-2')])
    expect(store.load()).toEqual([call('user-2')])
    expect(logged(debug, MEMORY_ONLY)).toBe(1)
  })

  it('starts in memory when storage is unavailable', () => {
    vi.spyOn(localStorage, 'setItem').mockImplementation(() => {
      throw new Error('SecurityError')
    })

    const store = createKeptStore(KEY)

    expect(store.available).toBe(false)
    expect(store.save([call('user-1')])).toBe(false)
    expect(store.load()).toEqual([call('user-1')])
  })
})
