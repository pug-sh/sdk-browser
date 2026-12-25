import type { eventWithTime, serializedNodeWithId } from '@rrweb/types'
import { EventType, IncrementalSource, NodeType, record } from './vendor.js'

/** A recorded event as JSON, redacted. Only this module makes one, so nothing else can be uploaded. */
export type RedactedJson = string & { readonly __redacted: true }

export const MARKED = '[data-pug-no-capture]'
const TYPED = 'textarea,[contenteditable]:not([contenteditable="false" i])'

// How much of a place is recorded: all of it, no text, or nothing. What is inside it is never recorded more.
const SHOWN = 0
const MASKED = 1
const HIDDEN = 2

const FIELD_TAGS = new Set(['input', 'select', 'textarea'])

// Their value is the page's own wording, not something the visitor entered.
const BUTTON_TYPES = /^(?:button|checkbox|image|radio|reset|submit)$/i

// Where a page keeps what a field holds, such as the wrapper of a <textarea> that grows with its text.
const FIELD_COPY = /[-_:]value$|^aria-value/

const UNSEEN = /^(?:on|content$|srcdoc$)/

// Frameworks park a page's whole state in attributes such as data-page='{"user":…}'. A Tailwind class can start
// with a [ too.
const JSON_VALUE = /^\s*(?:\{|\[\s*(?:["'{[\]]|(?:-?\d[\d.]*|true|false|null)\s*[,\]]))/

const TEXT_ATTRIBUTES =
  /^(?:abbr|alt|datetime|download|label|placeholder|summary|title|value|aria-.*(?:label|description|text|placeholder))$/

// What a page's CSS asks of the attributes its scripts set, as in [data-state="open"].
const STATES = new Set(
  (
    ' open opened opening closed closing show shown hide hidden visible true false on off active inactive checked ' +
    'unchecked indeterminate mixed selected disabled enabled expanded collapsed loading loaded idle pending complete ' +
    'error invalid valid success warning danger info top right bottom left start center end horizontal vertical row ' +
    'column up down ascending descending light dark auto system none default primary secondary tertiary outline ghost ' +
    'solid link xs sm md lg xl small medium large full sticky fixed page step first last even odd'
  ).split(' '),
)

// What a web component is placed and styled by. Its other attributes are what the page tells it.
const STRUCTURE = /^(?:class|dir|exportparts|hidden|id|is|lang|part|role|slot|style|tabindex|rr_.*|_cssText)$/

const mask = (text: string): string => text.replace(/\S/g, '*')

// Read off the built-in prototypes: a form's field or a web component's own property can be named like any of these.
const read = <T extends Node, K extends keyof T>(prototype: T, key: K, node: Node): T[K] =>
  Reflect.get(prototype, key, node)

const ownLevel = (node: Node): number => {
  const type = read(Node.prototype, 'nodeType', node)
  if (type === 9 /* DOCUMENT_NODE */) {
    return read(Document.prototype, 'designMode', node) === 'on' ? MASKED : SHOWN
  }
  const matches = (selector: string) =>
    type === 1 /* ELEMENT_NODE */ && Element.prototype.matches.call(node as Element, selector)
  return matches(MARKED) ? HIDDEN : matches(TYPED) ? MASKED : SHOWN
}

/** What `node` is shown in. Leads out through slots, shadow roots and frames, where `closest()` stops. */
const shownIn = (node: Node): Node | null | undefined => {
  switch (read(Node.prototype, 'nodeType', node)) {
    case 9 /* DOCUMENT_NODE */:
      return read(Document.prototype, 'defaultView', node)?.frameElement
    case 11 /* DOCUMENT_FRAGMENT_NODE */:
      return (node as ShadowRoot).host
    case 1 /* ELEMENT_NODE */:
      return read(Element.prototype, 'assignedSlot', node) ?? read(Node.prototype, 'parentNode', node)
    default:
      return (node as Text).assignedSlot ?? node.parentNode
  }
}

/**
 * Takes out of a recorded event what the visitor entered, what the page marks, and what nobody sees on it.
 * rrweb only masks the fields it knows, and only blocks what is marked itself or has a marked ancestor in the
 * same shadow root.
 * @see docs/design-notes/session-replay.md#what-rrweb-leaves-in
 */
export const createRedactor = (
  scrubUrl: (url: string) => string,
  getSafeLinkTarget: (el: Element) => string | undefined,
  maskAllText: boolean,
) => {
  const around = maskAllText ? MASKED : SHOWN
  // For one event only: by the next, the page can have changed.
  const levels = new Map<Node, number>()

  const levelOf = (node: Node | null | undefined): number => {
    if (!node) {
      return HIDDEN // not on the page, so nothing says that it may be recorded
    }
    let level = node === document ? around : levels.get(node)
    if (level === undefined) {
      level = Math.max(ownLevel(node), levelOf(shownIn(node)))
      levels.set(node, level)
    }
    return level
  }

  const isShown = (id: number): boolean => levelOf(record.mirror.getNode(id)) !== HIDDEN

  const cleanText = (id: number, text: string): string => {
    const node = record.mirror.getNode(id)
    const level = levelOf(node)
    if (level === HIDDEN) {
      return ''
    }
    // A style sheet's text is no text of the page's.
    return level === MASKED && !/^style$/i.test(`${node?.parentNode?.nodeName}`) ? mask(text) : text
  }

  const cleanAttributes = (id: number, attributes: Record<string, unknown>): void => {
    const el = record.mirror.getNode(id)
    const tag = `${el?.nodeName}`.toLowerCase()
    const isWebComponent = tag.includes('-')
    const isDrawing = !!el && 'ownerSVGElement' in el
    // Of the place it is in: an editor's own attributes are the page's, not the visitor's.
    const isMasked = levelOf(el && shownIn(el)) === MASKED

    // Read by scripts rather than shown or used by CSS. In a drawing a name such as stroke-width is neither.
    const isForScripts = (name: string): boolean =>
      isWebComponent ? !STRUCTURE.test(name) : (isDrawing ? /^(?:data|aria)-/ : /[-:@]/).test(name)

    // Undefined drops the attribute.
    const clean = (name: string, value: string): string | undefined => {
      if ((tag === 'a' || tag === 'area') && /^(?:xlink:)?href$/.test(name)) {
        return getSafeLinkTarget(el as Element) ?? '#' // still a link, to the page's CSS
      }
      if (UNSEEN.test(name) || JSON_VALUE.test(value) || (tag === 'option' && name === 'selected')) {
        return undefined
      }
      if (
        FIELD_COPY.test(name) ||
        (isWebComponent && name === 'value') ||
        (isMasked &&
          (TEXT_ATTRIBUTES.test(name) || (isForScripts(name) && !value.split(/\s+/).every(word => STATES.has(word)))))
      ) {
        return mask(value)
      }
      if (name === 'style' || name === '_cssText') {
        return value // stringify scrubs the URLs in every kind of CSS
      }
      return name.endsWith('srcset') ? value.replace(/\S+/g, scrubUrl) : scrubUrl(value)
    }

    for (const [name, value] of Object.entries(attributes)) {
      if (typeof value === 'string') {
        attributes[name] = clean(name, value)
      }
    }
  }

  const cleanNode = (node: serializedNodeWithId): void => {
    if (node.type === NodeType.Text) {
      node.textContent = cleanText(node.id, node.textContent)
      return
    }
    if (node.type === NodeType.Element) {
      const { attributes, tagName } = node
      if (!isShown(node.id)) {
        // What rrweb makes of an element it blocks: an empty box of the same size.
        const { width, height } = (record.mirror.getNode(node.id) as Element).getBoundingClientRect()
        node.attributes = { class: attributes.class, rr_width: `${width}px`, rr_height: `${height}px` }
        node.childNodes = []
        return
      }
      const { value } = attributes
      if (FIELD_TAGS.has(tagName) && typeof value === 'string' && !BUTTON_TYPES.test(`${attributes.type}`)) {
        attributes.value = '*'.repeat(value.length)
      }
      if (tagName === 'textarea') {
        node.childNodes = [] // what it was first filled with, and only there once the visitor has cleared it
      }
      cleanAttributes(node.id, attributes)
    }
    if ('childNodes' in node) {
      node.childNodes.forEach(cleanNode)
    }
  }

  /**
   * The event as JSON, redacted, or undefined when none of it may be recorded. Changes `event` in place:
   * rrweb keeps nothing of it but node ids.
   */
  return (event: eventWithTime): RedactedJson | undefined => {
    levels.clear()
    if (event.type === EventType.Meta) {
      event.data.href = scrubUrl(event.data.href)
    } else if (event.type === EventType.FullSnapshot) {
      cleanNode(event.data.node)
    } else if (event.type !== EventType.IncrementalSnapshot) {
      return undefined
    } else if (event.data.source === IncrementalSource.Mutation) {
      const { data } = event
      data.adds = data.adds.filter(({ parentId }) => isShown(parentId))
      data.attributes = data.attributes.filter(({ id }) => isShown(id))
      data.texts = data.texts.filter(({ id }) => isShown(id))
      if (![data.adds, data.attributes, data.texts, data.removes].some(changes => changes.length > 0)) {
        return undefined
      }
      for (const { node } of data.adds) {
        cleanNode(node)
      }
      for (const { id, attributes } of data.attributes) {
        cleanAttributes(id, attributes)
      }
      for (const text of data.texts) {
        text.value = cleanText(text.id, text.value ?? '')
      }
    } else if (event.data.source === IncrementalSource.Input) {
      if (!isShown(event.data.id)) {
        return undefined
      }
      if (maskAllText) {
        event.data.text = mask(event.data.text) // rrweb leaves in what a checkbox or radio button stands for
      }
    }
    // CSS reaches an event six ways (attributes, sheets, inserted rules…), so its URLs are found in the JSON:
    // first those without quotes, then all with, since @import and image-set() take one without url().
    return JSON.stringify(event)
      .replace(/(url\(\s*)([^"')\\]+)/g, (_, open: string, url: string) => open + scrubUrl(url))
      .replace(
        /(\\"|')([^"'\\]*[?#][^"'\\]*)/g,
        (_, quote: string, url: string) => quote + scrubUrl(url),
      ) as RedactedJson
  }
}

const BLANK_IMAGE = 'data:image/gif;base64,R0lGODlhAQABAAAAACwAAAAAAQABAAA='

/**
 * Replaces inline files, fonts aside, of at least `length` base64 characters. They barely compress and
 * every snapshot repeats them, and a big one is often the preview of a file the visitor has just picked.
 */
export const dropInlineFiles = (json: RedactedJson, length: number): RedactedJson =>
  // Measured afterwards: with {length,} in the pattern, a file of a few MB overflows the stack.
  json.replace(/data:(?![\w.+/-]*font)[\w.+/-]+(?:;[\w=-]+)*;base64,([\w+/=]*)/g, (file, base64: string) =>
    base64.length < length ? file : BLANK_IMAGE,
  ) as RedactedJson
