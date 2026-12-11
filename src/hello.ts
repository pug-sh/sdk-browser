import { log } from './logger.js'
import { REQUIRES } from './protocol.generated.js'
import { GrpcCode, getJson, RpcError } from './rpc.js'
import { SDK_VERSION } from './version.js'

/** A package every send needs, from protocol.json. */
type Pkg = keyof typeof REQUIRES

// The operation each package carries, as the hold messages name it. Typed off REQUIRES, so a package
// protocol.json gains or loses without the code following fails to compile.
const OPS: Record<Pkg, string> = { 'sdk.events.v1': 'events', 'sdk.profiles.v1': 'identify' }

type Entry = { readonly name: string; readonly minor?: number; readonly status?: string; readonly sunsetDate?: string }

/**
 * The server's answer to CheckCompatibility, asked before the first send: which packages it serves, at which
 * minor. A package the answer doesn't let run is held: kept, not sent, and logged once.
 */
export interface Hello {
  /** Sends the first ask, through the HTTP cache, or after `pause()` asks again past it. Idempotent. */
  start(): void
  /** Stops asking, timers included, until `start()`. An ask already in flight still lands. */
  pause(): void
  /** Whether the answer lets `pkg` run. Re-asks in the background once the answer is an hour old. */
  may(pkg: Pkg): boolean
  /** `may(pkg)`, or with no answer yet, whether the page's first ask is still in flight. */
  mayBeacon(pkg: Pkg): boolean
  /** Starts the first ask; settles once it has answered or failed, or on destroy. */
  ready(): Promise<void>
  /** Asks now, past the HTTP cache, or joins the ask in flight; true when that brought an answer. */
  recheck(): Promise<boolean>
  /** Runs `fn` after every settled ask. */
  onChange(fn: () => void): void
  /** Stops asking; an answer still in flight is ignored. */
  destroy(): void
}

const LINK = 'https://compat.pugs.dev/#'
// The server answered CheckCompatibility with unimplemented: it is older than CheckCompatibility.
const OLDER = 'older'
const FIVE_MINUTES = 300_000
const HOUR = 3_600_000

// +-20%, so the pages a deploy restarted don't all ask again in step.
const jitter = (ms: number): number => Math.round(ms * (0.8 + 0.4 * Math.random()))

