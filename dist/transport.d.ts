import type { Endpoints } from './endpoints.js';
import { type Event } from './gen/sdk/events/v1/events_pb.js';
export declare const createTransport: (endpoints: Endpoints, apiKey: string) => {
    send: (event: Event) => Promise<import("./gen/sdk/events/v1/events_pb.js").BatchCreateResponse>;
    /**
     * The one that finds out which address answers outlives the page, which may close before it knows. `onSecondTry`
     * runs when that one goes on to the other address.
     */
    sendBatch: (events: Event[], onSecondTry: () => void) => Promise<import("./gen/sdk/events/v1/events_pb.js").BatchCreateResponse>;
    /** Whether a request with these events outlives the page. A page that closes cuts any other one off. */
    canOutlivePage: (events: Event[]) => boolean;
    /**
     * Hands the batch to the browser so it survives the page closing. Returns whether the browser
     * accepted it, not whether it was delivered. `onRejected` runs if an accepted keepalive request
     * then fails without reaching the server, while the page is still alive to run it. With a second
     * address that includes an answer that isn't Pug's.
     */
    beacon: (events: Event[], onRejected?: () => void) => boolean;
};
