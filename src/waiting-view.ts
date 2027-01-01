import { safely } from './safely.js'

/**
 * Where a page view waits for its title: a router changes the address first, and the title up to some hundred
 * milliseconds later. On the first page, the script that sets the title can still be loading. Not in
 * events/page_view.ts, since pug.ts, session.ts and batch.ts send it early when waiting on would lose it or change
 * whose it is.
 * @see docs/design-notes/page-view.md
 */
let waiting: { readonly page: string; readonly send: () => void; readonly stop: () => void } | null = null

const TITLE_WAIT_MS = 1000
/** For a page whose scripts load slowly or not at all. */
const LONGEST_WAIT_MS = 5000

/** What of the address says which page this is: the path and a hash router's route, but no query and no anchor. */
export const currentPage = (): string => {
  const { pathname, hash } = window.location
  const route = /^#!?(\/[^?#]*)/.exec(hash)?.[1] ?? ''
  return [pathname, route].map(path => path.replace(/\/$/, '')).join('#')
}

const take = () => {
  const view = waiting
  waiting = null
  view?.stop()
  return view
}

export const sendWaitingView = (): void => take()?.send()

/** Whether scripts of the page are still to run. `readyState` is 'interactive' before DOMContentLoaded and after it. */
const isLoading = (): boolean =>
  document.readyState === 'loading' ||
  (document.readyState === 'interactive' && performance.timing?.domContentLoadedEventStart === 0)

/** Only one waits at a time, so the one of the page before goes first. */
export const holdView = (send: () => void): void => {
  sendWaitingView()
  const end = safely('Sending a page view', sendWaitingView)
  const timers = [setTimeout(end, LONGEST_WAIT_MS)]
  const waitForTitle = safely('Waiting for a title', () => {
    timers.push(setTimeout(end, TITLE_WAIT_MS))
  })
  const stop = safely('Ending the wait for a title', () => {
    timers.forEach(timer => clearTimeout(timer))
    window.removeEventListener('DOMContentLoaded', waitForTitle)
  })
  waiting = { page: currentPage(), send, stop }
  if (isLoading()) {
    window.addEventListener('DOMContentLoaded', waitForTitle)
  } else {
    waitForTitle()
  }
}

/** For a page view of the current page that is sent by hand: ours would count that page again. */
export const dropWaitingView = (): void => {
  if (waiting?.page === currentPage()) {
    take()
  }
}
