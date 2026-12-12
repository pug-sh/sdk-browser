import type { JsonValue } from '@bufbuild/protobuf'
import { log } from './logger.js'
import { isStorageAvailable } from './utils.js'

/**
 * One identify() call the server couldn't take yet, as stored for later pages and other tabs, in the
 * order the calls go out.
 * @see docs/design-notes/kept-identify.md
 */
export interface KeptCall {
  readonly id: string
  readonly externalId: string
  readonly traits: Readonly<Record<string, JsonValue>>
  /** The anonymous id it was made under; "" when an identify had already landed under that id. */
  readonly anonymousId: string
  readonly deviceId?: string
  /** The tab that owns it: the tab that made it, or that claimed it. */
  readonly tab: string
  /** Kept by an earlier page: a newer call goes after it rather than replacing it. */
  readonly restored?: true
  /** Dispatched: its tab settles it, and no other tab sends it again. */
  readonly sent?: true
}

export interface KeptStore {
  /** The stored calls, or 'foreign' for a value of another format, which stays in place. */
  load(): readonly KeptCall[] | 'foreign'
  /** Writes the calls, or removes the key when there are none; false when they are kept in memory only. */
  save(calls: readonly KeptCall[]): boolean
  /** False once storage has thrown, or when it was unavailable at the start. */
  readonly available: boolean
}

// Format 1. Any change to a call's shape bumps it: a version that finds another format leaves the value
// alone, so it never deletes the calls of a newer version running in another tab of the same origin.
const FORMAT = 1
const MAX_CALLS = 2
const KEYS = ['id', 'externalId', 'traits', 'anonymousId', 'deviceId', 'tab', 'restored', 'sent']

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const isText = (value: unknown): value is string => typeof value === 'string' && value !== ''

const readCall = (value: unknown): KeptCall | null => {
  if (!isObject(value) || Object.keys(value).some(key => !KEYS.includes(key))) {
    return null
  }
  const { id, externalId, traits, anonymousId, deviceId, tab, restored, sent } = value
  const valid =
    isText(id) &&
    isText(externalId) &&
    isObject(traits) &&
    typeof anonymousId === 'string' &&
    isText(tab) &&
    (deviceId === undefined || isText(deviceId)) &&
    (restored === undefined || restored === true) &&
    (sent === undefined || sent === true)
  return valid ? (value as unknown as KeptCall) : null
}

/** The calls in a stored value, 'foreign' for another format, or null when it can't be read. */
const readKept = (raw: string): KeptCall[] | 'foreign' | null => {
  let value: unknown
  try {
    value = JSON.parse(raw)
  } catch {
    return null
  }
  if (!isObject(value) || !Number.isInteger(value.format)) {
    return null
  }
  if (value.format !== FORMAT) {
    return 'foreign'
  }
  const { calls } = value
  if (Object.keys(value).length !== 2 || !Array.isArray(calls) || calls.length > MAX_CALLS) {
    return null
  }
  const read = calls.map(readCall)
  return read.every(call => call !== null) ? (read as KeptCall[]) : null
}

/**
 * The kept calls under `key`, on raw localStorage: origin-local like the queue and the tab registry, and
 * never a cookie. When storage is unavailable or throws, the calls are kept in memory for this page.
 */
export const createKeptStore = (key: string): KeptStore => {
  let memory: readonly KeptCall[] | null = null
  const toMemory = (calls: readonly KeptCall[]): void => {
    if (!memory) {
      log.debug('localStorage is unavailable; identify() calls are kept in memory for this page only.')
    }
    memory = calls
  }
  if (!isStorageAvailable()) {
    toMemory([])
  }
  return {
    get available() {
      return memory === null
    },
    load() {
      if (memory) {
        return memory
      }
      try {
        const raw = localStorage.getItem(key)
        const read = raw === null ? [] : readKept(raw)
        if (read !== null) {
          return read
        }
        localStorage.removeItem(key)
        log.debug('A stored identify() could not be read; it was dropped.')
      } catch {
        toMemory([])
      }
      return []
    },
    save(calls) {
      if (!memory) {
        try {
          if (calls.length === 0) {
            localStorage.removeItem(key)
          } else {
            localStorage.setItem(key, JSON.stringify({ format: FORMAT, calls }))
          }
          return true
        } catch {
          // A full quota mid-page: from here on this page keeps its calls in memory.
        }
      }
      toMemory(calls)
      return false
    },
  }
}
