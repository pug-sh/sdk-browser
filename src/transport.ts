import { create, toBinary } from '@bufbuild/protobuf'
import type { Endpoints } from './endpoints.js'
import { BatchCreateRequestSchema, type Event, EventsService } from './gen/sdk/events/v1/events_pb.js'
import { log } from './logger.js'
import {
  connectHeaders,
  fitsKeepalive,
  type Reply,
  readReply,
  releaseKeepalive,
  reserveKeepalive,
  supportsKeepalive,
  unaryCall,
} from './rpc.js'

const BATCH_CREATE = 'sdk.events.v1.EventsService/BatchCreate'

const serialize = (events: Event[]) => toBinary(BatchCreateRequestSchema, create(BatchCreateRequestSchema, { events }))

export const createTransport = (endpoints: Endpoints, apiKey: string) => {
  // With one address there is nowhere else to go, so any answer counts as delivered.
  const whoAnswered = async (res: Response, isSecond: boolean): Promise<Reply> =>
    endpoints.hasFallback ? readReply(res, BATCH_CREATE, true, isSecond) : { from: 'pug' }

  return {
    send: (event: Event) =>
      unaryCall(
        endpoints,
        apiKey,
        EventsService.method.batchCreate,
        create(BatchCreateRequestSchema, { events: [event] }),
      ),
    /**
     * The one that finds out which address answers outlives the page, which may close before it knows. `onSecondTry`
     * runs when that one goes on to the other address.
     */
    sendBatch: (events: Event[], onSecondTry: () => void) =>
      unaryCall(
        endpoints,
        apiKey,
        EventsService.method.batchCreate,
        create(BatchCreateRequestSchema, { events }),
        undefined,
        endpoints.isUndecided() ? onSecondTry : undefined,
      ),
    /** Whether a request with these events outlives the page. A page that closes cuts any other one off. */
    canOutlivePage: (events: Event[]): boolean => {
      try {
        return fitsKeepalive(serialize(events).byteLength)
      } catch {
        return false // sendBatch() reports what is wrong with them
      }
    },
    /**
     * Hands the batch to the browser so it survives the page closing. Returns whether the browser
     * accepted it, not whether it was delivered. `onRejected` runs if an accepted keepalive request
     * then fails without reaching the server, while the page is still alive to run it. With a second
     * address that includes an answer that isn't Pug's.
     */
    beacon: (events: Event[], onRejected?: () => void) => {
      let reserved = 0
      try {
        const bytes = serialize(events)
        const address = endpoints.farewell()
        if (supportsKeepalive()) {
          if (!reserveKeepalive(bytes.byteLength)) {
            return false
          }
          reserved = bytes.byteLength
          // Not sendBeacon: it always sends cookies, and the SDK endpoints answer CORS with a wildcard
          // origin, so the browser blocks its preflight. A keepalive fetch can omit credentials.
          fetch(address.url(BATCH_CREATE), {
            method: 'POST',
            keepalive: true,
            credentials: 'omit',
            headers: connectHeaders(apiKey),
            body: bytes,
          })
            .then(res => whoAnswered(res, address.isSecond))
            .catch((error: unknown) => ({ from: 'nobody' as const, error }))
            .then(({ from, error }) => {
              address.note(from, error)
              if (from !== 'pug') {
                log.debug('keepalive flush failed:', error)
                onRejected?.()
              }
            })
            .finally(() => releaseKeepalive(bytes.byteLength))
            .catch((err: unknown) => log.error('handling a failed keepalive flush failed:', err))
          return true
        }
        if (typeof navigator === 'undefined' || !navigator.sendBeacon) {
          return false
        }
        // sendBeacon cannot carry headers, so the API key rides a query param.
        const blob = new Blob([bytes], { type: 'application/proto' })
        return navigator.sendBeacon(address.url(`${BATCH_CREATE}?api_key=${encodeURIComponent(apiKey)}`), blob)
      } catch (err) {
        // The page's own fetch can throw at once, and then there is no request that gives the bytes back.
        releaseKeepalive(reserved)
        log.error('beacon serialization/send failed:', err)
        return false
      }
    },
  }
}
