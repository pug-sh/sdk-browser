import type * as RecorderModule from './recorder.js'

/** The CDN build swaps this module for load-cdn.ts: a classic script has no module to import. */
export const loadRecorder = (): Promise<typeof RecorderModule> => import('./recorder.js')
