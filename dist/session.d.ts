import { type PersistentStore } from './persistence.js';
import type { GrantedGate } from './tracking-consent.js';
interface StoredState {
    readonly sessionId: string;
    readonly startTime: number;
    readonly lastActivityTime: number;
    readonly deviceId: string;
    /** The `RecordingTrigger` that started recording this session, when the project's share did not pick it. */
    readonly replayTrigger?: number;
}
export interface SessionConfig {
    readonly idleTimeoutMinutes?: number | undefined;
    readonly maxSessionMinutes?: number | undefined;
}
export declare const configureSession: (projectId: string, sessionConfig: SessionConfig | undefined, persistentStore: PersistentStore | null | undefined, isGranted: GrantedGate) => void;
export declare const rotate: () => void;
export declare const resolveSessionId: () => string;
/** Gives an event its session id. Only an event that isn't passive begins a session or keeps one going. */
export type DeferredSessionId = (isPassive: boolean, eventId: string) => string;
/**
 * For an event on its way to `beforeSend`, which has a say in whether it is passive. So this only looks at the session
 * that is running, and the function it returns settles the rest. A passive event outside a session gets its own id.
 * @see docs/design-notes/session.md#passive-events
 */
export declare const deferSessionId: () => DeferredSessionId;
/** For a page view that waits for its title: by the time it's sent, the session could have run out. */
export declare const keepSessionAlive: () => void;
/**
 * This tab's session, or null before the first event and once it has expired. After a rotate() or
 * resetIdentity(), no event has carried it yet. Never starts, extends or re-reads one, so recording a
 * session cannot keep it alive.
 */
export declare const currentSession: () => StoredState | null;
/** Kept in the session itself, so its other pages and tabs record too and every teardown clears it. */
export declare const setReplayTrigger: (replayTrigger: number) => void;
/**
 * Resets both session and device ID — call on logout. Returns false when the reset could not be made
 * durable: both failure arms log and return rather than throw, so a catch-only guard in reset()
 * reported success while the previous user's ids were still on the device.
 */
export declare const resetIdentity: () => boolean;
export declare const clearSession: () => boolean;
export declare const destroySession: () => void;
export {};
