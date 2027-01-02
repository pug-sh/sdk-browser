/**
 * Who answered a call: Pug, a stranger who refused it with one of Connect's codes, or nobody, which is also said of a
 * page that comes back.
 */
export type Answerer = 'pug' | 'stranger' | 'nobody';
/** The CDN entry tells where its script came from. Code that was imported can't know. */
export declare const noteScript: (src: string | undefined) => void;
/**
 * Where calls go: to `endpoint`, or to `fallbackEndpoint` while Pug doesn't answer at the first. Everything that sends
 * shares one of these, so what one call learns helps the next.
 * @see docs/design-notes/fallback-endpoint.md
 */
export declare const createEndpoints: (endpoint: string, fallbackEndpoint?: string | undefined) => {
    hasFallback: boolean;
    /**
     * The addresses that a call asks, one after the other until Pug answers. While nobody answers at either, a call
     * that is `repeated` anyway asks one of them, in turns, or an outage of Pug's would bring it twice the requests.
     */
    inOrder(repeated: boolean): Generator<{
        /** This one is Pug's own, so a refusal from here counts without Pug's name as well. */
        isSecond: boolean;
        /** The mark lets the server count what comes this way. A header it doesn't know would fail the preflight. */
        url: (path: string) => string;
        note: (who: Answerer, reason?: unknown) => void;
    }, void, unknown>;
    /** For a page that closes: it has one try, and doesn't learn what came of it. */
    farewell: () => {
        /** This one is Pug's own, so a refusal from here counts without Pug's name as well. */
        isSecond: boolean;
        /** The mark lets the server count what comes this way. A header it doesn't know would fail the preflight. */
        url: (path: string) => string;
        note: (who: Answerer, reason?: unknown) => void;
    };
    /** Whether an address is left to try, and Pug isn't known to answer at the other. */
    isUndecided: () => boolean;
    /** For a withdrawal of consent: what is under way now goes to no second address. */
    callOffRepeats: () => void;
};
export type Endpoints = ReturnType<typeof createEndpoints>;
