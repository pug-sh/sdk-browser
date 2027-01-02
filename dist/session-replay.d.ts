import type { Endpoints } from './endpoints.js';
import type { GrantedGate } from './tracking-consent.js';
/**
 * For a withdrawal, so it cancels the uploads under way too. Not tied to a controller, since the init() that
 * hears of it may have replay off.
 */
export declare const discardStoppedRecordings: () => void;
/**
 * What `init({ sessionReplay })` takes. `maskUrl` is required in the object, so that `{}` cannot turn recording on, and
 * a missing function cannot let addresses through that it was to mask.
 */
export type SessionReplayConfig = boolean | {
    readonly maskUrl: (url: string) => string;
};
/**
 * Decides which sessions are recorded, and runs the recorder during those. The recorder is a separate
 * download, made only once there is a session to record.
 * @see docs/design-notes/session-replay.md
 */
export declare const createSessionReplay: (endpoints: Endpoints, apiKey: string, isGranted: GrantedGate, maskUrl?: ((url: string) => string) | undefined) => {
    /** Told of every event sent with full consent, since any can start a session or trigger its recording. */
    onTrack: (kind: string, sessionId: string) => Promise<void>;
    stop: (discard: boolean) => void;
    destroy: () => void;
};
export type SessionReplay = ReturnType<typeof createSessionReplay>;
