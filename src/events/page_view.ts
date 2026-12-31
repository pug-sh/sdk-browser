import { log } from '../logger.js'
import { safely } from '../safely.js'
import { keepSessionAlive } from '../session.js'
import { Arrival, eventPageView, type TrackFn } from '../track.js'
import { currentPage, holdView, sendWaitingView } from '../waiting-view.js'

// Stored at module level so they survive across init/destroy cycles. This enables
// restoring the original methods on destroy and reactivating orphaned wrappers on
// re-init.
let origPush: typeof history.pushState | null = null
let origReplace: typeof history.replaceState | null = null

// Stored at module level so cleanup can detect if a third party wrapped on top
// (i.e. history.pushState !== wrapPush means someone else patched after us).
let wrapPush: typeof history.pushState | null = null
let wrapReplace: typeof history.replaceState | null = null

// What the wrappers call. Null while page views are off, since a third party's wrapper can keep ours in place.
let onAddress: (() => void) | null = null

export const setupPageViewTracking = (track: TrackFn) => {
  let page: string | null = null

  const followAddress = safely('Following the address', () => {
    if (currentPage() !== page) {
      page = currentPage()
      keepSessionAlive()
      const arrival = new Arrival()
      holdView(() => track(eventPageView, undefined, arrival))
    }
  })
  followAddress() // the page that tracking starts on

  // capture originals on first init
  if (origPush === null) {
    origPush = history.pushState
    origReplace = history.replaceState
  }

  onAddress = followAddress

  // only wrap if no one has patched since we captured (check each separately)
  if (origPush === history.pushState) {
    const truePush = origPush
    wrapPush = function (this: History, ...args: Parameters<typeof history.pushState>) {
      truePush.apply(this, args)
      onAddress?.()
    }
    history.pushState = wrapPush
  }

  if (origReplace === history.replaceState) {
    const trueReplace = origReplace
    wrapReplace = function (this: History, ...args: Parameters<typeof history.replaceState>) {
      trueReplace.apply(this, args)
      onAddress?.()
    }
    history.replaceState = wrapReplace
  }

  window.addEventListener('popstate', followAddress)

  return () => {
    window.removeEventListener('popstate', followAddress)
    onAddress = null
    sendWaitingView()

    // only restore if no one else has wrapped on top of us
    if (history.pushState === wrapPush) {
      history.pushState = origPush!
    } else {
      log.warn('history.pushState was patched by a third party after init, skipping restore.')
    }
    if (history.replaceState === wrapReplace) {
      history.replaceState = origReplace!
    } else {
      log.warn('history.replaceState was patched by a third party after init, skipping restore.')
    }
  }
}
