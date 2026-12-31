import { type DescMessage, type DescMethodUnary, fromBinary, type MessageShape, toBinary } from '@bufbuild/protobuf'
import type { Answerer, Endpoints } from './endpoints.js'
import { log } from './logger.js'

const DEFAULT_TIMEOUT_MS = 5000

/**
 * Timeout for one-shot RPCs (`identify`, push `subscribe`), which unlike batched events are never
 * retried: aborting a cold-started backend at the 5s batch default would lose them permanently. For
 * the same reason a call with it always asks both addresses.
 */
export const ONE_SHOT_TIMEOUT_MS = 15000

/**
 * The gRPC status codes, shared by the producer here and `batch.ts`'s permanent-vs-transient set so
 * the two tables cannot drift. A frozen object rather than a `const enum` because the esbuild-based
 * (per-file) test transform cannot inline enum members across files.
 */
export const GrpcCode = {
  Canceled: 1,
  Unknown: 2,
  InvalidArgument: 3,
  DeadlineExceeded: 4,
  NotFound: 5,
  AlreadyExists: 6,
  PermissionDenied: 7,
  ResourceExhausted: 8,
  FailedPrecondition: 9,
  Aborted: 10,
  OutOfRange: 11,
  Unimplemented: 12,
  Internal: 13,
  Unavailable: 14,
  DataLoss: 15,
  Unauthenticated: 16,
} as const
export type GrpcCode = (typeof GrpcCode)[keyof typeof GrpcCode]

// Connect encodes errors as JSON with a *string* code; map it back to the numeric one.
const CONNECT_CODE_TO_NUMBER: Record<string, GrpcCode> = {
  canceled: GrpcCode.Canceled,
  unknown: GrpcCode.Unknown,
  invalid_argument: GrpcCode.InvalidArgument,
  deadline_exceeded: GrpcCode.DeadlineExceeded,
  not_found: GrpcCode.NotFound,
  already_exists: GrpcCode.AlreadyExists,
  permission_denied: GrpcCode.PermissionDenied,
  resource_exhausted: GrpcCode.ResourceExhausted,
  failed_precondition: GrpcCode.FailedPrecondition,
  aborted: GrpcCode.Aborted,
  out_of_range: GrpcCode.OutOfRange,
  unimplemented: GrpcCode.Unimplemented,
  internal: GrpcCode.Internal,
  unavailable: GrpcCode.Unavailable,
  data_loss: GrpcCode.DataLoss,
  unauthenticated: GrpcCode.Unauthenticated,
}

/**
 * Server rejections and network/timeout failures, carrying a numeric gRPC code the batch layer
 * classifies. Network drops and timeouts surface as transient codes with the original error as
 * `cause`. Replaces `@connectrpc/connect`'s `ConnectError`.
 *
 * Deliberately not every failure: a 2xx body that isn't protobuf and a `toBinary` bug surface raw,
 * so `batch.ts` (non-`RpcError` → permanent) drops them instead of retrying the same bad call.
 */
export class RpcError extends Error {
  readonly code: GrpcCode
  // Declared explicitly: the ES2020 lib's `Error` has no `cause` (that arrived in ES2022).
  readonly cause?: unknown
  constructor(message: string, code: GrpcCode, cause?: unknown) {
    super(message)
    this.name = 'RpcError'
    this.code = code
    if (cause !== undefined) {
      this.cause = cause
    }
  }
}

// Fallback when the error body isn't Connect JSON — a proxy/CDN/WAF page. Classifying by status
// *class* keeps 4xx permanent; collapsing them to unknown(2) made batch.ts retry forever.
const codeFromHttpStatus = (status: number): GrpcCode => {
  switch (status) {
    case 401:
      return GrpcCode.Unauthenticated
    case 403:
      return GrpcCode.PermissionDenied // e.g. a Cloudflare WAF/bot block
    case 404:
      return GrpcCode.Unimplemented
    case 408: // request timeout
    case 429: // rate limited
      return GrpcCode.Unavailable
  }
  // Any other 4xx is a client/proxy rejection a retry cannot fix.
  return status >= 400 && status < 500 ? GrpcCode.InvalidArgument : GrpcCode.Unavailable
}

/** What came back from an address. `error` is what the call fails with if it goes by that. */
export interface Reply {
  readonly from: Answerer
  readonly error?: unknown
}

