import { safely } from '../safely.js'
import type { TrackFn, WellKnownEventName } from '../track.js'

const eventScroll = 'scroll' satisfies WellKnownEventName

export const setupScrollTracking = (track: TrackFn) => {
  let timer: ReturnType<typeof setTimeout> | null = null
  // Throttle: captures scroll position at the end of the window, not at the trigger point
  const THROTTLE_MS = 2000

  const report = safely('Tracking a scroll', () => {
    timer = null
    const scrollable = document.body.scrollHeight - window.innerHeight
    track(eventScroll, {
      percent: scrollable > 0 ? Math.min(100, Math.max(0, Math.round((window.scrollY / scrollable) * 100))) : 0,
      scrollY: Math.max(0, Math.round(window.scrollY)),
    })
  })

  const onScroll = () => {
    timer ??= setTimeout(report, THROTTLE_MS)
  }

  window.addEventListener(eventScroll, onScroll)

  return () => {
    window.removeEventListener(eventScroll, onScroll)
    if (timer) {
      clearTimeout(timer)
      timer = null
    }
  }
}
