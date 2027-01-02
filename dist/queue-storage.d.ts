import { type Event } from './gen/sdk/events/v1/events_pb.js';
/**
 * What one queue's `purge()` reports, and what `PurgeResult` is aggregated from: `ok` is whether the
 * queue left the device, `dropped` how many events that cost.
 *
 * Declared and annotated on both implementations rather than inferred, for the reason `PurgeResult`
 * itself is declared: an inferred producer shape lets one queue grow or rename a field while the
 * other does not, and the aggregate reads whichever members happen to line up. That is the same
 * structural drift `PurgeResult` exists to prevent, one level down.
 */
export interface QueuePurgeResult {
    readonly ok: boolean;
    readonly dropped: number;
}
export declare const createMemoryQueueStorage: (maxQueueSize: number) => {
    push: (event: Event) => void;
    lock: (limit: number) => Event[];
    commit: () => void;
    peekUnlocked: () => Event[];
    rollback: () => number;
    dispose: () => void;
    sync: () => void;
    takeOffDisk: () => void;
    purge: () => QueuePurgeResult;
    readonly size: number;
};
export declare const createDefaultQueueStorage: (key: string, maxQueueSize: number, persistent: boolean) => {
    push: (event: Event) => void;
    lock: (limit: number) => Event[];
    commit: () => void;
    peekUnlocked: () => Event[];
    rollback: () => void;
    /**
     * Takes the locked events off the disk, once their request outlives the page: the next page would send them again.
     * They stay in the buffer, and a rollback writes them back. What another page has stored is left alone.
     *
     * `rest` is what a page being left sends besides. It goes to the same address, so it leaves the disk if they did.
     * @see docs/design-notes/fallback-endpoint.md#a-page-that-is-left-while-its-first-batch-waits
     */
    takeOffDisk: (rest?: Event[]) => void;
    dispose: () => void;
    /**
     * Flushes the buffer to disk now, ahead of the 1s debounce. For the beacon-failure paths on
     * page hide: events younger than the debounce exist only in memory, and the pending timer dies
     * with the page — so "remain in the persisted queue" was false for exactly the tail (the click
     * that triggered the navigation) most worth saving.
     */
    sync: () => void;
    /**
     * Consent teardown: drop every queued event and remove the key from the device.
     *
     * Cancels the pending debounce first — otherwise a persist scheduled before the withdrawal
     * fires afterwards and rewrites the very payloads this just removed. Returns false when the key
     * is still readable, so a withdrawal that did not fully land is detectable rather than assumed.
     */
    purge: () => QueuePurgeResult;
    readonly size: number;
};