// The server puts its name into every refusal, as the domain of a google.rpc.ErrorInfo. A site's own server can speak
// Connect too, and its "unauthenticated" would otherwise drop every batch for good.
const namesPug = (details: unknown): boolean => {
  try {
    return (details as { value: string }[]).some(({ value }) => atob(value).includes('pug.sh'))
  } catch {
    return false // a stranger's details can be anything
  }
}

const readRefusal = async (res: Response, path: string, isSecond: boolean): Promise<Reply> => {
  try {
    // Connect unary errors are JSON: { code: "<string>", message: "<text>" }. A non-Connect JSON
    // body (proxy/CDN) has no known string code and falls back to the HTTP status.
    const body = (await res.json()) as { code?: unknown; message?: unknown; details?: unknown }
    const code = typeof body.code === 'string' ? CONNECT_CODE_TO_NUMBER[body.code] : undefined
    const message = typeof body.message === 'string' ? body.message : `HTTP ${res.status}`
    return {
      from: code ? (isSecond || namesPug(body.details) ? 'pug' : 'stranger') : 'nobody',
      error: new RpcError(message, code ?? codeFromHttpStatus(res.status)),
    }
  } catch (err) {
    // Logged at debug so a truncated real Connect error stays distinguishable from a proxy page.
    log.debug(`RPC ${path}: error body was not Connect JSON:`, err)
    return { from: 'nobody', error: new RpcError(`HTTP ${res.status}`, codeFromHttpStatus(res.status)) }
  }
}

const wantsJson = (path: string): boolean => path.includes('encoding=json')

/**
 * Tells who gave this answer. A 2xx that isn't what the call asked for is somebody else's page (a captive portal, a CDN
 * health page): fromBinary would fail on it with a cryptic wire-format error, and an upload, which reads no body, would
 * take it for success. With another address to ask, an answer has to say what it is, or a server that answers everything
 * with an empty 200 would swallow events unnoticed.
 */
export const readReply = async (
  res: Response,
  path: string,
  hasFallback: boolean,
  isSecond: boolean,
): Promise<Reply> => {
  if (!res.ok) {
    return readRefusal(res, path, isSecond)
  }
  const isJson = wantsJson(path)
  const type = res.headers.get('content-type') ?? ''
  const isAsAsked = type.includes(isJson ? 'json' : 'proto') || (!hasFallback && (isJson || !type))
  return isAsAsked ? { from: 'pug' } : { from: 'nobody', error: new Error(`RPC ${path}: got content-type "${type}"`) }
}

/** Headers for a Connect binary-codec request, shared by `connectFetch` and `transport.beacon`. */
export const connectHeaders = (apiKey: string): Record<string, string> => ({
  'content-type': 'application/proto',
  'connect-protocol-version': '1',
  'x-api-key': apiKey,
})

// Browsers refuse keepalive bodies, and sendBeacon payloads, above 64 KiB in flight per page.
const KEEPALIVE_BODY_LIMIT = 64 * 1024

export const supportsKeepalive = () => typeof Request !== 'undefined' && 'keepalive' in Request.prototype

// Our own pending keepalive bodies. The browser's budget is the page's and rejects asynchronously, after
// the caller has already committed its queue, so a body our own requests would push over the limit
// is refused here instead, while the caller can still choose. Other scripts' requests share
// the budget too; only a rejection can catch those.
let keepaliveBytesInFlight = 0

/** Whether the browser can keep a request with `bytes` more alive once the page is gone. */
export const fitsKeepalive = (bytes: number): boolean =>
  supportsKeepalive() && keepaliveBytesInFlight + bytes <= KEEPALIVE_BODY_LIMIT

/** Reserves `bytes` of the page's keepalive budget; false when they don't fit. */
export const reserveKeepalive = (bytes: number): boolean => {
  if (!fitsKeepalive(bytes)) {
    return false
  }
  keepaliveBytesInFlight += bytes
  return true
}

export const releaseKeepalive = (bytes: number): void => {
  keepaliveBytesInFlight -= bytes
}

/**
 * Calls a Connect endpoint: `path` is `<service>/<method>`, plus the query of a GET. `read` turns the 2xx
 * response into the result, inside the same timeout. Where Pug gives no answer, the other address is asked, if there
 * is one.
 *
 * Throws an {@link RpcError} for server rejections, network drops and timeouts, or the raw error for
 * a permanent local failure the batch layer must not retry, such as an abort by `init.signal`.
 */
