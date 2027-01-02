/**
 * Uploads chunks one at a time and in order, except on a page being left: the server takes a session's start
 * from the first chunk to arrive. A chunk stays queued until it is acknowledged, and resending one is safe,
 * since it overwrites itself. `onGiveUp` runs when no upload can succeed any more, with whether that is
 * ordinary. `onRetry` runs at the first failure of a run. `leaving` has the size of all keepalive requests
 * under way, those of other queues included, and those for a chunk that its ordinary upload has taken off the queue.
 */
export declare const createUploadQueue: (upload: (body: Uint8Array<ArrayBuffer>, keepalive: boolean) => Promise<void>, onGiveUp: (reason: unknown, isOrdinary: boolean) => void, onRetry: (reason: unknown) => void, leaving: {
    bytes: number;
}) => {
    add: (body: Uint8Array<ArrayBuffer>, isOptional?: boolean) => void;
    /**
     * Sends what is queued so that it survives the page closing, all at once, since nothing here runs after
     * that. Stops at the first chunk that does not fit: the chunks after it cannot be played without it. An
     * optional one is left to its ordinary upload, so that it takes no room from them.
     */
    flush: () => void;
    clear: () => void;
    isEmpty: () => boolean;
};
