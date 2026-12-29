import type { GrpcCode } from '../rpc.js'

const BACKOFF_MS = 1000
const MAX_BACKOFF_MS = 60_000
// About five minutes. Past it, resending would only spend the visitor's data.
const MAX_FAILURES = 10
const MAX_BACKLOG_BYTES = 4 * 1024 * 1024
// Browsers allow a page 64 KiB of keepalive requests at a time, and the events' farewell needs its share.
const MAX_KEEPALIVE_BYTES = 32 * 1024

const codes = (named: Partial<typeof GrpcCode>): ReadonlySet<unknown> => new Set(Object.values(named))

const RETRYABLE = codes({ Unknown: 2, DeadlineExceeded: 4, Aborted: 10, Internal: 13, Unavailable: 14 })
// How the server ordinarily says no: a crawler, the day's budget spent, recording off or its cap reached.
const REFUSED = codes({ PermissionDenied: 7, ResourceExhausted: 8, FailedPrecondition: 9 })

interface Item {
  readonly body: Uint8Array<ArrayBuffer>
  readonly isOptional: boolean
  leaving: boolean
}

/**
 * Uploads chunks one at a time and in order, except on a page being left: the server takes a session's start
 * from the first chunk to arrive. A chunk stays queued until it is acknowledged, and resending one is safe,
 * since it overwrites itself. `onGiveUp` runs when no upload can succeed any more, with whether that is
 * ordinary. `onRetry` runs at the first failure of a run. `leaving` has the size of all keepalive requests
 * under way, those of other queues included, and those for a chunk that its ordinary upload has taken off the queue.
 */
export const createUploadQueue = (
  upload: (body: Uint8Array<ArrayBuffer>, keepalive: boolean) => Promise<void>,
  onGiveUp: (reason: unknown, isOrdinary: boolean) => void,
  onRetry: (reason: unknown) => void,
  leaving: { bytes: number },
) => {
  let queue: Item[] = []
  let sending = false
  let failures = 0
  let lastFailure: unknown
  let retryTimer: ReturnType<typeof setTimeout> | undefined

  const clear = (): void => {
    queue = []
  }

  const giveUp = (reason: unknown, isOrdinary: boolean): void => {
    clear()
    onGiveUp(reason, isOrdinary)
  }

  const send = async (item: Item, keepalive: boolean): Promise<void> => {
    try {
      await upload(item.body, keepalive)
      failures = 0
      lastFailure = undefined
      queue = queue.filter(queued => queued !== item)
    } catch (err) {
      // Its other copy may have arrived meanwhile, or the queue been cleared.
      if (!queue.includes(item)) {
        return
      }
      const code = (err as { code?: unknown } | null)?.code
      const isRetryable = RETRYABLE.has(code)
      // A keepalive does not count: several go at once, each time the page is hidden.
      if (!isRetryable || (!keepalive && ++failures > MAX_FAILURES)) {
        giveUp(err, isRetryable || REFUSED.has(code))
        return
      }
      if (lastFailure === undefined) {
        onRetry(err)
      }
      lastFailure = err
      clearTimeout(retryTimer)
      retryTimer = setTimeout(
        () => {
          retryTimer = undefined
          void pump()
        },
        Math.min(BACKOFF_MS * 2 ** (failures - 1), MAX_BACKOFF_MS),
      )
    }
  }

  const pump = async (): Promise<void> => {
    if (sending) {
      return
    }
    sending = true
    while (queue[0] && !queue[0].leaving && retryTimer === undefined) {
      await send(queue[0], false)
    }
    sending = false
  }

  return {
    add: (body: Uint8Array<ArrayBuffer>, isOptional = false): void => {
      queue.push({ body, isOptional, leaving: false })
      if (queue.reduce((total, item) => total + item.body.length, 0) > MAX_BACKLOG_BYTES) {
        giveUp(lastFailure ?? new Error('uploads are not getting through'), true)
        return
      }
      // Not at once: on a page being left, flush() follows and would send this a second time.
      queueMicrotask(pump)
    },
    /**
     * Sends what is queued so that it survives the page closing, all at once, since nothing here runs after
     * that. Stops at the first chunk that does not fit: the chunks after it cannot be played without it. An
     * optional one is left to its ordinary upload, so that it takes no room from them.
     */
    flush: (): void => {
      for (const item of queue) {
        if (item.leaving || item.isOptional) {
          continue
        }
        if (leaving.bytes + item.body.length > MAX_KEEPALIVE_BYTES) {
          return
        }
        item.leaving = true
        leaving.bytes += item.body.length
        void send(item, true).then(() => {
          item.leaving = false
          leaving.bytes -= item.body.length
          void pump()
        })
      }
    },
    clear,
    isEmpty: (): boolean => queue.length === 0,
  }
}