export const connectFetch = async <T>(
  endpoints: Endpoints,
  apiKey: string,
  path: string,
  init: Omit<RequestInit, 'headers'>,
  read: (res: Response) => Promise<T>,
  timeoutMs: number = DEFAULT_TIMEOUT_MS,
  onSecondTry?: () => void,
): Promise<T> => {
  const ask = async (url: string, isSecond: boolean): Promise<Reply & { readonly result?: T }> => {
    const controller = new AbortController()
    const abort = () => controller.abort()
    const timer = setTimeout(abort, timeoutMs)
    // Joined by hand: AbortSignal.any() needs Safari 17.4.
    init.signal?.addEventListener('abort', abort)
    if (init.signal?.aborted) {
      abort()
    }
    try {
      const res = await fetch(url, { ...init, headers: connectHeaders(apiKey), signal: controller.signal })
      const reply = await readReply(res, path, endpoints.hasFallback, isSecond)
      return reply.error ? reply : { ...reply, result: await read(res) }
    } catch (err) {
      // A timeout aborts the controller; a network-level rejection throws TypeError. Both are
      // transient, so the batch layer keeps the events queued. The original rides as `cause` so
      // CORS/DNS/mixed-content drops are not all logged alike.
      if (controller.signal.aborted && !init.signal?.aborted) {
        return { from: 'nobody', error: new RpcError('RPC timed out', GrpcCode.DeadlineExceeded, err) }
      }
      if (err instanceof TypeError) {
        return { from: 'nobody', error: new RpcError('network request failed', GrpcCode.Unavailable, err) }
      }
      // What calls itself JSON and isn't came from somebody else. Safari has a DOMException for it, so the name counts.
      // In a call that asks for protobuf this is an error of the page's own fetch, and Pug may have the events already.
      if (wantsJson(path) && (err as Error).name === 'SyntaxError') {
        return { from: 'nobody', error: err }
      }
      // Anything else repeats identically on every retry, so surface it raw and let batch.ts drop it
      // rather than loop every ~5s forever. This is the edge @connectrpc/connect-web classified for us.
      throw err
    } finally {
      clearTimeout(timer)
      init.signal?.removeEventListener('abort', abort)
    }
  }

  let reply!: Awaited<ReturnType<typeof ask>>
  for (const address of endpoints.inOrder(timeoutMs !== ONE_SHOT_TIMEOUT_MS)) {
    if (reply) {
      onSecondTry?.()
    }
    reply = await ask(address.url(path), address.isSecond)
    address.note(reply.from, reply.error)
    if (reply.from === 'pug') {
      break
    }
  }
  if (!reply.error) {
    return reply.result as T
  }
  // With two addresses a page or a stranger says nothing about the events, so they stay queued, also after two 404s.
  throw endpoints.hasFallback && reply.from !== 'pug'
    ? new RpcError('no answer from Pug', GrpcCode.Unavailable, reply.error)
    : reply.error
}

/**
 * A unary RPC over the Connect protocol with the binary codec: hand-rolled `fetch` replacing
 * `@connectrpc/connect-web` to shrink the bundle, on the same wire format `transport.beacon` uses.
 * Throws as {@link connectFetch} does.
 *
 * With `onSecondTry` the request outlives the page, if it fits the budget. It runs when such a request goes on to the
 * other address.
 */
export const unaryCall = async <I extends DescMessage, O extends DescMessage>(
  endpoints: Endpoints,
  apiKey: string,
  method: DescMethodUnary<I, O>,
  message: MessageShape<I>,
  timeoutMs?: number,
  onSecondTry?: () => void,
): Promise<MessageShape<O>> => {
  // Serialized outside connectFetch: a toBinary failure is permanent, and its catch would mislabel
  // it a network drop.
  const body = toBinary(method.input, message)
  const keepalive = onSecondTry !== undefined && reserveKeepalive(body.byteLength)
  try {
    return await connectFetch(
      endpoints,
      apiKey,
      `${method.parent.typeName}/${method.name}`,
      { method: 'POST', body, ...(keepalive && { keepalive }) },
      async res => fromBinary(method.output, new Uint8Array(await res.arrayBuffer())),
      timeoutMs,
      keepalive ? onSecondTry : undefined,
    )
  } finally {
    if (keepalive) {
      releaseKeepalive(body.byteLength)
    }
  }
}
