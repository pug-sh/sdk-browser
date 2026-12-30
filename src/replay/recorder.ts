import type { eventWithTime, RecordPlugin } from '@rrweb/types'
import { uuidv7 } from 'uuidv7'
import type { RecordingTrigger } from '../gen/common/v1/recording_pb.js'
import type { log } from '../logger.js'
import { type ChunkMessage, encodeChunk } from './encode.js'
import { createRedactor, documentSheets, dropInlineFiles, MARKED, type RedactedJson, shadowRootOf } from './redact.js'
import { createUploadQueue } from './upload-queue.js'
import { EventType, gzipSync, IncrementalSource, record, strToU8 } from './vendor.js'

const CHUNK_MS = 10_000
const IDLE_MS = 5 * 60 * 1000
const RESYNC_MS = 60_000
// Compresses to well under the server's limit on all but unusual pages.
const MAX_CHUNK_CHARS = 4_000_000
const MAX_DATA_BYTES = 900 * 1024
const MAX_PAGE_URL_LENGTH = 2048
const MAX_INLINE_FILE_CHARS = 32 * 1024

const BLOCKED = `${MARKED},input[type="hidden" i],input[type="file" i],noscript`

// All that 'all' stands for but headWhitespace, with which rrweb takes no notice of what changes in the text of a
// <style> in the <head>.
const SLIM_DOM = {
  script: true,
  comment: true,
  headFavicon: true,
  headMetaDescKeywords: true,
  headMetaSocial: true,
  headMetaRobots: true,
  headMetaHttpEquiv: true,
  headMetaAuthorship: true,
  headMetaVerification: true,
  headTitleMutations: true,
}

const VISITOR_SOURCES: ReadonlySet<IncrementalSource> = new Set([
  IncrementalSource.MouseMove,
  IncrementalSource.MouseInteraction,
  IncrementalSource.Scroll,
  IncrementalSource.Input,
  IncrementalSource.TouchMove,
  IncrementalSource.Drag,
])

// A reset does not say which fields it changes. rrweb looks at a field again, a moment later, when one of the setters
// it wraps is called on it. This one fails on all but an <option>, so it leaves the field alone.
const recordReset = ({ target }: Event): void => {
  const setter = Object.getOwnPropertyDescriptor(HTMLOptionElement.prototype, 'selected')?.set
  try {
    for (const field of Reflect.get(HTMLFormElement.prototype, 'elements', target) as Iterable<Element>) {
      // Not a <select>: its masked value is none of its options, so it would turn blank.
      if (field.tagName !== 'SELECT') {
        try {
          setter?.call(field, false)
        } catch {}
      }
    }
  } catch {
    // An event of the page's own that is called reset too.
  }
}

/** A plugin, so that rrweb installs it in frames too. */
const FORM_RESETS: RecordPlugin = {
  name: 'form-resets',
  options: {},
  observer: (_callback, { document }) => {
    document.addEventListener('reset', recordReset, true)
    return () => document.removeEventListener('reset', recordReset, true)
  },
}

export interface RecordedSession {
  readonly sessionId: string
  readonly startTime: number
  readonly distinctId: string
  readonly trigger: RecordingTrigger
  readonly maskAllText: boolean
}

/**
 * All the recorder needs of the SDK. Passed in rather than imported: on the CDN the recorder is a second
 * file, with its own copy of every module it imports and none of their state.
 */
export interface ReplayHost {
  /** The session to record, or null while there is none, which includes consent being withdrawn. */
  readonly session: () => RecordedSession | null
  readonly upload: (body: Uint8Array<ArrayBuffer>, keepalive: boolean) => Promise<void>
  /** The size of all keepalive requests under way. A recorder stopped just before shares the browser's limit. */
  readonly leaving: { bytes: number }
  readonly scrubUrl: (url: string) => string
  /** For the addresses of pages. Throws when the integrator's function for them fails, which ends the recording. */
  readonly maskPageUrl: (url: string) => string
  readonly getSafeLinkTarget: (el: Element) => string | undefined
  readonly log: typeof log
}

export interface Recorder {
  /** Told of every event the SDK tracks, to begin with the session's first, and to count rage and dead clicks. */
  readonly onTrack: (kind: string) => void
  /** Stops for good. `discard` drops what is not uploaded yet instead of sending it, also after an earlier stop. */
  readonly stop: (discard: boolean) => void
  /** Whether nothing is left to upload. */
  readonly isDone: () => boolean
}

interface RecordedEvent {
  readonly json: RedactedJson
  readonly at: number
}

type Stream = Pick<ChunkMessage, 'sessionId' | 'streamId' | 'sequenceNumber' | 'streamStartTime'>

