import { type DescMessage, type DescMethodUnary, type MessageShape } from '@bufbuild/protobuf';
import type { Answerer, Endpoints } from './endpoints.js';
/**
 * Timeout for one-shot RPCs (`identify`, push `subscribe`), which unlike batched events are never
 * retried: aborting a cold-started backend at the 5s batch default would lose them permanently. For
 * the same reason a call with it always asks both addresses.
 */
export declare const ONE_SHOT_TIMEOUT_MS = 15000;
/**
 * The gRPC status codes, shared by the producer here and `batch.ts`'s permanent-vs-transient set so
 * the two tables cannot drift. A frozen object rather than a `const enum` because the esbuild-based
 * (per-file) test transform cannot inline enum members across files.
 */
export declare const GrpcCode: {
    readonly Canceled: 1;
    readonly Unknown: 2;
    readonly InvalidArgument: 3;
    readonly DeadlineExceeded: 4;
    readonly NotFound: 5;
    readonly AlreadyExists: 6;
    readonly PermissionDenied: 7;
    readonly ResourceExhausted: 8;
    readonly FailedPrecondition: 9;
    readonly Aborted: 10;
    readonly OutOfRange: 11;
    readonly Unimplemented: 12;
    readonly Internal: 13;
    readonly Unavailable: 14;
    readonly DataLoss: 15;
    readonly Unauthenticated: 16;
};
export type GrpcCode = (typeof GrpcCode)[keyof typeof GrpcCode];
/**
 * Server rejections and network/timeout failures, carrying a numeric gRPC code the batch layer
 * classifies. Network drops and timeouts surface as transient codes with the original error as
 * `cause`. Replaces `@connectrpc/connect`'s `ConnectError`.
 *
 * Deliberately not every failure: a 2xx body that isn't protobuf and a `toBinary` bug surface raw,
 * so `batch.ts` (non-`RpcError` → permanent) drops them instead of retrying the same bad call.
 */
export declare class RpcError extends Error {
    readonly code: GrpcCode;
    readonly cause?: unknown;
    constructor(message: string, code: GrpcCode, cause?: unknown);
}
/** What came back from an address. `error` is what the call fails with if it goes by that. */
export interface Reply {
    readonly from: Answerer;
    readonly error?: unknown;
}
/**
 * Tells who gave this answer. A 2xx that isn't what the call asked for is somebody else's page (a captive portal, a CDN
 * health page): fromBinary would fail on it with a cryptic wire-format error, and an upload, which reads no body, would
 * take it for success. With another address to ask, an answer has to say what it is, or a server that answers everything
 * with an empty 200 would swallow events unnoticed.
 */
export declare const readReply: (res: Response, path: string, hasFallback: boolean, isSecond: boolean) => Promise<Reply>;
/** Headers for a Connect binary-codec request, shared by `connectFetch` and `transport.beacon`. */
export declare const connectHeaders: (apiKey: string) => Record<string, string>;
export declare const supportsKeepalive: () => boolean;
/** Whether the browser can keep a request with `bytes` more alive once the page is gone. */
export declare const fitsKeepalive: (bytes: number) => boolean;
/** Reserves `bytes` of the page's keepalive budget; false when they don't fit. */
export declare const reserveKeepalive: (bytes: number) => boolean;
export declare const releaseKeepalive: (bytes: number) => void;
/**
 * Calls a Connect endpoint: `path` is `<service>/<method>`, plus the query of a GET. `read` turns the 2xx
 * response into the result, inside the same timeout. Where Pug gives no answer, the other address is asked, if there
 * is one.
 *
 * Throws an {@link RpcError} for server rejections, network drops and timeouts, or the raw error for
 * a permanent local failure the batch layer must not retry, such as an abort by `init.signal`.
 */
export declare const connectFetch: <T>(endpoints: Endpoints, apiKey: string, path: string, init: Omit<RequestInit, 'headers'>, read: (res: Response) => Promise<T>, timeoutMs?: number, onSecondTry?: () => void) => Promise<T>;
/**
 * A unary RPC over the Connect protocol with the binary codec: hand-rolled `fetch` replacing
 * `@connectrpc/connect-web` to shrink the bundle, on the same wire format `transport.beacon` uses.
 * Throws as {@link connectFetch} does.
 *
 * With `onSecondTry` the request outlives the page, if it fits the budget. It runs when such a request goes on to the
 * other address.
 */
export declare const unaryCall: <I extends DescMessage, O extends DescMessage>(endpoints: Endpoints, apiKey: string, method: DescMethodUnary<I, O>, message: MessageShape<I>, timeoutMs?: number, onSecondTry?: () => void) => Promise<MessageShape<O>>;
