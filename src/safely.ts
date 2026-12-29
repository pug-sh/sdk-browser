import { log } from './logger.js'

/**
 * Wraps what the browser or the page calls. An error that leaves it breaks the page, or turns up as the page's own. Told
 * of once, because a listener can run at every key press.
 */
export const safely = <A extends unknown[]>(what: string, run: (...args: A) => void) => {
  let reported = false
  return (...args: A): void => {
    try {
      run(...args)
    } catch (err) {
      if (!reported) {
        reported = true
        log.error(`${what} failed:`, err)
      }
    }
  }
}
