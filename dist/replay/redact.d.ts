import type { eventWithTime } from '@rrweb/types';
/** A recorded event as JSON, redacted. Only this module makes one, so nothing else can be uploaded. */
export type RedactedJson = string & {
    readonly __redacted: true;
};
export declare const MARKED = "[data-pug-no-capture]:not([data-pug-no-capture=\"mask\"])";
export declare const shadowRootOf: (el: Node) => ShadowRoot | null;
export declare const documentSheets: (doc: Node) => readonly CSSStyleSheet[];
/**
 * Takes out of a recorded event what the visitor entered, what the page marks, and what nobody sees on it.
 * rrweb only masks the fields it knows, and only blocks what is marked itself or has a marked ancestor in the
 * same shadow root.
 * @see docs/design-notes/session-replay.md#what-rrweb-leaves-in
 */
export declare const createRedactor: (scrubUrl: (url: string) => string, maskPageUrl: (url: string) => string, getSafeLinkTarget: (el: Element) => string | undefined, onCssLoad: (owner: HTMLStyleElement | HTMLLinkElement, css: string, more?: {
    title: string;
}) => void, onCssFail: (err: unknown) => void) => (event: eventWithTime, maskAllText: boolean) => RedactedJson | undefined;
/**
 * Replaces inline files, fonts aside, of at least `length` base64 characters. They barely compress and
 * every snapshot repeats them, and a big one is often the preview of a file the visitor has just picked.
 */
export declare const dropInlineFiles: (json: RedactedJson, length: number) => RedactedJson;
