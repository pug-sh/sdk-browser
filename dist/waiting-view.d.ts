/** What of the address says which page this is: the path and a hash router's route, but no query and no anchor. */
export declare const currentPage: () => string;
export declare const sendWaitingView: () => void;
/** Only one waits at a time, so the one of the page before goes first. */
export declare const holdView: (send: () => void) => void;
/** For a page view of the current page that is sent by hand: ours would count that page again. */
export declare const dropWaitingView: () => void;
