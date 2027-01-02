import { isPermanentError } from './batch.js';
import { RecordingTrigger } from './gen/common/v1/recording_pb.js';
import { log } from './logger.js';
import { resolveDistinctId } from './profile.js';
import { loadRecorder } from './replay/load.js';
import { connectFetch } from './rpc.js';
import { currentSession, setReplayTrigger } from './session.js';
import { getSafeLinkTarget, scrubResolvedUrl } from './utils.js';
const SERVICE = 'sdk.recordings.v1.RecordingsService/';
const UPLOAD_TIMEOUT_MS = 30000;
const SETTINGS_RETRY_MS = 60000;
// Stopped, but their last chunks may be waiting to be sent again. Withdrawn consent has to reach those too, even
// after a destroy() and another init().
let stoppedRecorders = [];
let uploads;
// Here rather than in the recorder, which on the CDN is loaded anew by every init().
const leaving = { bytes: 0 };
/**
 * For a withdrawal, so it cancels the uploads under way too. Not tied to a controller, since the init() that
 * hears of it may have replay off.
 */
export const discardStoppedRecordings = () => {
    for (const earlier of stoppedRecorders.splice(0)) {
        earlier.stop(true);
    }
    uploads?.abort();
    uploads = undefined;
};
// Worked out from the id rather than drawn, so that all of a session's pages and tabs agree with nothing
// stored. The last 32 bits of a UUIDv7 are random.
const isInShare = (sessionId, share) => Number.parseInt(sessionId.slice(-8), 16) < share * 2 ** 32;
/**
 * Decides which sessions are recorded, and runs the recorder during those. The recorder is a separate
 * download, made only once there is a session to record.
 * @see docs/design-notes/session-replay.md
 */
export const createSessionReplay = (endpoints, apiKey, isGranted, maskUrl) => {
    if (typeof isGranted !== 'function') {
        throw new TypeError('createSessionReplay requires the isGranted consent gate');
    }
    // Read again for each session, or a page left open for days would never hear that the project now masks all text.
    let settings;
    let recorderModule;
    let recorder;
    // The session to record. One that a reset() has begun is not it until an event has carried it.
    let picked;
    let destroyed = false;
    // The last session reported as left out, so that it is reported once and not at every event.
    let leftOut;
    let hasMaskFailed = false;
    if (!isGranted()) {
        log.debug("Session replay is waiting for 'granted' consent.");
    }
    const fetchSettings = async (sessionId) => {
        try {
            // Read as JSON: the message's descriptor would cost the bundle more than everything else here.
            const answer = await connectFetch(endpoints, apiKey, `${SERVICE}GetRecordingSettings?connect=v1&encoding=json&message=%7B%7D`, {}, res => res.json());
            if (!answer.enabled) {
                log.debug('Session replay is off for this project.');
            }
            return answer;
        }
        catch (err) {
            if (isPermanentError(err)) {
                log.warn('Session replay is off: its settings could not be read:', err);
            }
            else {
                log.debug('Session replay is waiting: its settings could not be read:', err);
                setTimeout(() => {
                    if (settings?.sessionId === sessionId) {
                        settings = undefined;
                    }
                }, SETTINGS_RETRY_MS);
            }
            return {};
        }
    };
    // Fails closed, as `beforeSend` does: the recorder gives up on a throw, and no other is started. The reason leaves out
    // what maskUrl was given, which its own error can repeat.
    const maskPageUrl = (url) => {
        const scrubbed = scrubResolvedUrl(url);
        let failure = 'did not return a string';
        try {
            const masked = maskUrl ? maskUrl(scrubbed) : scrubbed;
            if (typeof masked === 'string') {
                return masked;
            }
            Promise.resolve(masked).catch(() => { }); // an async function's own error, which would turn up as the page's
        }
        catch (err) {
            failure = `threw a ${err instanceof Error ? err.name : typeof err}`;
        }
        hasMaskFailed = true;
        throw new Error(`sessionReplay.maskUrl ${failure}`);
    };
    const stop = (discard) => {
        recorder?.stop(discard);
        if (discard) {
            discardStoppedRecordings();
        }
        else if (recorder) {
            stoppedRecorders = [...stoppedRecorders.filter(({ isDone }) => !isDone()), recorder];
        }
        recorder = undefined;
    };
    const allowed = () => (!destroyed && isGranted() ? currentSession() : null);
    const session = () => {
        const current = allowed();
        return picked && current?.sessionId === picked.sessionId
            ? { ...current, ...picked, distinctId: resolveDistinctId() }
            : null;
    };
    return {
        /** Told of every event sent with full consent, since any can start a session or trigger its recording. */
        onTrack: async (kind, sessionId) => {
            // An event speaks for its own session only, which a reset() can have ended, even in `beforeSend`. A passive one
            // can come while there is none.
            const isCurrent = () => allowed()?.sessionId === sessionId;
            if (!isCurrent()) {
                return;
            }
            if (settings?.sessionId !== sessionId) {
                settings = { sessionId, answer: fetchSettings(sessionId) };
            }
            const { enabled, share = 0, triggers, maskAllText } = await settings.answer;
            if (!isCurrent()) {
                return;
            }
            if (!enabled) {
                stop(false);
                return;
            }
            if (!currentSession()?.replayTrigger && !isInShare(sessionId, share)) {
                const trigger = (kind === 'rage_click' && triggers?.rageClicked && RecordingTrigger.RAGE_CLICK) ||
                    (kind === 'dead_click' && triggers?.deadClicked && RecordingTrigger.DEAD_CLICK) ||
                    (triggers?.eventNames?.includes(kind) && RecordingTrigger.EVENT);
                if (!trigger) {
                    stop(false);
                    if (leftOut !== sessionId) {
                        leftOut = sessionId;
                        log.debug(`Session replay leaves out session ${sessionId}: not in the project's share, and not triggered.`);
                    }
                    return;
                }
                setReplayTrigger(trigger);
            }
            recorderModule ?? (recorderModule = loadRecorder().catch((err) => {
                log.warn('Session replay is off: its recorder could not be loaded:', err);
                return undefined;
            }));
            const loaded = await recorderModule;
            // Asked again: the session or the consent may have ended meanwhile.
            if (loaded && isCurrent() && !hasMaskFailed) {
                picked = {
                    sessionId,
                    trigger: currentSession()?.replayTrigger ?? RecordingTrigger.SHARE,
                    // Masked unless the project says otherwise, so an answer that lacks it cannot expose text.
                    maskAllText: maskAllText !== false,
                };
                recorder ?? (recorder = loaded.startRecording({
                    session,
                    upload: async (body, keepalive) => {
                        if (!isGranted()) {
                            throw new Error('consent was withdrawn');
                        }
                        await connectFetch(endpoints, apiKey, `${SERVICE}UploadRecordingChunk`, { method: 'POST', body, keepalive, signal: (uploads ?? (uploads = new AbortController())).signal }, async () => { }, UPLOAD_TIMEOUT_MS);
                    },
                    leaving,
                    scrubUrl: scrubResolvedUrl,
                    maskPageUrl,
                    getSafeLinkTarget,
                    log,
                }));
                recorder.onTrack(kind);
            }
        },
        stop,
        destroy: () => {
            destroyed = true;
            stop(false);
        },
    };
};
