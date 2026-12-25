import { readCurrentScript } from '../current-script.js'
import { SDK_VERSION } from '../version.js'
import type * as RecorderModule from './recorder.js'

// The recorder's hash, put in by scripts/build-cdn.mjs.
declare const __PUG_REPLAY_SRI__: string

// Read while the bundle runs. Later there is no current script, and a relative `src` read then would
// follow a <base> injected since, to a file of someone else's.
const { src, nonce, integrity, crossOrigin } = (readCurrentScript() ?? {}) as Partial<HTMLScriptElement>

// jsDelivr and unpkg also serve this bundle at the package's own address, which has no file beside it.
const PACKAGE = /(\/@pug-sh\/browser)(?:@[^/?#]*)?\/?(?:[?#].*)?$/
const base = src?.replace(PACKAGE, `$1@${SDK_VERSION}/dist/cdn/`) || `https://cdn.pugs.dev/v${SDK_VERSION}/`

/** Loads pug-replay.min.js from beside the script this bundle came in. */
export const loadRecorder = (): Promise<typeof RecorderModule> =>
  new Promise((resolve, reject) => {
    const el = document.createElement('script')
    el.src = new URL('pug-replay.min.js', base).href
    el.crossOrigin = crossOrigin ?? null
    if (nonce) {
      el.nonce = nonce
    }
    // A page that pinned this bundle's contents would otherwise run a file from the same place unpinned.
    if (integrity) {
      el.integrity = __PUG_REPLAY_SRI__
    }
    el.onload = () => {
      const { __pugReplay } = window as { __pugReplay?: typeof RecorderModule }
      if (typeof __pugReplay?.startRecording === 'function') {
        resolve(__pugReplay)
      } else {
        reject(new Error(`${el.src} is not the recorder`)) // but a page the server sends for a missing file
      }
    }
    el.onerror = () => reject(new Error(`could not load ${el.src}`))
    document.head.appendChild(el)
  })
