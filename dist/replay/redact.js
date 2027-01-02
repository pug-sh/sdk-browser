import { absoluteCssUrls, cleanCssUrls, followLink, missingBase, readLink, readStyle, restoreCss, rulesOf, } from './css.js';
import { EventType, IncrementalSource, NodeType, record } from './vendor.js';
// Marked, but recorded with its text masked. With any other value a place is left out, so that a typo shows nothing.
const MARKED_TO_MASK = '[data-pug-no-capture="mask"]';
export const MARKED = `[data-pug-no-capture]:not(${MARKED_TO_MASK})`;
const TYPED = 'textarea,[contenteditable]:not([contenteditable="false" i])';
// The browser fills <selectedcontent> with a copy of the chosen option, which carries no mark of the original's.
const LEFT_OUT = `${MARKED},selectedcontent`;
// How much of a place is recorded: all of it, no text, no text or addresses of pages, none of those or media, or
// nothing. What is inside it is never recorded more.
const SHOWN = 0;
const MASKED = 1;
const PRIVATE = 2;
const ENTERED = 3;
const HIDDEN = 4;
const FIELD_TAGS = new Set(['input', 'select', 'textarea']);
// Their value is the page's own wording, not something the visitor entered.
const BUTTON_TYPES = /^(?:button|checkbox|image|radio|reset|submit)$/i;
// Where a page keeps what a field holds, such as the wrapper of a <textarea> that grows with its text,
// or the modelvalue that Vue leaves on a component's element.
const FIELD_COPY = /.value$|^aria-value/;
// Whose value is the page's own. An <input>'s is masked before it gets here.
const VALUE_TAGS = /^(?:button|data|input|li|meter|option|param|progress)$/;
const MEDIA = /^(?:background|cite|data|poster|rr_src|src|srcset)$/;
// The address of a page, as a link's is. That of an embedded one is not needed to play the recording.
const PAGE_ADDRESS = /^(?:form action|(?:button|input) formaction|(?:embed|\S*frame) (?:rr_)?src|object data|\S+ (?:cite|href|itemid))$/;
// These can name a file as well. SHOWN_WITH tells one that the page is shown with: any other leads to a page, and that
// of a <link> often to this one, as a canonical address does.
const FILE_ADDRESS = /^(?:embed src|link href|object data)$/;
const SHOWN_WITH = /\b(?:audio|font|image|video|icon|style)/i;
// A whole document in an attribute, like srcdoc.
const INLINE_DOCUMENT = /^\s*data:(?!(?:audio|font|image|video)\/|text\/css|application\/[\w.-]*font)[^,\s]*,/i;
const INLINE_DRAWING = /^\s*data:image\/svg/i;
const UNSEEN = /^(?:on|content$|ping$|srcdoc$)/;
// Frameworks park a page's whole state in attributes such as data-page='{"user":…}'. A Tailwind class can start
// with a [ too.
const JSON_VALUE = /^\s*(?:\{|\[\s*(?:["'{[\]]|(?:-?\d[\d.]*|true|false|null)\s*[,\]]))/;
const TEXT_ATTRIBUTES = /^(?:abbr|alt|datetime|download|label|placeholder|summary|title|value|aria-.*(?:label|description|text|placeholder))$/;
// What a page's CSS asks of the attributes its scripts set, as in [data-state="open"].
const STATES = new Set((' open opened opening closed closing show shown hide hidden visible true false on off active inactive checked ' +
    'unchecked indeterminate mixed selected disabled enabled expanded collapsed loading loaded idle pending complete ' +
    'error invalid valid success warning danger info top right bottom left start center end horizontal vertical row ' +
    'column up down ascending descending light dark auto system none default primary secondary tertiary outline ghost ' +
    'solid link xs sm md lg xl small medium large full sticky fixed page step first last even odd').split(' '));
// What a web component is placed and styled by. Its other attributes are what the page tells it.
const STRUCTURE = /^(?:class|dir|exportparts|hidden|id|is|lang|part|role|slot|style|tabindex|rr_.*|_cssText)$/;
// Hold text that nothing here takes out. The recorder does not switch them on.
const UNREDACTED = new Set([
    IncrementalSource.CanvasMutation,
    IncrementalSource.Font,
    IncrementalSource.Log,
]);
const mask = (text) => text.replace(/\S/g, '*');
// Read off the built-in prototypes: a form's field, a web component's own property or an element on the page can be named
// like any of these.
const read = (prototype, key, node) => Reflect.get(prototype, key, node);
const baseOf = (node) => read(Node.prototype, 'baseURI', node ?? document);
const isShownWith = ({ as, rel, type }) => SHOWN_WITH.test(`${as} ${rel} ${type}`);
/** `url` as a full address, or undefined when it is none. */
const resolve = (url, base) => {
    try {
        return new URL(url, base).href;
    }
    catch {
        return undefined;
    }
};
/** What the addresses in a changed style sheet are relative to: for a <link>, the file it loads. */
const baseOfSheet = (id) => {
    const owner = record.mirror.getNode(id ?? -1);
    // On a document or a web component, `sheet` can be the page's own: a frame of that name, for one.
    const file = owner?.nodeName === 'LINK' && owner.sheet?.href;
    return file || baseOf(owner);
};
export const shadowRootOf = (el) => read(Element.prototype, 'shadowRoot', el);
export const documentSheets = (doc) => read(Document.prototype, 'adoptedStyleSheets', doc) ?? [];
/** The constructed style sheets of a document, or of a web component. None where the page hides them. */
const sheetsOf = (id) => {
    const node = record.mirror.getNode(id);
    const isDocument = read(Node.prototype, 'nodeType', node) === 9; /* DOCUMENT_NODE */
    return isDocument ? documentSheets(node) : (shadowRootOf(node)?.adoptedStyleSheets ?? []);
};
const matches = (node, selector) => read(Node.prototype, 'nodeType', node) === 1 /* ELEMENT_NODE */ &&
    Element.prototype.matches.call(node, selector);
const ownLevel = (node) => {
    if (read(Node.prototype, 'nodeType', node) === 9 /* DOCUMENT_NODE */) {
        return read(Document.prototype, 'designMode', node) === 'on' ? ENTERED : SHOWN;
    }
    if (matches(node, LEFT_OUT)) {
        return HIDDEN;
    }
    return matches(node, TYPED) ? ENTERED : matches(node, MARKED_TO_MASK) ? PRIVATE : SHOWN;
};
/** What `node` is shown in. Leads out through slots, shadow roots and frames, where `closest()` stops. */
const shownIn = (node) => {
    switch (read(Node.prototype, 'nodeType', node)) {
        case 9 /* DOCUMENT_NODE */:
            return read(Document.prototype, 'defaultView', node)?.frameElement;
        case 11 /* DOCUMENT_FRAGMENT_NODE */:
            return node.host;
        case 1 /* ELEMENT_NODE */:
            return read(Element.prototype, 'assignedSlot', node) ?? read(Node.prototype, 'parentNode', node);
        default:
            return node.assignedSlot ?? node.parentNode;
    }
};
/**
 * Takes out of a recorded event what the visitor entered, what the page marks, and what nobody sees on it.
 * rrweb only masks the fields it knows, and only blocks what is marked itself or has a marked ancestor in the
 * same shadow root.
 * @see docs/design-notes/session-replay.md#what-rrweb-leaves-in
 */
export const createRedactor = (scrubUrl, maskPageUrl, getSafeLinkTarget, onCssLoad, onCssFail) => {
    let around = SHOWN;
    // For one event only: by the next, the page can have changed. Weak, or the last one would keep its page in memory.
    let levels = new WeakMap();
    // The number that rrweb gave each constructed style sheet after the last snapshot, and the nodes that have adopted it.
    let numbers = new WeakMap();
    const adopters = new Map();
    const levelOf = (node) => {
        if (!node) {
            return HIDDEN; // not on the page, so nothing says that it may be recorded
        }
        let level = node === document ? Math.max(around, ownLevel(node)) : levels.get(node);
        if (level === undefined) {
            level = Math.max(ownLevel(node), levelOf(shownIn(node)));
            levels.set(node, level);
        }
        return level;
    };
    const isShown = (id) => levelOf(record.mirror.getNode(id)) !== HIDDEN;
    const cleanText = (id, text) => {
        const node = record.mirror.getNode(id);
        const level = levelOf(node);
        if (level === HIDDEN) {
            return '';
        }
        // A style sheet's text is no text of the page's.
        if (/^style$/i.test(`${node?.parentNode?.nodeName}`)) {
            return absoluteCssUrls(text, baseOf(node));
        }
        return level !== SHOWN ? mask(text) : text;
    };
    const cleanAttributes = (id, attributes) => {
        const el = record.mirror.getNode(id);
        const tag = `${el?.nodeName}`.toLowerCase();
        const isWebComponent = tag.includes('-');
        const isDrawing = !!el && 'ownerSVGElement' in el;
        // Of the place it is in: an editor's own attributes are the page's, not the visitor's. A marker covers its element.
        const place = Math.max(levelOf(el && shownIn(el)), el && matches(el, MARKED_TO_MASK) ? PRIVATE : SHOWN);
        const isMasked = place !== SHOWN;
        // Read by scripts rather than shown or used by CSS. In a drawing a name such as stroke-width is neither.
        const isForScripts = (name) => isWebComponent ? !STRUCTURE.test(name) : (isDrawing ? /^(?:data|aria)-/ : /[-:@]/).test(name);
        const holdsText = (url) => INLINE_DOCUMENT.test(url) || (isMasked && INLINE_DRAWING.test(url));
        // By the rules for a URL in an attribute of its own. One like url(#a) is no picture but a part of this page.
        const cleanStyle = (css) => {
            const style = cleanCssUrls(absoluteCssUrls(css, baseOf(el)), (url, isAddress) => holdsText(url) || (place === ENTERED && isAddress() && !url.startsWith('#')) ? BLANK_IMAGE : url);
            // A drawing with the wrong quotes in it goes on after what CSS takes for its end.
            return isMasked && /<|%3c/i.test(style) ? undefined : style;
        };
        // Not left to getSafeLinkTarget(), which finds no marker outside the web component that a link is in.
        const cleanPageUrl = (url) => url && place < PRIVATE ? maskPageUrl(url) : undefined;
        // Undefined drops the attribute.
        const clean = (name, value) => {
            if ((tag === 'a' || tag === 'area') && /^(?:xlink:)?href$/.test(name)) {
                return cleanPageUrl(getSafeLinkTarget(el)) ?? '#'; // still a link, to the page's CSS
            }
            if (UNSEEN.test(name) || JSON_VALUE.test(value) || (tag === 'option' && name === 'selected')) {
                return undefined;
            }
            const isSrcset = name.endsWith('srcset');
            if ((isSrcset ? value.split(/\s+|,(?=data:)/i) : [value]).some(holdsText)) {
                return undefined;
            }
            // A picture put into an editor is as much the visitor's as the text around it.
            if (place === ENTERED && (MEDIA.test(name) || (tag === 'image' && /^(?:xlink:)?href$/.test(name)))) {
                return undefined;
            }
            if (FIELD_COPY.test(name) ||
                (name === 'value' && !VALUE_TAGS.test(tag)) ||
                (isMasked &&
                    (TEXT_ATTRIBUTES.test(name) || (isForScripts(name) && !value.split(/\s+/).every(word => STATES.has(word)))))) {
                return mask(value);
            }
            if (name === 'style') {
                return cleanStyle(value);
            }
            if (name === '_cssText') {
                // Its URLs are scrubbed below, with those of all other CSS.
                const owner = el;
                return restoreCss(value, owner, css => onCssLoad(owner, css), onCssFail);
            }
            if (name === 'poster') {
                const url = value.trim();
                return scrubUrl(missingBase(url, baseOf(el)) + url);
            }
            // In a drawing, an href names a file or another part of it. An <object> without an address shows nothing, and with
            // the page's own the player would load that.
            const attribute = `${tag} ${name}`;
            const isFile = isDrawing
                ? name === 'href'
                : FILE_ADDRESS.test(attribute) && (!value || isShownWith(el));
            if (PAGE_ADDRESS.test(attribute) && !isFile) {
                return cleanPageUrl(resolve(value, baseOf(el)));
            }
            return isSrcset ? value.replace(/\S+/g, scrubUrl) : scrubUrl(value);
        };
        for (const [name, value] of Object.entries(attributes)) {
            if (typeof value === 'string') {
                attributes[name] = clean(name, value);
            }
            else if (name === 'style' && value) {
                // Only what has changed in it: each property's value, some in a list with its priority.
                attributes[name] = JSON.parse(JSON.stringify(value), (_, part) => typeof part === 'string' ? cleanStyle(part) : part);
            }
        }
        if (tag === 'link') {
            const link = el;
            // Without the title: of style sheets that have one, the player shows only those named like the first.
            followLink(link, css => onCssLoad(link, css, { title: '' }), onCssFail);
        }
    };
    const cleanNode = (node) => {
        if (node.type === NodeType.Text) {
            node.textContent = cleanText(node.id, node.textContent);
            return;
        }
        if (node.type === NodeType.Element) {
            const { attributes, tagName } = node;
            if (!isShown(node.id)) {
                // What rrweb makes of an element it blocks: an empty box of the same size.
                const { width, height } = record.mirror.getNode(node.id).getBoundingClientRect();
                node.attributes = { class: attributes.class, rr_width: `${width}px`, rr_height: `${height}px` };
                node.childNodes = [];
                return;
            }
            const el = record.mirror.getNode(node.id);
            if (FIELD_TAGS.has(tagName)) {
                // Where the field is empty or not ticked now, rrweb leaves in what the page's HTML says.
                const { value, checked } = el;
                if (!checked) {
                    delete attributes.checked;
                }
                if (typeof attributes.value === 'string' && !BUTTON_TYPES.test(`${attributes.type}`)) {
                    attributes.value = '*'.repeat(value?.length ?? 0); // none on an <input> inside a drawing
                }
            }
            if (tagName === 'textarea') {
                node.childNodes = []; // what it was first filled with, and only there once the visitor has cleared it
            }
            if (tagName === 'link') {
                const link = el;
                // rrweb looks for the CSS by the `href`. That names another file while the <link> is loading it, and, when it is
                // relative, after a pushState(). And another <link> can show the file while this one, a preload, does not.
                if ((link.sheet || attributes._cssText) && link.sheet?.href !== link.href) {
                    attributes._cssText = readLink(link);
                }
            }
            if (tagName === 'style' && !attributes._cssText && node.childNodes.length === 0) {
                const css = readStyle(el);
                if (css) {
                    attributes._cssText = css;
                }
            }
            cleanAttributes(node.id, attributes);
        }
        if ('childNodes' in node) {
            node.childNodes.forEach(cleanNode);
        }
    };
    /**
     * The event as JSON, redacted, or undefined when none of it may be recorded. Changes `event` in place:
     * rrweb keeps its nodes, but reads only their ids.
     */
    return (event, maskAllText) => {
        levels = new WeakMap();
        around = maskAllText ? MASKED : SHOWN;
        let base;
        if (event.type === EventType.Meta) {
            event.data.href = maskPageUrl(event.data.href);
        }
        else if (event.type === EventType.FullSnapshot) {
            adopters.clear();
            numbers = new WeakMap();
            cleanNode(event.data.node);
        }
        else if (event.type !== EventType.IncrementalSnapshot) {
            return undefined;
        }
        else if (event.data.source === IncrementalSource.Mutation) {
            const { data } = event;
            data.adds = data.adds.filter(({ parentId }) => isShown(parentId));
            data.attributes = data.attributes.filter(({ id }) => isShown(id));
            data.texts = data.texts.filter(({ id }) => isShown(id));
            if (![data.adds, data.attributes, data.texts, data.removes].some(changes => changes.length > 0)) {
                return undefined;
            }
            for (const { node } of data.adds) {
                cleanNode(node);
            }
            for (const { id, attributes } of data.attributes) {
                cleanAttributes(id, attributes);
            }
            for (const text of data.texts) {
                text.value = cleanText(text.id, text.value ?? '');
            }
        }
        else if (event.data.source === IncrementalSource.Input) {
            const level = levelOf(record.mirror.getNode(event.data.id));
            if (level === HIDDEN) {
                return undefined;
            }
            if (level !== SHOWN) {
                event.data.text = mask(event.data.text); // rrweb leaves in what a checkbox or radio button stands for
            }
        }
        else if (event.data.source === IncrementalSource.MouseInteraction) {
            // Where on a marked keypad the visitor clicks says what they enter.
            if (!isShown(event.data.id)) {
                return undefined;
            }
        }
        else if (event.data.source === IncrementalSource.MouseMove ||
            event.data.source === IncrementalSource.TouchMove ||
            event.data.source === IncrementalSource.Drag) {
            event.data.positions = event.data.positions.filter(({ id }) => isShown(id));
            if (event.data.positions.length === 0) {
                return undefined;
            }
        }
        else if (event.data.source === IncrementalSource.StyleSheetRule ||
            event.data.source === IncrementalSource.StyleDeclaration) {
            const { id, styleId } = event.data;
            // Whether one still has it is asked of its list, because rrweb misses a splice().
            const isRecorded = id === undefined
                ? [...(adopters.get(styleId) ?? [])].some(node => isShown(node) && sheetsOf(node).some(sheet => numbers.get(sheet) === styleId))
                : isShown(id);
            if (!isRecorded) {
                adopters.delete(styleId); // so that the next to adopt it gets its rules as they are by then
                return undefined;
            }
            base = baseOfSheet(id);
        }
        else if (event.data.source === IncrementalSource.AdoptedStyleSheet) {
            const { data } = event;
            if (!isShown(data.id)) {
                return undefined;
            }
            const sheets = sheetsOf(data.id);
            data.styleIds.forEach((styleId, i) => {
                // rrweb gives the rules only once, which can have been for a node that is left out.
                if (!adopters.has(styleId) && !data.styles?.some(style => style.styleId === styleId)) {
                    const rules = rulesOf(sheets[i] ?? null);
                    data.styles ?? (data.styles = []);
                    data.styles.push({ styleId, rules: rules.map(({ cssText: rule }, index) => ({ rule, index })) });
                }
                if (sheets[i]) {
                    numbers.set(sheets[i], styleId);
                }
                adopters.set(styleId, (adopters.get(styleId) ?? new Set()).add(data.id));
            });
            base = baseOfSheet(data.id);
        }
        else if (UNREDACTED.has(event.data.source)) {
            return undefined;
        }
        // CSS reaches an event six ways (attributes, sheets, inserted rules…), so its URLs are looked for in every
        // string.
        return JSON.stringify(event, (_, value) => typeof value === 'string'
            ? cleanCssUrls(base === undefined ? value : absoluteCssUrls(value, base), scrubUrl)
            : value);
    };
};
const BLANK_IMAGE = 'data:image/gif;base64,R0lGODlhAQABAAAAACwAAAAAAQABAAA=';
/**
 * Replaces inline files, fonts aside, of at least `length` base64 characters. They barely compress and
 * every snapshot repeats them, and a big one is often the preview of a file the visitor has just picked.
 */
export const dropInlineFiles = (json, length) => 
// Measured afterwards: with {length,} in the pattern, a file of a few MB overflows the stack.
json.replace(/data:(?![\w.+/-]*font)[\w.+/-]+(?:;[\w=-]+)*;base64,([\w+/=]*)/g, (file, base64) => base64.length < length ? file : BLANK_IMAGE);
