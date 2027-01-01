import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as sdk from './index.js'

const fail = () => {
  throw new Error('of the page')
}

const ODD = [
  undefined,
  null,
  7,
  '',
  'x',
  Symbol('s'),
  10n,
  fail,
  [],
  {},
  Object.create(null),
  { toString: fail, toJSON: fail },
  new Proxy({}, { get: fail, has: fail, ownKeys: fail, getOwnPropertyDescriptor: fail }),
]

const OPTIONS = [
  'apiKey',
  'autoCapture',
  'batch',
  'beforeSend',
  'crossSubdomainTracking',
  'debug',
  'dryRun',
  'endpoint',
  'excludeAutomatedBrowsers',
  'fallbackEndpoint',
  'maxAgeDays',
  'redactUrlParams',
  'session',
  'sessionReplay',
  'trackingConsent',
]

type Call = (...args: unknown[]) => unknown

const functions = Object.entries(sdk).filter(([, value]) => typeof value === 'function')

describe('no public function throws, whatever the page passes', () => {
  const start = (more = {}) => (sdk.init as Call)('proj', { apiKey: 'k', trackingConsent: 'granted', ...more })
  const onError = vi.fn()

  beforeEach(() => {
    vi.useFakeTimers()
    vi.stubGlobal(
      'fetch',
      vi.fn(() => Promise.reject(new Error('offline'))),
    )
    for (const method of ['debug', 'warn', 'error'] as const) {
      vi.spyOn(console, method).mockImplementation(() => {})
    }
    window.addEventListener('error', onError)
  })

  afterEach(async () => {
    window.dispatchEvent(new Event('beforeunload'))
    window.dispatchEvent(new Event('pagehide'))
    await vi.runAllTimersAsync()
    sdk.destroy()
    window.removeEventListener('error', onError)
    vi.useRealTimers()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
    expect(onError).not.toHaveBeenCalled()
  })

  it.each(functions)('%s()', async (_name, fn) => {
    for (const isRunning of [false, true]) {
      for (const args of [
        [],
        ...ODD.flatMap(odd => [[odd], ['x', odd], ['x', { v: odd }], ['x', { $passive: odd }], ['x', {}, odd]]),
      ]) {
        sdk.destroy()
        if (isRunning) {
          start()
        }
        await (fn as Call)(...args)
      }
    }
  })

  it.each(functions)('%s() when the browser fails it', async (_name, fn) => {
    for (const isRunning of [false, true]) {
      if (isRunning) {
        start()
      }
      const spies = [
        vi.spyOn(Date, 'now'),
        vi.spyOn(crypto, 'getRandomValues'),
        vi.spyOn(localStorage, 'getItem'),
        ...[document, window].flatMap(on => [vi.spyOn(on, 'addEventListener'), vi.spyOn(on, 'removeEventListener')]),
      ]
      for (const spy of spies) {
        spy.mockImplementation(fail)
      }
      await (fn as Call)('x', { apiKey: 'k' })
      for (const spy of spies) {
        spy.mockRestore()
      }
    }
  })

  it.each(OPTIONS)('init() with an odd %s, nor what is called after it', async option => {
    for (const odd of ODD) {
      start({ [option]: odd })
      sdk.track('x')
      await sdk.identify('user')
      sdk.destroy()
    }
  })
})