export const startRecording = (host: ReplayHost): Recorder => {
  let stream: Stream | null = null
  let events: RecordedEvent[] = []
  let chars = 0
  // Whose events these are, fixed at the first of them, so that a later identify() or reset() cannot relabel them.
  let owner: RecordedSession | null = null
  let rageClickCount = 0
  let deadClickCount = 0
  let cutTimer: ReturnType<typeof setTimeout> | undefined
  // Nothing can be played before a full snapshot, so no change that comes ahead of one is kept.
  let needsSnapshot = true
  let isSnapshotQueued = false
  let resyncTimer: ReturnType<typeof setTimeout> | undefined
  let isBehind = false
  let lastVisitorInput = Date.now()
  let adopted: readonly CSSStyleSheet[] = []
  let stopRrweb: (() => void) | undefined
  let stopped = false

  const stop = (discard: boolean): void => {
    if (discard) {
      clearTimeout(cutTimer)
      events = []
      // Also ends an enqueue() that is halfway through a split chunk.
      stream = null
      queue.clear()
    }
    if (stopped) {
      return
    }
    stopped = true
    try {
      stopRrweb?.()
      document.removeEventListener('visibilitychange', onVisibilityChange)
      window.removeEventListener('pagehide', leave)
      document.removeEventListener('DOMContentLoaded', start)
    } catch (err) {
      host.log.warn('Session replay could not detach from the page:', err)
    }
    if (!discard) {
      leave()
    }
    // A stopped recorder is kept, and the page can stay open for days.
    record.mirror.reset()
    adopted = []
  }

  const giveUp = (reason: unknown, isOrdinary = false): void => {
    const what = stopped ? 'lost the end of a recording' : 'stopped recording this page'
    host.log[isOrdinary ? 'debug' : 'warn'](`Session replay ${what}:`, reason)
    stop(true)
  }

  // rrweb calls back from the page's event handlers and from DOM methods it patches, where a throw of ours
  // would become the page's.
  const guarded =
    <A extends unknown[]>(fn: (...args: A) => void) =>
    (...args: A): void => {
      try {
        fn(...args)
      } catch (err) {
        giveUp(err)
      }
    }

  const onCssFail = (reason: unknown): void => {
    host.log.debug('Session replay could not record all CSS:', reason)
  }

  const redact = createRedactor(
    host.scrubUrl,
    host.maskPageUrl,
    host.getSafeLinkTarget,
    guarded((el: HTMLStyleElement | HTMLLinkElement, css: string, more?: { title: string }): void => {
      const { mirror } = record
      const isLink = 'href' in el
      cut() // the CSS gets a chunk of its own, which a page being left can do without
      onEvent({
        type: EventType.IncrementalSnapshot,
        data: {
          source: IncrementalSource.Mutation,
          removes: [],
          adds: [],
          // The player makes a <link> anew, from what the snapshot says of it and this. A <style> would end up empty.
          attributes: isLink ? [{ id: mirror.getId(el), attributes: { _cssText: css, media: el.media, ...more } }] : [],
          texts: isLink ? [] : [{ id: mirror.getId(el.firstChild), value: css }],
        },
        timestamp: Date.now(),
      })
      cut(true)
    }),
    onCssFail,
  )

  const queue = createUploadQueue(
    host.upload,
    giveUp,
    err => host.log.debug('Session replay could not upload, and will try again:', err),
    host.leaving,
  )

  const enqueue = (part: readonly RecordedEvent[], isOptional: boolean): void => {
    if (!stream || !owner) {
      return
    }
    let data = gzipSync(strToU8(`[${part.map(event => event.json).join(',')}]`))
    if (data.length > MAX_DATA_BYTES && part.length > 1) {
      const middle = part.length >> 1
      enqueue(part.slice(0, middle), isOptional)
      enqueue(part.slice(middle), isOptional)
      return
    }
    if (data.length > MAX_DATA_BYTES) {
      data = gzipSync(strToU8(`[${dropInlineFiles(part[0].json, 1024)}]`))
    }
    if (data.length > MAX_DATA_BYTES) {
      const fail = isOptional ? onCssFail : giveUp
      fail(new Error('it is too large'))
      return
    }
    // Not simply the first and the last: the device's clock can be set back.
    const firstEventTime = part.reduce((time, { at }) => Math.min(time, at), Number.POSITIVE_INFINITY)
    const lastEventTime = part.reduce((time, { at }) => Math.max(time, at), 0)
    const isFirst = stream.sequenceNumber === 0
    const streamStartTime = isFirst ? firstEventTime : stream.streamStartTime
    const chunk = encodeChunk({
      ...stream,
      streamStartTime,
      distinctId: owner.distinctId,
      sessionStartTime: owner.startTime,
      firstEventTime,
      lastEventTime,
      pageUrl: isFirst ? host.maskPageUrl(location.href).slice(0, MAX_PAGE_URL_LENGTH) : '',
      trigger: owner.trigger,
      rageClickCount: isOptional ? 0 : rageClickCount,
      deadClickCount: isOptional ? 0 : deadClickCount,
      data,
    })
    if (!isOptional) {
      rageClickCount = 0
      deadClickCount = 0
    }
    stream = { ...stream, streamStartTime, sequenceNumber: stream.sequenceNumber + 1 }
    // Last, because it can give up, which ends the stream.
    queue.add(chunk, isOptional)
  }

  /** `isOptional` says that what comes later can be played without this chunk. */
  const cut = guarded((isOptional: boolean = false): void => {
    clearTimeout(cutTimer)
    const part = events
    events = []
    chars = 0
    if (part.length > 0) {
      enqueue(part, isOptional)
    }
  })

  const leave = (): void => {
    sendUnticked()
    cut()
    queue.flush()
  }

  const onVisibilityChange = guarded((): void => {
    if (document.visibilityState === 'hidden') {
      leave()
    }
  })

  // Moves on to the session events now carry. A new one gets its own stream.
  const follow = (): RecordedSession | null => {
    const session = host.session()
    if (session && session.sessionId === stream?.sessionId) {
      return session
    }
    cut()
    needsSnapshot = true
    // cut() can have given up.
    if (!session || stopped) {
      return null
    }
    stream = { sessionId: session.sessionId, streamId: uuidv7(), sequenceNumber: 0, streamStartTime: 0 }
    rageClickCount = 0
    deadClickCount = 0
    host.log.debug(`Session replay is recording session ${session.sessionId}.`)
    return session
  }

  // Not at once: rrweb reports a change to a style sheet before it is made, and the snapshot would miss it.
  const queueSnapshot = (): void => {
    needsSnapshot = true
    if (!isSnapshotQueued) {
      isSnapshotQueued = true
      queueMicrotask(takeSnapshot)
    }
  }

  const takeSnapshot = guarded((): void => {
    isSnapshotQueued = false
    if (!stopped) {
      record.takeFullSnapshot()
    }
  })

  // Makes up for a change that rrweb missed, or that was left out. Once a minute at most, because a snapshot blocks the
  // page for a moment and the same error can come with every change.
  const resync = (): void => {
    if (resyncTimer !== undefined) {
      isBehind = true
      return
    }
    isBehind = false
    queueSnapshot()
    resyncTimer = setTimeout(() => {
      resyncTimer = undefined
      if (isBehind) {
        resync()
      }
    }, RESYNC_MS)
  }

  // What changed in a place while it was marked is missing, and so is all of it if it was marked from the start. Asked
  // of a redacted event, which has a change to the marker only if the place is recorded now, masked or in full.
  const isUnmarking = (event: eventWithTime): boolean =>
    event.type === EventType.IncrementalSnapshot &&
    event.data.source === IncrementalSource.Mutation &&
    event.data.attributes.some(({ attributes }) => 'data-pug-no-capture' in attributes)

  const isAway = (now: number): boolean => now - lastVisitorInput > IDLE_MS

  const onEvent = (event: eventWithTime): void => {
    if (stopped) {
      return
    }
    // Ahead of follow(): the input that begins a session comes before its settings do, and still ends a pause.
    if (event.type === EventType.IncrementalSnapshot && VISITOR_SOURCES.has(event.data.source)) {
      lastVisitorInput = event.timestamp
    }
    const session = follow()
    if (!session) {
      return
    }
    if (isAway(event.timestamp)) {
      cut()
      needsSnapshot = true
      return
    }
    if (needsSnapshot && event.type === EventType.IncrementalSnapshot) {
      queueSnapshot() // shows what this one changed
      return
    }
    const redacted = redact(event, session.maskAllText)
    if (!redacted) {
      return
    }
    if (isUnmarking(event)) {
      resync()
    }
    const json = dropInlineFiles(redacted, MAX_INLINE_FILE_CHARS)
    if (events.length === 0) {
      owner = session
      cutTimer = setTimeout(cut, CHUNK_MS)
    }
    events.push({ json, at: event.timestamp })
    chars += json.length
    if (event.type === EventType.FullSnapshot) {
      delete (event as { data?: unknown }).data // rrweb keeps the event, even once it is stopped
      needsSnapshot = false
      // Uploaded at once, or a visitor who leaves within seconds leaves nothing to play.
      clearTimeout(cutTimer)
      cutTimer = setTimeout(cut, 0)
    } else if (chars > MAX_CHUNK_CHARS) {
      cut()
    }
  }

  // When a radio button is ticked, rrweb reports all others of its name as unticked, those of other forms too, and then
  // says nothing once they are. So the report of one that is still ticked waits here until it is true.
  const unticked = new Map<number, eventWithTime>()

  const isTicked = (id: number): boolean => {
    const field = record.mirror.getNode(id) as HTMLInputElement | null
    return field?.type === 'radio' && field.checked
  }

  const sendUnticked = guarded((): void => {
    unticked.forEach((event, id) => {
      if (!needsSnapshot && !isTicked(id)) {
        unticked.delete(id)
        onEvent({ ...event, timestamp: Date.now() })
      }
    })
  })

  // rrweb records a new list of style sheets, but not an empty one, nor a change to the one there is, as push() makes.
  const followSheets = (event: eventWithTime): void => {
    if (stopped || needsSnapshot) {
      return
    }
    const sheets = Array.from(documentSheets(document))
    if (sheets.length === adopted.length && sheets.every((sheet, i) => sheet === adopted[i])) {
      return
    }
    adopted = sheets
    if (sheets.length === 0) {
      onEvent({
        type: EventType.IncrementalSnapshot,
        data: { source: IncrementalSource.AdoptedStyleSheet, id: record.mirror.getId(document), styleIds: [] },
        timestamp: Date.now(),
      })
    } else if (
      event.type !== EventType.FullSnapshot && // after which rrweb records the list by itself
      !(
        event.type === EventType.IncrementalSnapshot &&
        event.data.source === IncrementalSource.AdoptedStyleSheet &&
        event.data.id === record.mirror.getId(document)
      )
    ) {
      document.adoptedStyleSheets = sheets
    }
  }

  // The player makes a moved element anew, but rrweb reports the style sheets of a web component only when it is new.
  const followMoved = (event: eventWithTime): void => {
    if (event.type !== EventType.IncrementalSnapshot || event.data.source !== IncrementalSource.Mutation) {
      return
    }
    for (const { node } of event.data.adds) {
      const el = 'isShadowHost' in node && record.mirror.getNode(node.id)
      const root = el && shadowRootOf(el)
      // rrweb has put this property on those it knows, and reports what is assigned to it.
      if (root && Object.prototype.hasOwnProperty.call(root, 'adoptedStyleSheets')) {
        root.adoptedStyleSheets = [...root.adoptedStyleSheets]
      }
    }
  }

  const start = guarded((): void => {
    stopRrweb = record({
      emit: guarded((event: eventWithTime) => {
        if (
          event.type === EventType.IncrementalSnapshot &&
          event.data.source === IncrementalSource.Input &&
          !event.data.isChecked &&
          isTicked(event.data.id)
        ) {
          unticked.set(event.data.id, event)
        } else {
          onEvent(event)
        }
        sendUnticked()
        followSheets(event)
        followMoved(event)
      }),
      plugins: [FORM_RESETS],
      maskAllInputs: true,
      blockSelector: BLOCKED,
      slimDOMOptions: SLIM_DOM,
      // `willRepeat` comes from our patch of rrweb, for what every new snapshot makes it read again, such as a frame.
      errorHandler: (err, willRepeat?: boolean) => {
        // Not running yet: record() would go on without the observers it had still to install. It leaves behind those
        // it had, whose errors are not the page's either.
        if (!stopRrweb && !stopped) {
          return false
        }
        // From the page's own insertRule() or the like, which rrweb wraps: the page's to catch. Told by its tag,
        // because one from a frame is not of this window's class.
        // Not so the one from rrweb's own query for the other radio buttons, when their name holds a quote.
        if (
          Object.prototype.toString.call(err) === '[object DOMException]' &&
          !`${(err as DOMException).message}`.includes('input[type="radio"]')
        ) {
          return false
        }
        host.log.debug('Session replay missed a change to the page:', err)
        if (!willRepeat) {
          resync()
        }
        return true
      },
    })
    if (!stopRrweb) {
      throw new Error('rrweb could not take the first snapshot, and has logged why')
    }
    // Given up while taking the first snapshot, before there was anything to stop.
    if (stopped) {
      stopRrweb()
    }
  })

  document.addEventListener('visibilitychange', onVisibilityChange)
  window.addEventListener('pagehide', leave)
  // rrweb can wait for this by itself, but then lets an error in the first snapshot reach the page.
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', start, { once: true })
  } else {
    start()
  }

  return {
    onTrack: guarded((kind: string): void => {
      if (!follow()) {
        return
      }
      // The event can have begun a session, on a page where nothing happens that would set off a snapshot.
      if (needsSnapshot && stopRrweb && !isAway(Date.now())) {
        queueSnapshot()
      }
      if (kind === 'rage_click') {
        rageClickCount++
      } else if (kind === 'dead_click') {
        deadClickCount++
      }
    }),
    stop,
    isDone: queue.isEmpty,
  }
}
