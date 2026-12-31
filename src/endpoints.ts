import { log } from './logger.js'
import { trimSlashes } from './utils.js'

/**
 * Who answered a call: Pug, a stranger who refused it with one of Connect's codes, or nobody, which is also said of a
 * page that comes back.
 */
export type Answerer = 'pug' | 'stranger' | 'nobody'

let isScriptFromPug = false

/** The CDN entry tells where its script came from. Code that was imported can't know. */
export const noteScript = (src: string | undefined): void => {
  isScriptFromPug = src?.startsWith('https://cdn.pugs.dev/') === true
}

/**
 * Where calls go: to `endpoint`, or to `fallbackEndpoint` while Pug doesn't answer at the first. Everything that sends
 * shares one of these, so what one call learns helps the next.
 * @see docs/design-notes/fallback-endpoint.md
 */
export const createEndpoints = (endpoint: string, fallbackEndpoint?: string | undefined) => {
  const bases = (fallbackEndpoint ? [endpoint, fallbackEndpoint] : [endpoint]).map(trimSlashes)
  const hasFallback = bases.length > 1
  // Who answered last at each address. An answer from Pug makes the other one worth another look.
  const answers: (Answerer | undefined)[] = bases.map(() => undefined)
  let current = 0
  let repeatsCalledOff = 0
  let hasWarned = false

  const addresses = bases.map((base, i) => ({
    /** The mark lets the server count what comes this way. A header it doesn't know would fail the preflight. */
    url: (path: string): string => `${base}/${path}${i ? `${path.includes('?') ? '&' : '?'}fallback=1` : ''}`,
    note: (who: Answerer, reason?: unknown): void => {
      if (who === 'pug') {
        answers.fill(undefined)
        current = i
      } else if (hasFallback && current === i) {
        // Only while calls begin here: two that fail at once would otherwise lead there and back.
        current = 1 - i
        const tell = hasWarned ? log.debug : log.warn
        hasWarned = true
        tell(`${base} gave no answer from Pug, so ${bases[current]} is used now:`, reason)
      }
      answers[i] = who
    },
  }))

  return {
    hasFallback,
    /**
     * The addresses that a call asks, one after the other until Pug answers. While nobody answers at either, a call
     * that is `repeated` anyway asks one of them, in turns, or an outage of Pug's would bring it twice the requests.
     */
    *inOrder(repeated: boolean) {
      const first = current
      const takesTurns = repeated && answers.every(who => who === 'nobody')
      const before = repeatsCalledOff
      yield addresses[first]
      if (hasFallback && before === repeatsCalledOff && !(takesTurns && answers[first] === 'nobody')) {
        yield addresses[1 - first]
      }
    },
    /** For a page that closes: it has one try, and doesn't learn what came of it. */
    farewell: () => addresses[hasFallback && isScriptFromPug && answers.every(who => !who) ? 1 : current],
    /** Whether an address is left to try, and Pug isn't known to answer at the other. */
    isUndecided: () => hasFallback && !answers.includes('pug') && answers.includes(undefined),
    /** For a withdrawal of consent: what is under way now goes to no second address. */
    callOffRepeats: (): void => {
      repeatsCalledOff += 1
    },
  }
}

export type Endpoints = ReturnType<typeof createEndpoints>
