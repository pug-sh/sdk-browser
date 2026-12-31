import { safely } from './safely.js'

/**
 * Where the page view of a move waits for its title: a router changes the address first, and the title up to some
 * hundred milliseconds later. Not in events/page_view.ts, since pug.ts, session.ts and batch.ts send it early when
 * waiting on would lose it or change whose it is.
 * @see docs/design-notes/page-view.md
 */
let waiting: {
  readonly page: string
  readonly send: () => void
  readonly timer: ReturnType<typeof setTimeout>
} | null = null

const TITLE_WAIT_MS = 1000

/** What of the address says which page this is: the path and a hash router's route, but no query and no anchor. */
export const currentPage = (): string => {
  const { pathname, hash } = window.location
  const route = /^#!?(\/[^?#]*)/.exec(hash)?.[1] ?? ''
  return [pathname, route].map(path => path.replace(/\/$/, '')).join('#')
}

const take = () => {
  const view = waiting
  waiting = null
  clearTimeout(view?.timer)
  return view
}

export const sendWaitingView = (): void => take()?.send()

/** Only one waits at a time, so the one of the move before goes first. */
export const holdView = (send: () => void): void => {
  sendWaitingView()
  const timer = setTimeout(safely('Sending a page view', sendWaitingView), TITLE_WAIT_MS)
  waiting = { page: currentPage(), send, timer }
}

/** For a page view of the current page that is sent by hand: ours would count that page again. */
export const dropWaitingView = (): void => {
  if (waiting?.page === currentPage()) {
    take()
  }
}
