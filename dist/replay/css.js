// Repairs the CSS that is recorded of a page. The SDK has none of its own.
// Whole tokens, comments and escapes too, so that a quote inside one is not taken for the start of the next. A url()
// that does not start with a quote goes on to its `)`, over any quote inside.
const CSS_URL = /\\[^]|\/\*[^]*?\*\/|(url\(\s*)?("[^"\\\n]*(?:\\[^][^"\\\n]*)*|'[^'\\\n]*(?:\\[^][^'\\\n]*)*)(["']?)|(url\(\s*)([^\\)]*(?:\\[^][^\\)]*)*)/gi;
// Where a string is an address, or stops being one.
const SCOPE = /@import|image-set\(|[(){};]/gi;
// One in hex takes a space after it along.
const ESCAPE = /\\(?:([\da-f]{1,6})\s?|\n|([^]))/gi;
const withoutEscapes = (written) => written.replace(ESCAPE, (_, hex, char = '') => hex ? String.fromCodePoint(Math.min(Number.parseInt(hex, 16), 0x10ffff)) : char);
/**
 * Strings outside a url() too, since @import and image-set() take an address as one. `isAddress` says if it is.
 * `map` gets each as the browser reads it and as it is written, and returns what to write.
 */
const mapCssUrls = (css, map) => {
    const scopes = []; // for each open bracket or @import: is a string directly in it an address?
    let between = ''; // the CSS between the tokens that isInScope has not read yet
    let end = 0;
    const isInScope = () => {
        for (const [mark] of between.matchAll(SCOPE)) {
            if (mark === ')') {
                scopes.pop();
            }
            else if (mark === '(' || mark.length > 1) {
                scopes.push(mark !== '(');
            }
            else {
                scopes.length = 0;
            }
        }
        between = '';
        return scopes[scopes.length - 1] === true;
    };
    const mapWritten = (written, isAddress) => map(withoutEscapes(written), written, isAddress);
    return css.replace(CSS_URL, (token, open = '', quoted, close = '', bareOpen, bare = '', at = 0) => {
        between += css.slice(end, at);
        end = at + token.length;
        const mapped = quoted
            ? open + quoted[0] + mapWritten(quoted.slice(1), () => open !== '' || isInScope()) + close
            : bareOpen
                ? bareOpen + mapWritten(bare, () => true)
                : token;
        if (open || bareOpen) {
            between += '('; // the token ends ahead of its `)`
        }
        return mapped;
    });
};
/** Puts escapes only into what had some, because page text with a url() or quotes in it comes through here too. */
export const cleanCssUrls = (css, clean) => mapCssUrls(css, (url, written, isAddress) => {
    const cleaned = clean(url, isAddress);
    return cleaned === url ? written : url === written ? cleaned : cleaned.replace(/[\s\\"'()]/g, '\\$&');
});
/** What `url` lacks to be a full address. One like #id lacks nothing, because it points into the page. */
export const missingBase = (url, base) => {
    if (/^(?:$|#|[a-z][\w+.-]*:)/i.test(url)) {
        return '';
    }
    try {
        const start = /^[/?]/.exec(url)?.[0];
        const { protocol, href } = new URL(start ?? '.', base);
        return url.startsWith('//') ? protocol : start ? href.slice(0, -1) : href;
    }
    catch {
        return ''; // the base is one like about:blank
    }
};
export const absoluteCssUrls = (css, base) => mapCssUrls(css, (url, written, isAddress) => isAddress() ? missingBase(url.trimStart(), base).replace(/['()]/g, '\\$&') + written.trimStart() : written);
// Not a custom property's, which can be empty.
const LOST_VALUE = /[{;]\s*(?!--)[\w-]+:\s+(?:!important)?;/;
// The browser does not look into a value with one of these until it is used, so it cannot say what a shorthand set.
// Nor can it for `font: menu`.
const SUBSTITUTED = /(?:\b(?:var|env|attr|if)|--[\w-]+)\(|\bfont:/i;
// What rrweb puts between the text nodes of a <style>.
const SPLIT = '/* rr_split */';
// A script cannot make a sheet that has one, and the browser logs a warning.
const IMPORT = /@import\s*(?:url\([^)]*\)|"[^"]*"|'[^']*')?[^;]*;?/gi;
const KEPT = /--pug-\d+-/g;
const withoutComments = (css) => css.replace(CSS_URL, token => (token.startsWith('/*') ? ' ' : token));
const parse = (css) => {
    const sheet = new CSSStyleSheet();
    sheet.replaceSync(css.replace(IMPORT, ''));
    return sheet.cssRules;
};
const textOf = (rules) => Array.from(rules, ({ cssText }) => cssText);
/** The rules of `source` that lose a value when they are read out, each with its text as it was written. */
const findLosses = (source) => {
    const css = withoutComments(source);
    const rules = textOf(parse(css));
    let count = 0;
    // As custom properties, which the browser reads out as they were written. Numbered, so that none replaces another.
    const kept = parse(css.replace(/[^{}]+[{}]?/g, block => SUBSTITUTED.test(block)
        ? block.replace(/(?:^|;)\s*(?=[\w-]+\s*:[^;{]*[;}])/g, start => `${start}--pug-${count++}-`)
        : block));
    const losses = new Map();
    if (rules.length === kept.length) {
        rules.forEach((rule, i) => {
            if (LOST_VALUE.test(rule)) {
                losses.set(rule, kept[i].cssText.replace(KEPT, ''));
            }
        });
    }
    return losses;
};
const lossesOf = new WeakMap();
/** What is known to get lost in `sheet`. While that is nothing because its file has to be read, it is added to `files`. */
const lossesIn = (sheet, owner, files) => {
    const known = lossesOf.get(sheet);
    if (known) {
        return known;
    }
    if (sheet.href) {
        files.add(sheet);
        return new Map();
    }
    const losses = findLosses(owner.textContent ?? '');
    lossesOf.set(sheet, losses);
    return losses;
};
/** Looks up in its file what gets lost in `sheet`, and says whether that is anything. */
const loadLosses = async (sheet, onFail) => {
    let losses = new Map();
    try {
        const url = new URL(sheet.href);
        url.username = url.password = ''; // fetch() refuses an address with those the page was opened with
        // Not a blob:, for which the browser logs an error once the page has revoked it.
        const response = url.protocol === 'blob:' ? undefined : await fetch(url.href, { cache: 'force-cache' });
        if (!response?.ok) {
            throw new Error(`cannot read ${url}`);
        }
        losses = findLosses(await response.text());
    }
    catch (err) {
        onFail(err);
    }
    lossesOf.set(sheet, losses);
    return losses.size > 0;
};
const isImport = (rule) => 'styleSheet' in rule;
/** The rules of `sheet`, or none for a file that a script may not read. */
export const rulesOf = (sheet) => {
    try {
        return Array.from(sheet?.cssRules ?? []);
    }
    catch {
        return [];
    }
};
/**
 * The `@import`s that are left to the player, and the rules, those of imported files included. Without `files`, as the
 * browser reads them out, with values missing.
 */
const readOut = (sheet, owner, files, cssRules = sheet.cssRules) => {
    const base = sheet.href ?? owner.baseURI;
    let layers;
    let imports = '';
    let rules = '';
    for (const rule of Array.from(cssRules)) {
        const { cssText } = rule;
        const source = (files && LOST_VALUE.test(cssText) && lossesIn(sheet, owner, files).get(cssText)) || cssText;
        const css = absoluteCssUrls(source, base);
        if (!isImport(rule)) {
            rules += css;
            continue;
        }
        layers ?? (layers = rules); // the first @import can only have an `@layer a, b;` ahead of it, which sets their order
        const { layerName, media, supportsText } = rule;
        try {
            const [left, imported] = readOut(rule.styleSheet, owner, files);
            let text = imported;
            if (layerName != null) {
                text = `@layer ${layerName}{${text}}`;
            }
            if (supportsText) {
                text = `@supports (${supportsText}){${text}}`;
            }
            if (media.mediaText) {
                text = `@media ${media.mediaText}{${text}}`;
            }
            // An @import counts only ahead of all rules, so none can be put under a condition.
            if (left && text !== imported) {
                imports += css;
            }
            else {
                imports += left;
                rules += text;
            }
        }
        catch {
            imports += css; // not loaded yet, or from a site that does not let it be read
        }
    }
    return [imports && `${layers}${imports}`, rules];
};
/**
 * What to give restoreCss for a `<style>` that rrweb fails to read out, as one with an `@import` whose file is still
 * loading: its text, because Firefox has no sheet yet, or a blank when all its rules were inserted.
 */
export const readStyle = ({ sheet, textContent, baseURI }) => textContent?.match(IMPORT) ? absoluteCssUrls(textContent, baseURI) : rulesOf(sheet).length > 0 ? ' ' : '';
/** What `link` shows, whichever file its `href` names. */
export const readLink = (link) => {
    const { sheet } = link;
    try {
        return (sheet && readOut(sheet, link).join('')) || ' '; // for '' the player would bring back a file it has shown before
    }
    catch {
        return `@import ${JSON.stringify(sheet?.href)};`;
    }
};
// The sheet that each <link> had when its CSS was recorded last.
const recorded = new WeakMap();
const timers = new WeakMap();
/**
 * Calls `onChange` with the CSS of a `<link>` once it shows another sheet than was recorded. Looks for about a minute
 * from the last call, because Chrome 131, for one, has no event for the second file that a `<link>` loads.
 */
export const followLink = (link, onChange, onFail, delay = 100) => {
    clearTimeout(timers.get(link));
    if (recorded.has(link) && delay < 30000) {
        const look = () => {
            try {
                followLink(link, onChange, onFail, delay * 2);
                if (link.sheet !== recorded.get(link)) {
                    recorded.set(link, link.sheet);
                    onChange(readLink(link));
                }
            }
            catch (err) {
                onFail(err);
            }
        };
        timers.set(link, setTimeout(look, delay));
    }
};
/**
 * Restores in `css`, as rrweb read it out of `owner`'s sheet, what the browser leaves out, such as the photo in
 * `background: var(--photo); background-size: cover`, and what rrweb leaves out of an `@import`, its conditions and its
 * place. What has to be looked up in files comes later, in `onLoad`.
 */
export const restoreCss = (css, owner, onLoad, onFail) => {
    const { sheet } = owner;
    recorded.set(owner, sheet);
    const rules = rulesOf(sheet);
    const imports = rules.filter(isImport);
    // For most imports rrweb has the same, and to read out all of a large style sheet again takes long.
    if (!sheet || (css.includes(readOut(sheet, owner, undefined, imports).join('')) && !LOST_VALUE.test(css))) {
        return css;
    }
    try {
        const files = new Set();
        let restored = css;
        if (css.includes(SPLIT)) {
            const texts = Array.from(owner.childNodes, ({ textContent }) => withoutComments(textContent ?? ''));
            const parts = texts.join(SPLIT).split(IMPORT);
            const own = rules.filter(rule => !imports.includes(rule));
            if (textOf(parse(parts.join(''))).join() === textOf(own).join()) {
                parts[0] += readOut(sheet, owner, files, imports).join('');
                restored = absoluteCssUrls(parts.join(''), owner.baseURI);
            }
        }
        else if (imports.length > 0 || lossesIn(sheet, owner, files).size > 0) {
            restored = readOut(sheet, owner, files).join('');
        }
        if (files.size > 0) {
            Promise.all(Array.from(files, file => loadLosses(file, onFail)))
                .then(found => {
                // Meanwhile, the page can have given a <link> another file.
                if (found.includes(true) && owner.sheet === sheet) {
                    onLoad(restoreCss(css, owner, onLoad, onFail));
                }
            })
                .catch(onFail);
        }
        return restored;
    }
    catch (err) {
        onFail(err);
        return css;
    }
};