export const createHello = (endpoint: string, queueCap: () => number): Hello => {
  let answer: Map<unknown, Entry> | typeof OLDER | undefined
  let answeredAt = 0
  let failures = 0
  let inFlight: Promise<boolean> | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  let started = false
  let paused = false
  let destroyed = false
  let settleFirst = (): void => {}
  const first = new Promise<void>(resolve => {
    settleFirst = resolve
  })
  const listeners: (() => void)[] = []
  // Packages whose operation has asked to run: only those get a hold message.
  const asked = new Set<Pkg>()
  const logged = new Map<Pkg, string>()
  const warned = new Set<Pkg>()

  const verdict = (pkg: Pkg): { run: boolean; text?: string; entry?: Entry } => {
    const hold = (why: string) => ({ run: false, text: `holding ${OPS[pkg]}: ${why}` })
    const sdk = `sdk-browser ${SDK_VERSION}`
    if (answer === undefined) {
      // Silent until the third failure in a row: a page often goes offline for a moment.
      return failures < 3
        ? { run: false }
        : hold(
            `no answer from ${endpoint}; the server is unreachable or older than ${sdk} supports. Retrying. ${LINK}sdk-browser`,
          )
    }
    const keep = `${
      pkg === 'sdk.profiles.v1'
        ? 'The latest identify is kept'
        : `They are kept (up to ${queueCap()}; cookieless ones only until the page closes)`
    } and sent once the server is upgraded. ${LINK}sdk-browser`
    if (answer === OLDER) {
      return hold(`this server doesn't answer CheckCompatibility, so it is older than ${sdk} supports. ${keep}`)
    }
    const entry = answer.get(pkg)
    const need = `${sdk} needs minor ${REQUIRES[pkg]} or later. ${keep}`
    if (!entry) {
      return hold(`this server doesn't serve ${pkg} yet, and ${need}`)
    }
    switch (entry.status) {
      case 'PACKAGE_STATUS_SERVED':
      case 'PACKAGE_STATUS_DEPRECATED':
        return (entry.minor ?? 0) >= REQUIRES[pkg]
          ? { run: true, entry }
          : hold(`this server serves ${pkg} minor ${entry.minor ?? 0}, and ${need}`)
      case 'PACKAGE_STATUS_DISABLED':
        return hold(`this server has ${pkg} turned off. ${LINK}${pkg}`)
      case 'PACKAGE_STATUS_REMOVED':
        return hold(`this server no longer serves ${pkg}; upgrade sdk-browser past ${SDK_VERSION}. ${LINK}${pkg}`)
    }
    // A status newer than this release, or none: holding loses nothing, running might.
    return hold(`this server marks ${pkg} with a status ${sdk} doesn't know; upgrade sdk-browser. ${LINK}${pkg}`)
  }

  // Logs a hold once per text, its end once, and a deprecation once; returns whether pkg may run.
  const report = (pkg: Pkg): boolean => {
    const { run, text, entry } = verdict(pkg)
    const was = logged.get(pkg)
    if (text !== undefined && text !== was) {
      log.error(text)
      logged.set(pkg, text)
    }
    if (entry) {
      if (was !== undefined) {
        logged.delete(pkg)
        log.info(`the server now serves ${pkg} minor ${entry.minor}; sending held ${OPS[pkg]}.`)
      }
      if (entry.status === 'PACKAGE_STATUS_DEPRECATED' && !warned.has(pkg)) {
        warned.add(pkg)
        log.warn(
          `${entry.sunsetDate ? `pug releases from ${entry.sunsetDate} may stop serving ${pkg}` : `this server has deprecated ${pkg}`}; upgrade sdk-browser. ${LINK}${pkg}`,
        )
      }
    }
    return run
  }

  const schedule = (ms: number): void => {
    if (paused) {
      return
    }
    timer = setTimeout(() => {
      timer = undefined
      void ask(true)
    }, jitter(ms))
  }

  // Settles true once an answer landed, false when the ask failed or destroy() came first.
  const ask = (fresh: boolean): Promise<boolean> => {
    started = true
    clearTimeout(timer)
    timer = undefined
    inFlight = (async () => {
      let outcome: typeof answer
      try {
        const body = await getJson(
          endpoint,
          'public.protocol.v1.ProtocolService/CheckCompatibility',
          { sdk: 'sdk-browser', sdkVersion: SDK_VERSION, requiredMinors: REQUIRES },
          { fresh },
        )
        // A 2xx JSON body without the packages list (a proxy's own answer) is a failure, not an answer.
        const packages = (body as { packages?: unknown } | null)?.packages
        if (Array.isArray(packages)) {
          outcome = new Map(packages.map((entry: Entry) => [entry.name, entry]))
        }
      } catch (err) {
        if (err instanceof RpcError && err.code === GrpcCode.Unimplemented) {
          outcome = OLDER
        }
      }
      if (destroyed) {
        return false
      }
      inFlight = undefined
      if (outcome === undefined) {
        // A failed refresh keeps the last answer.
        failures++
        schedule(Math.min(5000 * 2 ** (failures - 1), FIVE_MINUTES))
      } else {
        failures = 0
        answer = outcome
        answeredAt = Date.now()
        if ((Object.keys(REQUIRES) as Pkg[]).some(pkg => !verdict(pkg).run)) {
          schedule(FIVE_MINUTES)
        }
      }
      for (const pkg of asked) {
        report(pkg)
      }
      settleFirst()
      for (const fn of listeners) {
        try {
          fn()
        } catch (err) {
          log.error('Resuming after CheckCompatibility failed:', err)
        }
      }
      return outcome !== undefined
    })()
    return inFlight
  }

  return {
    start: () => {
      if (!destroyed && (!started || (paused && !inFlight))) {
        void ask(started)
      }
      paused = false
    },
    pause: () => {
      paused = true
      clearTimeout(timer)
      timer = undefined
    },
    may: pkg => {
      if (destroyed) {
        return false
      }
      asked.add(pkg)
      // Timers sleep in a background tab, so the hourly re-ask rides on the next send instead.
      if (answer !== undefined && !paused && !inFlight && timer === undefined && Date.now() - answeredAt >= HOUR) {
        void ask(true)
      }
      return report(pkg)
    },
    mayBeacon: pkg =>
      !destroyed && (answer === undefined ? failures === 0 && inFlight !== undefined : verdict(pkg).run),
    ready() {
      this.start()
      return first
    },
    recheck: () => (destroyed || paused ? Promise.resolve(false) : (inFlight ?? ask(true))),
    onChange: fn => {
      listeners.push(fn)
    },
    destroy: () => {
      destroyed = true
      clearTimeout(timer)
      timer = undefined
      listeners.length = 0
      settleFirst()
    },
  }
}
