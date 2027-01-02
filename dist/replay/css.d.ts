/** Puts escapes only into what had some, because page text with a url() or quotes in it comes through here too. */
export declare const cleanCssUrls: (css: string, clean: (url: string, isAddress: () => boolean) => string) => string;
/** What `url` lacks to be a full address. One like #id lacks nothing, because it points into the page. */
export declare const missingBase: (url: string, base: string) => string;
export declare const absoluteCssUrls: (css: string, base: string) => string;
/** The rules of `sheet`, or none for a file that a script may not read. */
export declare const rulesOf: (sheet: CSSStyleSheet | null) => CSSRule[];
/**
 * What to give restoreCss for a `<style>` that rrweb fails to read out, as one with an `@import` whose file is still
 * loading: its text, because Firefox has no sheet yet, or a blank when all its rules were inserted.
 */
export declare const readStyle: ({ sheet, textContent, baseURI }: HTMLStyleElement) => string;
/** What `link` shows, whichever file its `href` names. */
export declare const readLink: (link: HTMLLinkElement) => string;
/**
 * Calls `onChange` with the CSS of a `<link>` once it shows another sheet than was recorded. Looks for about a minute
 * from the last call, because Chrome 131, for one, has no event for the second file that a `<link>` loads.
 */
export declare const followLink: (link: HTMLLinkElement, onChange: (css: string) => void, onFail: (err: unknown) => void, delay?: number) => void;
/**
 * Restores in `css`, as rrweb read it out of `owner`'s sheet, what the browser leaves out, such as the photo in
 * `background: var(--photo); background-size: cover`, and what rrweb leaves out of an `@import`, its conditions and its
 * place. What has to be looked up in files comes later, in `onLoad`.
 */
export declare const restoreCss: (css: string, owner: HTMLStyleElement | HTMLLinkElement, onLoad: (css: string) => void, onFail: (err: unknown) => void) => string;
