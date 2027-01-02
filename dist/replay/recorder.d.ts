import type { RecordingTrigger } from '../gen/common/v1/recording_pb.js';
import type { log } from '../logger.js';
export interface RecordedSession {
    readonly sessionId: string;
    readonly startTime: number;
    readonly distinctId: string;
    readonly trigger: RecordingTrigger;
    readonly maskAllText: boolean;
}
/**
 * All the recorder needs of the SDK. Passed in rather than imported: on the CDN the recorder is a second
 * file, with its own copy of every module it imports and none of their state.
 */
export interface ReplayHost {
    /** The session to record, or null while there is none, which includes consent being withdrawn. */
    readonly session: () => RecordedSession | null;
    readonly upload: (body: Uint8Array<ArrayBuffer>, keepalive: boolean) => Promise<void>;
    /** The size of all keepalive requests under way. A recorder stopped just before shares the browser's limit. */
    readonly leaving: {
        bytes: number;
    };
    readonly scrubUrl: (url: string) => string;
    /** For the addresses of pages. Throws when the integrator's function for them fails, which ends the recording. */
    readonly maskPageUrl: (url: string) => string;
    readonly getSafeLinkTarget: (el: Element) => string | undefined;
    readonly log: typeof log;
}
export interface Recorder {
    /** Told of every event the SDK tracks, to begin with the session's first, and to count rage and dead clicks. */
    readonly onTrack: (kind: string) => void;
    /** Stops for good. `discard` drops what is not uploaded yet instead of sending it, also after an earlier stop. */
    readonly stop: (discard: boolean) => void;
    /** Whether nothing is left to upload. */
    readonly isDone: () => boolean;
}
export declare const startRecording: (host: ReplayHost) => Recorder;
