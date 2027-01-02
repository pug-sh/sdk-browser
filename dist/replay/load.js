/** The CDN build swaps this module for load-cdn.ts: a classic script has no module to import. */
export const loadRecorder = () => import('./recorder.js');
