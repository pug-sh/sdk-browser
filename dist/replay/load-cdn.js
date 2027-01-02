import { readCurrentScript } from '../current-script.js';
import { SDK_VERSION } from '../version.js';
// Read while the bundle runs: later there is no current script.
const current = readCurrentScript();
const { src, nonce, integrity, crossOrigin } = current ?? {};
const writtenSrc = current?.getAttribute('src');
// jsDelivr and unpkg also serve this bundle at the package's own address, which has no file beside it.
const PACKAGE = /(\/@pug-sh\/browser)(?:@[^/?#]*)?\/?(?:[?#].*)?$/;
const base = src?.replace(PACKAGE, `$1@${SDK_VERSION}/dist/cdn/`) || `https://cdn.pugs.dev/v${SDK_VERSION}/`;
const isRelative = (url) => new URL(url, 'https://a').href !== new URL(url, 'https://b').href;
/** Loads pug-replay.min.js from beside the script this bundle came in. */
export const loadRecorder = () => new Promise((resolve, reject) => {
    const el = document.createElement('script');
    el.src = new URL('pug-replay.min.js', base).href;
    el.crossOrigin = crossOrigin ?? null;
    if (nonce) {
        el.nonce = nonce;
    }
    // A page that pinned this bundle's contents would otherwise run a file from the same place unpinned. And a
    // relative `src` leads where a <base> says, which can have been injected since this bundle was requested.
    if (integrity || (writtenSrc && isRelative(writtenSrc))) {
        el.integrity = __PUG_REPLAY_SRI__;
        el.crossOrigin ?? (el.crossOrigin = 'anonymous'); // or a hash cannot be checked across origins
    }
    el.onload = () => {
        const { __pugReplay } = window;
        if (typeof __pugReplay?.startRecording === 'function') {
            resolve(__pugReplay);
        }
        else {
            reject(new Error(`${el.src} is not the recorder`)); // but a page the server sends for a missing file
        }
    };
    el.onerror = () => reject(new Error(`could not load ${el.src}`));
    document.head.appendChild(el);
});
