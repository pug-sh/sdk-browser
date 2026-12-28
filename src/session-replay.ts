import { isPermanentError } from './batch.js'
import { RecordingTrigger } from './gen/common/v1/recording_pb.js'
import type { GetRecordingSettingsResponse } from './gen/sdk/recordings/v1/recordings_pb.js'
import { log } from './logger.js'
import { resolveDistinctId } from './profile.js'
import { loadRecorder } from './replay/load.js'
import type * as RecorderModule from './replay/recorder.js'
import { connectFetch, requireProtobuf } from './rpc.js'
import { currentSession, setReplayTrigger } from './session.js'
import type { GrantedGate } from './tracking-consent.js'
import { getSafeLinkTarget, scrubUrl } from './utils.js'

const SERVICE = 'sdk.recordings.v1.RecordingsService/'
const UPLOAD_TIMEOUT_MS = 30_000
const SETTINGS_RETRY_MS = 60_000

// Stopped, but their last chunks may be waiting to be sent again. Withdrawn consent has to reach those too, even
// after a destroy() and another init().
const stoppedRecorders: RecorderModule.Recorder[] = []

/** For a withdrawal. Not tied to a controller, since the init() that hears of it may have replay off. */
export const discardStoppedRecordings = (): void => {
  for (const earlier of stoppedRecorders.splice(0)) {
    earlier.stop(true)
  }
}

type Settings = Partial<Omit<GetRecordingSettingsResponse, '$typeName' | '$unknown'>>

// Worked out from the id rather than drawn, so that all of a session's pages and tabs agree with nothing
// stored. The last 32 bits of a UUIDv7 are random.
const isInShare = (sessionId: string, share: number): boolean =>
  Number.parseInt(sessionId.slice(-8), 16) < share * 2 ** 32

/**
 * Decides which sessions are recorded, and runs the recorder during those. The recorder is a separate
 * download, made only once there is a session to record.
 * @see docs/design-notes/session-replay.md
 */
export const createSessionReplay = (endpoint: string, apiKey: string, isGranted: GrantedGate) => {
  if (typeof isGranted !== 'function') {
    throw new TypeError('createSessionReplay requires the isGranted consent gate')
  }

  let settings: Promise<Settings> | undefined
  let recorderModule: Promise<typeof RecorderModule | undefined> | undefined
  let recorder: RecorderModule.Recorder | undefined
  let destroyed = false
  // The last session reported as left out, so that it is reported once and not at every event.
  let leftOut: string | undefined

  if (!isGranted()) {
    log.debug("Session replay is waiting for 'granted' consent.")
  }

  const fetchSettings = async (): Promise<Settings> => {
    try {
      // Read as JSON: the message's descriptor would cost the bundle more than everything else here.
      const answer = await connectFetch(
        endpoint,
        apiKey,
        `${SERVICE}GetRecordingSettings?connect=v1&encoding=json&message=%7B%7D`,
        {},
        res => res.json() as Promise<Settings>,
      )
      if (!answer.enabled) {
        log.debug('Session replay is off for this project.')
      }
      return answer
    } catch (err) {
      if (isPermanentError(err)) {
        log.warn('Session replay is off: its settings could not be read:', err)
      } else {
        log.debug('Session replay is waiting: its settings could not be read:', err)
        setTimeout(() => {
          settings = undefined
        }, SETTINGS_RETRY_MS)
      }
      return {}
    }
  }

  const stop = (discard: boolean): void => {
    recorder?.stop(discard)
    if (discard) {
      discardStoppedRecordings()
    } else if (recorder) {
      stoppedRecorders.push(recorder)
    }
    recorder = undefined
  }

  return {
    /** Told of every event sent with full consent, since any can start a session or trigger its recording. */
    onTrack: async (kind: string): Promise<void> => {
      const tracked = currentSession()?.sessionId
      const allowed = () => (!destroyed && isGranted() ? currentSession() : null)
      // An event speaks for its own session only, which a reset() can have ended by the time of an answer below.
      const isCurrent = () => !!tracked && allowed()?.sessionId === tracked

      settings ??= fetchSettings()
      const { enabled, share = 0, triggers, maskAllText } = await settings
      if (!enabled || !isCurrent()) {
        return
      }

      const session = (): RecorderModule.RecordedSession | null => {
        const current = allowed()
        const trigger =
          current?.replayTrigger ?? (current && isInShare(current.sessionId, share) ? RecordingTrigger.SHARE : 0)
        return current && trigger ? { ...current, trigger, distinctId: resolveDistinctId() } : null
      }

      if (!session()) {
        const trigger =
          (kind === 'rage_click' && triggers?.rageClicked && RecordingTrigger.RAGE_CLICK) ||
          (kind === 'dead_click' && triggers?.deadClicked && RecordingTrigger.DEAD_CLICK) ||
          (triggers?.eventNames?.includes(kind) && RecordingTrigger.EVENT)
        if (trigger) {
          setReplayTrigger(trigger)
        }
      }
      if (!session()) {
        stop(false)
        if (leftOut !== tracked) {
          leftOut = tracked
          log.debug(`Session replay leaves out session ${tracked}: not in the project's share, and not triggered.`)
        }
        return
      }

      recorderModule ??= loadRecorder().catch((err: unknown) => {
        log.warn('Session replay is off: its recorder could not be loaded:', err)
        return undefined
      })
      const loaded = await recorderModule
      // Asked again: the session or the consent may have ended meanwhile.
      if (loaded && isCurrent()) {
        recorder ??= loaded.startRecording({
          session,
          upload: async (body, keepalive) => {
            if (!isGranted()) {
              throw new Error('consent was withdrawn')
            }
            await connectFetch(
              endpoint,
              apiKey,
              `${SERVICE}UploadRecordingChunk`,
              { method: 'POST', body, keepalive },
              async res => requireProtobuf(res, 'UploadRecordingChunk'),
              UPLOAD_TIMEOUT_MS,
            )
          },
          scrubUrl,
          getSafeLinkTarget,
          // Masked unless the project says otherwise, so an answer that lacks it cannot expose text.
          maskAllText: maskAllText !== false,
          log,
        })
        recorder.onTrack(kind)
      }
    },
    stop,
    destroy: (): void => {
      destroyed = true
      stop(false)
    },
  }
}

export type SessionReplay = ReturnType<typeof createSessionReplay>
