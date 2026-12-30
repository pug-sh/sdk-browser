import { gunzipSync } from 'node:zlib'
import { fromBinary } from '@bufbuild/protobuf'
import type { eventWithTime, serializedNodeWithId } from '@rrweb/types'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { RecordingTrigger } from '../gen/common/v1/recording_pb.js'
import { UploadRecordingChunkRequestSchema } from '../gen/sdk/recordings/v1/recordings_pb.js'
import { configureUrlRedaction, getSafeLinkTarget, scrubResolvedUrl as scrubUrl } from '../utils.js'
import { startRecording } from './recorder.js'
import { createRedactor, dropInlineFiles } from './redact.js'
import { EventType, IncrementalSource, record } from './vendor.js'

const log = { debug: vi.fn(), warn: vi.fn(), error: vi.fn() }
const tick = () => new Promise(resolve => setTimeout(resolve, 0))
const find = <E extends Element = HTMLElement>(selector: string, root: ParentNode = document) =>
  root.querySelector(selector) as E
const setText = (el: Element, text: string) => {
  ;(el.firstChild as Text).data = text
}
const createTestRedactor = (maskPageUrl = scrubUrl) =>
  createRedactor(
    scrubUrl,
    maskPageUrl,
    getSafeLinkTarget,
    () => {},
    () => {},
  )
const sheetOf = (css: string): CSSStyleSheet => {
  const sheet = new CSSStyleSheet()
  sheet.replaceSync(css)
  return sheet
}
const render = (host: Element, html: string): ShadowRoot => {
  const root = host.attachShadow({ mode: 'open' })
  root.innerHTML = html
  return root
}

// Through the recorder and rrweb, so that these pin what is uploaded, whichever part an upgrade moves.
const recordPage = async (
  html: string | null,
  options: {
    change?: () => void | Promise<void>
    maskAllText?: boolean
    maskPageUrl?: (url: string) => string
  } = {},
) => {
  if (html !== null) {
    document.body.innerHTML = html
  }
  const uploaded: string[] = []
  const recorder = startRecording({
    session: () => ({
      sessionId: 'a',
      startTime: 1,
      distinctId: 'b',
      trigger: RecordingTrigger.SHARE,
      maskAllText: options.maskAllText ?? false,
    }),
    upload: async body => {
      uploaded.push(gunzipSync(fromBinary(UploadRecordingChunkRequestSchema, body).data).toString())
    },
    scrubUrl,
    maskPageUrl: options.maskPageUrl ?? scrubUrl,
    getSafeLinkTarget,
    log,
    leaving: { bytes: 0 },
  })
  await tick()
  await options.change?.()
  await tick()
  recorder.stop(false)
  await tick()
  return uploaded.join('\n')
}

const redactAttributes = (
  attributes: Record<string, unknown>,
  { maskAllText = false, el = document.createElement('div') as Element, maskPageUrl = scrubUrl } = {},
): Record<string, unknown> => {
  if (!el.isConnected) {
    document.body.append(el)
  }
  record.mirror.add(el, { id: 1 } as serializedNodeWithId)
  const event = {
    type: EventType.IncrementalSnapshot,
    data: {
      source: IncrementalSource.Mutation,
      texts: [],
      removes: [],
      adds: [],
      attributes: [{ id: 1, attributes: { ...attributes } }],
    },
    timestamp: 0,
  } as unknown as eventWithTime
  const json = createTestRedactor(maskPageUrl)(event, maskAllText) as string
  return JSON.parse(json).data.attributes[0].attributes
}

/** Of a rule that the page inserts into the style sheet of a <link>. */
const redactRule = (rule: string, href: string): string => {
  const link = document.head.appendChild(document.createElement('link'))
  Object.defineProperty(link, 'sheet', { value: { href } })
  record.mirror.add(link, { id: 1 } as serializedNodeWithId)
  const data = { source: IncrementalSource.StyleSheetRule, id: 1, adds: [{ rule, index: 0 }] }
  const event = { type: EventType.IncrementalSnapshot, data, timestamp: 0 } as unknown as eventWithTime
  return JSON.parse(createTestRedactor()(event, false) as string).data.adds[0].rule
}

afterEach(() => {
  configureUrlRedaction(undefined)
  document.head.replaceChildren()
  document.body.replaceChildren()
  // A recording that was given up holds no secret either.
  expect(log.warn).not.toHaveBeenCalled()
  vi.clearAllMocks()
})

describe('createRedactor', () => {
  it('drops what nobody sees on the page', async () => {
    document.head.innerHTML = '<meta name="user-email" content="SECRET-meta">'
    const json = await recordPage(
      `<!-- SECRET-comment --><div data-page='{"user":"SECRET-state"}' data-list=' ["SECRET-list"]' onclick="SECRET-handler">shown</div>
       <a href="/a" ping="/SECRET-ping">b</a><iframe sandbox srcdoc="<p>SECRET-frame</p>"></iframe>`,
      {
        change: () => {
          document.querySelector('meta')?.setAttribute('content', 'SECRET-meta-later')
          document.querySelector('div')?.setAttribute('data-page', '{"user":"SECRET-state-later"}')
        },
      },
    )

    expect(json).toContain('shown')
    expect(json).toContain('user-email')
    expect(json).not.toContain('SECRET')
  })

  it.each([
    ['data-page', '{"user":"SECRET"}'],
    ['wire:snapshot', '{"user":"SECRET"}'],
    ['x-data', "{ user: 'SECRET' }"],
    ['props', '{"user":[0,"SECRET"]}'],
    ['value', ' [ {"user":"SECRET"} ]'],
    ['items', '[[1,"SECRET"]]'],
    ['ids', '[4711, 4712]'],
    ['flags', '[true,"SECRET"]'],
  ])("drops a page's state kept in %s=%s", (name, value) => {
    expect(redactAttributes({ [name]: value })).toEqual({})
  })

  it('drops a document held in an address, and with all text masked a drawing too', () => {
    const drawing = 'data:image/svg+xml,<svg></svg>'
    const attributes = { rr_src: 'data:text/html,<h1>SECRET</h1>', src: drawing }
    expect(redactAttributes(attributes)).toEqual({ src: drawing })
    expect(redactAttributes(attributes, { maskAllText: true })).toEqual({})
  })

  describe('a document or drawing in CSS', () => {
    const blank = 'data:image/gif;base64,R0lGODlhAQABAAAAACwAAAAAAQABAAA='
    const drawing = "data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg'><text>SECRET</text></svg>"
    const encoded = `data:image/svg+xml,${encodeURIComponent('<svg><text>SECRET</text></svg>')}`

    it.each([
      ['in quotes', `width: 32px; background: url("${drawing}") no-repeat`],
      ['without quotes', `background: red url( ${encoded}), url(https://a.test/a.png)`],
      ['without the quotes it needs', `background: url(${drawing}); color: red`],
      ['in image-set()', `background: image-set('${encoded}' 1x, 'https://a.test/b.png' 2x)`],
      ['in a custom property', `--avatar: url('${encoded}')`],
    ])('gives way to a blank image with all text masked, %s', (_name, style) => {
      const masked = style.replace(drawing, blank).replace(encoded, blank)

      expect(redactAttributes({ style })).toEqual({ style })
      expect(redactAttributes({ style }, { maskAllText: true })).toEqual({ style: masked })
    })

    it('is found behind a space, which the browser skips', () => {
      expect(redactAttributes({ style: `background: url(" ${encoded}")` }, { maskAllText: true })).toEqual({
        style: `background: url("${blank}")`,
      })
    })

    it('takes the whole declaration or attribute with it when a quote inside cuts it short', () => {
      for (const style of [`background: url('${drawing}')`, `background: image-set('${drawing}' 1x)`]) {
        expect(redactAttributes({ style }, { maskAllText: true })).toEqual({})
      }
      expect(
        redactAttributes({ style: { width: '32px', '--avatar': `url('${drawing}')` } }, { maskAllText: true }),
      ).toEqual({ style: { width: '32px' } })
    })

    it('gives way to one in any case when it is a document', () => {
      expect(redactAttributes({ style: 'background: url("data:text/html,<h1>SECRET</h1>")' })).toEqual({
        style: `background: url("${blank}")`,
      })
    })

    it('is found in a change to a single property too', async () => {
      // Long enough that rrweb reports only the difference.
      const json = await recordPage(`<i style="width: 32px; font-family: ${'a'.repeat(200)}"></i>`, {
        maskAllText: true,
        change: () => {
          find('i').style.setProperty('list-style-image', `url("${encoded}")`)
          find('i').style.setProperty('background-image', `url("${encoded}")`, 'important')
        },
      })

      expect(json).toContain('"style":{')
      expect(json).toContain('"important"')
      expect(json).not.toContain('SECRET')
    })

    it.each(['@', '/a.png 1x, @ 2x', '/a.png 1x,@ 2x'])('takes a srcset="%s" with it', candidates => {
      const srcset = candidates.replace('@', encoded)

      expect(redactAttributes({ srcset })).toEqual({ srcset })
      expect(redactAttributes({ srcset }, { maskAllText: true })).toEqual({})
    })
  })

  it('drops a change of a kind that can hold text it does not look for', () => {
    const redact = createTestRedactor()
    const data = { source: IncrementalSource.CanvasMutation, commands: [{ args: ['SECRET'] }] }
    expect(
      redact({ type: EventType.IncrementalSnapshot, data, timestamp: 0 } as unknown as eventWithTime, false),
    ).toBeUndefined()
  })

  it('drops an event of a kind it does not know', () => {
    const redact = createTestRedactor()

    const event = { type: EventType.Custom, data: { tag: 'a', payload: 'SECRET' }, timestamp: 0 } as const
    expect(redact(event, false)).toBeUndefined()
  })

  it('keeps the attributes a page is styled by', () => {
    const attributes = {
      class: '[color:red] btn',
      'data-state': 'open',
      id: 'a',
      style: 'color:red',
      open: '',
      title: '[Draft] plan',
      w: '[12px]',
    }

    expect(redactAttributes(attributes)).toEqual(attributes)
  })

  it('passes over what is not text, such as a removed attribute or a style diff', () => {
    const attributes = { title: null, style: { color: 'red', width: false } }

    expect(redactAttributes(attributes)).toEqual(attributes)
  })

  it('leaves out what the page shows only to visitors without scripts', async () => {
    const json = await recordPage('<p>shown</p><noscript>SECRET-a</noscript>', {
      change: () => {
        const later = document.createElement('noscript')
        later.textContent = 'SECRET-b'
        document.body.append(later)
      },
    })

    expect(json).toContain('shown')
    expect(json).not.toContain('SECRET')
  })

  it('scrubs the page address and every address on the page', async () => {
    history.replaceState(null, '', '/?token=SECRET-page&a=1')
    const json = await recordPage(
      `<img src="/a.png?signature=SECRET-src" srcset="/a.png?sig=SECRET-set1 1x, /b.png?sig=SECRET-set2 2x">
       <form action="/go?code=SECRET-action&a=1"></form>`,
      { change: () => document.querySelector('form')?.setAttribute('action', '/go?code=SECRET-later') },
    )
    history.replaceState(null, '', '/')

    expect(json).not.toContain('SECRET')
    expect(json).toContain('/go?code=redacted&a=1')
    expect(json).toMatch(/"srcset":"[^ ]+\/a\.png\?sig=redacted 1x, [^ ]+\/b\.png\?sig=redacted 2x"/)
  })

  it('takes out the name and password that the page was opened with', async () => {
    document.head.innerHTML = `<base href="https://SECRET-name:SECRET-password@a.test/shop/">
      <style>.sheet { background: url(sheet.png) }</style>`
    const json = await recordPage(
      `<img src="image.png" srcset="/set.png 2x"><i style="background: url('style.png')"></i><video></video>`,
      {
        change: () => {
          document.styleSheets[0].insertRule('.rule { background: url(/rule.png) }')
          find('video').setAttribute('poster', 'poster.png')
        },
      },
    )

    expect(json).not.toContain('SECRET')
    for (const path of ['shop/image', 'set', 'shop/style', 'shop/sheet', 'rule', 'shop/poster']) {
      expect(json).toContain(`https://a.test/${path}.png`)
    }
  })

  it("records of a link's address what a click on it would send", async () => {
    document.head.innerHTML = '<link rel="preload" href="/font?family=Inter">'
    const json = await recordPage(
      `<a href="/pricing?ref=SECRET-query#SECRET-fragment">a</a><map><area href="tel:SECRET-tel"></map>
       <a href="https://wa.me/15550100?text=SECRET-text">b</a><a href="#SECRET-section">c</a>
       <svg><a xlink:href="mailto:SECRET-svg"></a></svg>
       <div contenteditable="true"><a href="https://SECRET-typed.example.com">d</a></div>`,
      { change: () => document.querySelector('a')?.setAttribute('href', 'mailto:SECRET-mail@example.com') },
    )

    expect(json).not.toContain('SECRET')
    expect(json).not.toContain('15550100')
    expect(json.match(/"(?:xlink:)?href":"[^"]*"/g)?.slice(1)).toEqual([
      '"href":"http://localhost:3000/font?family=Inter"',
      '"href":"http://localhost:3000/pricing"',
      '"href":"tel:redacted"',
      '"href":"https://wa.me/redacted"',
      '"href":"#"',
      '"xlink:href":"#"',
      '"href":"#"',
      '"href":"mailto:redacted"',
    ])
  })

  it('masks the addresses of pages, and leaves those of files as they are', async () => {
    history.replaceState(null, '', '/people/SECRET-page')
    document.head.innerHTML = `<link rel="canonical" href="/people/SECRET-canonical"><link rel="icon" href="/people/icon.png">
      <link rel="preload stylesheet" href="/people/a.css">`
    const json = await recordPage(
      `<a href="/people/SECRET-link">a</a><map><area href="/people/SECRET-area"></map><a href="#here">b</a>
       <form action="/people/SECRET-action"><button formaction="/people/SECRET-button"></button></form>
       <q cite="/people/SECRET-source">c</q><img src="/people/photo.png"><x-save action="save"></x-save>
       <object data="/people/SECRET-object"></object><embed src="/people/SECRET-embed">
       <object type="image/svg+xml" data="/people/chart.svg"></object>`,
      {
        maskPageUrl: url => url.replace(/people\/.*/, 'people/:id'),
        change: () => {
          find('a').setAttribute('href', '/people/SECRET-link-later')
          find('form').setAttribute('action', 'people/SECRET-action-later')
          find('link').setAttribute('href', '/people/SECRET-canonical-later')
          find('object').setAttribute('data', '/people/SECRET-object-later')
        },
      },
    )
    history.replaceState(null, '', '/')

    expect(json).not.toContain('SECRET')
    expect(json.match(/"http:\/\/localhost:3000\/people\/:id"/g)).toHaveLength(13)
    for (const file of ['icon.png', 'a.css', 'photo.png', 'chart.svg']) {
      expect(json).toContain(`/people/${file}"`)
    }
    expect(json).toContain('"action":"save"')
    expect(json).toContain('"href":"#"')
  })

  it.each(['', '#', '#top', '?page=2', 'people/jane', '//b.test/jane', 'javascript:void(0)', 'https://'])(
    'only ever has full addresses masked, also of a form with action="%s"',
    async action => {
      const seen: string[] = []
      const json = await recordPage(`<p>shown</p><form action="${action}"></form>`, {
        maskPageUrl: url => {
          seen.push(new URL(url).href)
          return 'masked'
        },
      })

      expect(json).toContain('shown')
      expect(seen).toHaveLength(action === 'https://' ? 2 : 3) // the page's own twice, and none for what is no address
      expect(json).toContain(action === 'https://' ? '"attributes":{}' : '"action":"masked"')
    },
  )

  it('asks no web component of the page for what only a <link> has', async () => {
    customElements.define(
      'x-link',
      class extends HTMLElement {
        get rel(): string {
          throw new TypeError('of the page')
        }
      },
    )

    expect(await recordPage('<x-link href="/a">shown</x-link>')).toContain('shown')
  })

  it('masks what a <link> preloads unless the page is shown with it', async () => {
    const addresses = (attributes: Record<string, string>) => {
      const el = Object.assign(document.createElement('link'), attributes)
      return redactAttributes({ href: 'https://a.test/jane' }, { el, maskPageUrl: () => 'masked' }).href
    }

    expect(addresses({ rel: 'preload', as: 'fetch' })).toBe('masked')
    expect(addresses({ rel: 'alternate' })).toBe('masked')
    expect(addresses({})).toBe('masked')
    for (const as of ['style', 'image', 'font']) {
      expect(addresses({ rel: 'preload', as })).toBe('https://a.test/jane')
    }
    expect(addresses({ rel: 'alternate stylesheet' })).toBe('https://a.test/jane')
    expect(addresses({ rel: 'apple-touch-icon' })).toBe('https://a.test/jane')
  })

  it.each([
    ['iframe', 'rr_src'],
    ['frame', 'src'],
    ['turbo-frame', 'src'],
    ['embed', 'src'],
    ['object', 'data'],
    ['object', 'data', 'text/html'],
    ['object', 'data', 'application/pdf'],
    ['base', 'href'],
    ['math', 'href'],
    ['x-button', 'href'],
    ['div', 'itemid'],
    ['svg', 'itemid'],
    ['object', 'itemid', 'image/svg+xml'],
    ['embed', 'itemid', 'video/mp4'],
    ['link', 'itemid', 'image/png'],
    ['input', 'formaction', 'image'],
  ])('masks where <%s %s> leads, with the type %s', (tag, name, type = '') => {
    const el = tag === 'svg' ? document.createElementNS('http://www.w3.org/2000/svg', tag) : document.createElement(tag)
    el.setAttribute('type', type)

    expect(redactAttributes({ [name]: 'https://a.test/jane' }, { el, maskPageUrl: () => 'masked' })).toEqual({
      [name]: 'masked',
    })
  })

  it.each([
    ['embed', 'src', 'video/mp4'],
    ['object', 'data', 'image/svg+xml'],
    ['object', 'data', 'audio/mpeg'],
  ])('does not take the file of an <%s %s="…" type="%s"> for a page', (tag, name, type) => {
    const el = document.createElement(tag)
    el.setAttribute('type', type)
    const file = { [name]: 'https://a.test/jane' }

    expect(redactAttributes(file, { el, maskPageUrl: () => 'masked' })).toEqual(file)
  })

  it.each([
    ['embed', 'src'],
    ['object', 'data'],
  ])('has the player load nothing for an <%s %s="">, which shows nothing', (tag, name) => {
    const el = document.createElement(tag)

    expect(redactAttributes({ [name]: '' }, { el, maskPageUrl: () => 'masked' })).toEqual({ [name]: '' })
  })

  // By the patch in patches/, without which rrweb puts the address of the page ahead of it.
  it('leaves alone what a drawing refers to in itself', async () => {
    history.replaceState(null, '', '/people/SECRET-page')
    const json = await recordPage('<svg><linearGradient href="#a"></linearGradient></svg>', {
      maskPageUrl: () => 'masked',
      change: () => find('svg').firstElementChild?.setAttribute('href', '#b'),
    })
    history.replaceState(null, '', '/')

    expect(json).toContain('"href":"#a"')
    expect(json).toContain('"href":"#b"')
    expect(json).not.toContain('SECRET')
  })

  it('scrubs the addresses in style sheets and style attributes', async () => {
    document.head.innerHTML = '<style>.a { background: url("/a.png?token=SECRET-sheet&a=1"); }</style>'
    const json = await recordPage(`<div style="background: url('/b.png?token=SECRET-inline')"></div>`, {
      change: () => {
        document.styleSheets[0].insertRule('.b { background: url( /c.png?token=SECRET-inserted ) }')
        document.querySelector('div')?.setAttribute('style', 'background: url(/d.png?token=SECRET-later)')
      },
    })

    expect(json).not.toContain('SECRET')
    expect(json).toContain('/a.png?token=redacted&a=1')
  })

  it.each([
    '@import "https://a.test/a.css?token=SECRET" print; .b { color: red }',
    `image-set("https://a.test/a.png?token=SECRET" 1x, linear-gradient(rgb(0 0 0), red) 2x, 'https://a.test/b,c.png?token=SECRET' 3x)`,
    'url("https://a.test/a(1).png?token=SECRET&a=1") no-repeat',
    'url(https://a.test/a.png?token=SECRET) no-repeat, url(https://a.test/b.png?token=SECRET)',
    'URL(https://a.test/a.png?token=SECRET)',
    'url(\n\thttps://a.test/a.png?token=SECRET)',
    'url(https://a.test/a\\(1\\).png?token=SECRET)',
    `url("https://a.test/a.png?q=O'Brien&token=SECRET")`,
    `.a{font-family:'Inter'}.b{background:url(https://a.test/b.png?token=SECRET)}.c{color:red}.e{content:'e'}`,
    `/* don't */ .b{background:url(https://a.test/b.png?token=SECRET)} .c{content:'c'}`,
    `url(https://a.test/a.png?q='&token=SECRET) no-repeat`,
    String.raw`.a{content:"\f101"}.b{background:url(https://a.test/b.png?token=SECRET)}`,
    String.raw`.a{content:'\f101'}.b{background:url(https://a.test/b.png?token=SECRET)}`,
    '/* a */ .b{background:url(https://a.test/b.png?token=SECRET)} /* b */',
  ])('scrubs only the addresses in the CSS %s', css => {
    expect(redactAttributes({ style: css }).style).toBe(css.replaceAll('SECRET', 'redacted'))
  })

  it.each([
    [String.raw`url("https://a.test/p\3f token=SECRET&a=1")`, 'url("https://a.test/p?token=redacted&a=1")'],
    [String.raw`url('https://a.test/p\00003fa=1&t\6fken\3dSECRET')`, "url('https://a.test/p?a=1&token=redacted')"],
    [
      String.raw`url(https\:\/\/a\.test\/a\(1\)\.png\?a\=\'\&token\=SECRET)`,
      String.raw`url(https://a.test/a\(1\).png?a=\'&token=redacted)`,
    ],
    [String.raw`url(https\:\/\/name\:SECRET\@a\.test\/a\.png)`, 'url(https://a.test/a.png)'],
    [String.raw`url("https://a.test/\1f600.png\23token=SECRET")`, 'url("https://a.test/\u{1f600}.png#token=redacted")'],
    [String.raw`url("https://a.test/\ffffff?token=SECRET")`, 'url("https://a.test/\u{10ffff}?token=redacted")'],
    [String.raw`url(https\:\/\/a\.test\/a\.png)`, String.raw`url(https\:\/\/a\.test\/a\.png)`],
  ])('finds what to take out of an address that is written with escapes, as in %s', (written, recorded) => {
    expect(redactAttributes({ style: `background: ${written}` }).style).toBe(`background: ${recorded}`)
  })

  // By the patch in patches/, without which rrweb takes these for addresses relative to the page.
  it('tells which address is a full one when it is written with escapes', async () => {
    const written = (url: string) => url.replace(/\W/g, '\\$&')
    const json = await recordPage(
      `<i style="background: url(${written('https://name:SECRET@b.test/a.png')}), url(${written('/b.png?token=SECRET')})"></i>`,
    )

    expect(json).not.toContain('SECRET')
    expect(json).toContain('url(https://b.test/a.png), url(http://localhost:3000/b.png?token=redacted)')
  })

  it('knows a drawing whose address is written with escapes', () => {
    const style = 'background: url("\\64 a\\\nta:image/svg+xml,\\3csvg>SECRET\\3c/svg>")'

    expect(redactAttributes({ style }, { maskAllText: true }).style).toMatch(/^background: url\("data:image\/gif;/)
  })

  describe('an address relative to the page', () => {
    // Long enough that rrweb reports only the difference.
    const long = `font-family: ${'a'.repeat(200)}`
    const page = () => document.styleSheets[0]

    it.each<[string, () => void]>([
      ['a style', () => find('i').style.setProperty('background-image', 'url(/a.png)')],
      ['a poster', () => find('video').setAttribute('poster', '/a.png')],
      ['an inserted rule', () => page().insertRule('i { background: url(/a.png) }')],
      ['one in @media', () => (page().cssRules[1] as CSSMediaRule).insertRule('i { background: url(/a.png) }')],
      [
        'one without url()',
        () =>
          page().insertRule('i { background: image-set(linear-gradient(to bottom right, red, blue) 1x, "/a.png" 2x) }'),
      ],
      ['an inserted @import', () => page().insertRule('@import "/a.png"')],
      ['a rule', () => (page().cssRules[0] as CSSStyleRule).style.setProperty('background-image', 'url(/a.png)')],
      ['the text of a <style>', () => setText(find('style'), 'i { background: url(/a.png) }')],
      [
        'the constructed style sheets',
        () => {
          document.adoptedStyleSheets = [sheetOf('i { background: url(/a.png) }')]
        },
      ],
      [
        'one of them',
        () => {
          const sheet = sheetOf('i { color: red }')
          document.adoptedStyleSheets = [sheet]
          sheet.replaceSync('i { background: url(/a.png) }')
        },
      ],
    ])('is recorded in full when it comes with a change to %s', async (_name, change) => {
      document.head.innerHTML = '<style>i { color: red } @media screen { b { color: red } }</style>'
      const json = await recordPage(`<i style="${long}"></i><video></video>`, { change })
      document.adoptedStyleSheets = []

      expect(json).toMatch(/[("]http:\/\/localhost:3000\/a\.png[)"\\]/)
      expect(json).not.toMatch(/[("]\/a\.png/)
    })

    it('goes by the <base> of the frame it is in', async () => {
      document.body.innerHTML = '<iframe></iframe>'
      const page = find<HTMLIFrameElement>('iframe').contentDocument as Document
      page.head.innerHTML = `<base href="https://b.test/embed/">
        <style>i { background: var(--p) url(sheet.png); background-size: cover }</style>`
      page.body.innerHTML = `<i style="${long}"></i><video></video>`
      const json = await recordPage(null, {
        change: async () => {
          find('i', page).style.setProperty('background-image', 'url(style.png)')
          find('video', page).setAttribute('poster', 'poster.png')
          page.styleSheets[0].insertRule('i { background: url(rule.png) }')
          await tick()
          setText(find('style', page), 'i { background: url(text.png) }')
        },
      })

      for (const name of ['sheet', 'style', 'poster', 'rule', 'text']) {
        expect(json).toContain(`https://b.test/embed/${name}.png`)
      }
    })

    it('is recorded in full in the poster of a first snapshot', async () => {
      expect(await recordPage('<video poster=" a.png?token=SECRET"></video>')).toContain(
        '"poster":"http://localhost:3000/a.png?token=redacted"',
      )
      expect(redactAttributes({ poster: '' }, { el: document.createElement('video') })).toEqual({ poster: '' })
    })

    it.each([
      ['url(a.png)', 'url(https://a.test/css/a.png)'],
      ['url("../a b.png")', 'url("https://a.test/css/../a b.png")'],
      [String.raw`url(/a\(1\).png)`, String.raw`url(https://a.test/a\(1\).png)`],
      [String.raw`url(\/a.png)`, String.raw`url(https://a.test\/a.png)`],
      ['url(//b.test/a.png)', 'url(https://b.test/a.png)'],
      ['url(?image=1.png)', 'url(https://a.test/css/app.css?image=1.png)'],
      ['url( "a.png" )', 'url( "https://a.test/css/a.png" )'],
      ['url(" a.png")', 'url("https://a.test/css/a.png")'],
      ['url(" https://b.test/a.png")', 'url("https://b.test/a.png")'],
      [
        'image-set(url("/a.png") 1x, url(/b.png) 2x, "/c.png" 3x)',
        'image-set(url("https://a.test/a.png") 1x, url(https://a.test/b.png) 2x, "https://a.test/c.png" 3x)',
      ],
      [
        'image-set(/* ; */ "/a.png" type("/png") 1x, "data:image/gif;base64,AA==" 2x, /* c */ "/b.png" 3x)',
        'image-set(/* ; */ "https://a.test/a.png" type("/png") 1x, "data:image/gif;base64,AA==" 2x, /* c */ "https://a.test/b.png" 3x)',
      ],
    ])('goes by the file of a <link>, as in %s', (written, recorded) => {
      expect(redactRule(`i{background:${written}}`, 'https://a.test/css/app.css')).toBe(`i{background:${recorded}}`)
    })

    it('is found behind a quote in a class name, as Tailwind writes one', () => {
      const name = String.raw`.bg-\[url\(\'\/a\.png\'\)\]`

      expect(redactRule(`${name}{background:url('/a.png?token=SECRET')}`, 'https://a.test/css/app.css')).toBe(
        `${name}{background:url('https://a.test/a.png?token=redacted')}`,
      )
    })

    it('is found at the start of a long style sheet, a comment ahead of it or not', () => {
      const rest = 'i{color:red}'.repeat(99)

      for (const space of [' ', '/* a */ /* b */']) {
        expect(redactRule(`@import${space}"a.css";${rest}`, 'https://a.test/css/app.css')).toBe(
          `@import${space}"https://a.test/css/a.css";${rest}`,
        )
      }
    })

    it('does not let the base end the url() early', () => {
      expect(redactRule('i{background:url(b.png)}', "https://a.test/it's(1)/a.css")).toBe(
        String.raw`i{background:url(https://a.test/it\'s\(1\)/b.png)}`,
      )
    })

    it('is completed on a page with a frame named sheet, which nothing may be read from', async () => {
      Object.defineProperty(document, 'sheet', {
        configurable: true,
        get: () => ({
          get href() {
            throw new DOMException('Blocked a frame from accessing a cross-origin frame.', 'SecurityError')
          },
        }),
      })
      const json = await recordPage('<p></p>', {
        change: () => {
          document.adoptedStyleSheets = [sheetOf('i { background: url(/a.png) }')]
        },
      })
      document.adoptedStyleSheets = []
      Reflect.deleteProperty(document, 'sheet')

      expect(json).toContain('http://localhost:3000/a.png')
    })

    it('stays as it is when its base has no place for it', () => {
      expect(redactRule('i{background:url(/a.png)}', 'data:text/css,i{}')).toBe('i{background:url(/a.png)}')
    })

    it.each([
      'i{fill:url(#a)}',
      'i{content:"/a.png"}',
      `i{font-family:'a',"/a"}`,
      'i{background:url(data:image/gif;base64,AAAA)}',
      'i{background:url()}',
      'i{background:image-set("https://b.test/a.png" type("image/png"))}',
      'i{background:image-set("https://b.test/a.png" 1x);font-family:a,"b"}',
      'i{background:image-set("https://b.test/a.png" 1x)}b{font-family:a,"b"}',
      '@import "https://b.test/a.css";i{content:"/a.png"}',
      String.raw`i{background:url(https\:\/\/b.test\/a.png)}`,
      String.raw`.bg-\[url\(\'\/a\.png\'\)\]{color:red}`,
    ])('is not seen in %s', css => {
      expect(redactRule(css, 'https://a.test/css/app.css')).toBe(css)
    })

    it('is left alone in the text of the page', async () => {
      const json = await recordPage('<p>url(/a.png)</p>', { change: () => setText(find('p'), 'url(/b.png)') })

      expect(json).toContain('"url(/a.png)"')
      expect(json).toContain('"url(/b.png)"')
    })
  })

  // rrweb looks for the CSS of a <link> by its href.
  describe('a <link> that shows another file than its href names', () => {
    const SHEET = 'http://localhost:3000/shop/assets/app.css'

    const recordLink = async (href: string, sheet: object | null, more: Record<string, string> = {}) => {
      history.replaceState(null, '', '/shop/cart/')
      const link = document.head.appendChild(document.createElement('link'))
      for (const [name, value] of Object.entries({ rel: 'stylesheet', href, ...more })) {
        link.setAttribute(name, value)
      }
      Object.defineProperty(link, 'sheet', { value: sheet })
      const json = await recordPage('<p></p>')
      return JSON.parse(json.match(/"tagName":"link","attributes":(\{.*?\}),"childNodes"/)?.[1] ?? '')
    }

    afterEach(() => {
      history.replaceState(null, '', '/')
    })

    it.each([
      ['after a pushState(), as it is relative', 'assets/app.css'],
      ['while that one is loading', '/new.css'],
    ])('is recorded with the CSS that it shows %s', async (_name, href) => {
      const sheet = sheetOf('i { background: url("a.png?token=SECRET"); }')
      Object.defineProperty(sheet, 'href', { value: SHEET })

      expect((await recordLink(href, sheet))._cssText).toBe(
        'i { background: url("http://localhost:3000/shop/assets/a.png?token=redacted"); }',
      )
    })

    const cssRules = vi.fn(() => {
      throw new DOMException('Cannot access rules', 'SecurityError')
    })
    const unreadable = (href: string) => Object.defineProperty({ href }, 'cssRules', { get: cssRules })

    it('is recorded with the address of a file that a script may not read, scrubbed', async () => {
      const { _cssText } = await recordLink('/new.css', unreadable('https://b.test/a.css?token=SECRET'))

      expect(_cssText).toBe('@import "https://b.test/a.css?token=redacted";')
    })

    it('is blank while it shows none, though another <link> shows the file', async () => {
      const shown = Object.defineProperty(sheetOf('i { color: red; }'), 'href', { value: SHEET })
      Object.defineProperty(document, 'styleSheets', { value: [shown], configurable: true })
      const { _cssText } = await recordLink(SHEET, null, { rel: 'preload', as: 'style' })
      Reflect.deleteProperty(document, 'styleSheets')

      expect(_cssText).toBe(' ')
    })

    it('stays a <link>, with nothing read out, when the two are the same', async () => {
      cssRules.mockClear()

      expect(await recordLink('https://b.test/a.css', unreadable('https://b.test/a.css'))).toEqual({
        rel: 'stylesheet',
        href: 'https://b.test/a.css',
      })
      expect(cssRules).not.toHaveBeenCalled()
    })

    it('is not read out when it is marked', async () => {
      cssRules.mockClear()

      const attributes = await recordLink('/new.css', unreadable(SHEET), { 'data-pug-no-capture': '' })
      expect(attributes).not.toHaveProperty('_cssText')
      expect(cssRules).not.toHaveBeenCalled()
    })
  })

  it('follows redactUrlParams', () => {
    configureUrlRedaction(['ref'])
    expect(redactAttributes({ src: '/?ref=x&token=y' })).toEqual({ src: '/?ref=redacted&token=y' })

    configureUrlRedaction(false)
    expect(redactAttributes({ src: '/?ref=x&token=y' })).toEqual({ src: '/?ref=x&token=y' })
  })

  it('shows a form as the visitor left it, not as the HTML has it', async () => {
    document.body.innerHTML = `<input type="checkbox" checked><input type="radio" checked><input type="radio">
      <input value="SECRET">`
    const [box, first, second, text] = document.querySelectorAll('input')
    box.checked = false
    first.checked = false
    second.checked = true
    text.value = ''
    const json = await recordPage(null)

    expect(json.match(/(?<="tagName":"input","attributes":)\{.*?\}/g)).toEqual([
      '{"type":"checkbox"}',
      '{"type":"radio"}',
      '{"type":"radio","checked":true}',
      '{"value":""}',
    ])
  })

  describe('what a visitor enters', () => {
    it('is no value in an <input> inside a drawing, which has none', async () => {
      expect(await recordPage('<svg><input value="SECRET"></svg>')).not.toContain('SECRET')
    })

    it('is masked in a field as it was first filled, even once the visitor has cleared it', async () => {
      const fields = '<input value="SECRET-a"><input type="password" value="SECRET-b"><textarea>SECRET-c</textarea>'
      const fillAndClear = () => {
        document.body.innerHTML = fields
        for (const field of document.querySelectorAll<HTMLInputElement>('input,textarea')) {
          field.value = ''
        }
      }

      expect(await recordPage(fields)).not.toContain('SECRET')
      fillAndClear()
      const cleared = await recordPage(null, { change: () => setText(find('textarea'), 'SECRET-later') })
      expect(cleared).not.toContain('SECRET')
      expect(cleared).toContain('"tagName":"textarea","attributes":{},"childNodes":[]')
      expect(await recordPage('', { change: fillAndClear })).not.toContain('SECRET')
    })

    it("does not take a button's label for it, nor a hint", async () => {
      const json = await recordPage(
        `<input type="submit" value="Place order"><input type="RESET" value="Start over">
         <textarea placeholder="Your message"></textarea><div contenteditable data-placeholder="Your comment"></div>`,
      )

      for (const text of ['Place order', 'Start over', 'Your message', 'Your comment']) {
        expect(json).toContain(text)
      }
    })

    it('is masked where the page keeps a copy of it', () => {
      // A field built as a web component, the wrapper of a growing <textarea>, and an ARIA slider.
      const el = document.createElement('text-field')
      expect(redactAttributes({ value: 'SECRET', 'current-value': 'SECRET', label: 'Name' }, { el })).toEqual({
        value: '******',
        'current-value': '******',
        label: 'Name',
      })
      expect(
        redactAttributes({
          'data-replicated-value': 'SECRET',
          'aria-valuenow': '42',
          modelvalue: 'SECRET',
          value: 'SECRET',
        }),
      ).toEqual({
        'data-replicated-value': '******',
        'aria-valuenow': '**',
        modelvalue: '******',
        value: '******',
      })
    })

    it('keeps a value that is wording of the page', () => {
      expect(redactAttributes({ value: '3' }, { el: document.createElement('li') })).toEqual({ value: '3' })
    })

    it('leaves out the copy of the chosen option', async () => {
      const json = await recordPage('<button><selectedcontent>SECRET</selectedcontent></button>', {
        change: () => find('selectedcontent').append('SECRET-later'),
      })

      expect(json).toContain('selectedcontent')
      expect(json).not.toContain('SECRET')
    })

    it.each([false, true])(
      'leaves out pictures put into an editor, but not others (all text masked: %s)',
      async maskAllText => {
        const media = `<img src="https://e.com/SECRET.jpg" srcset="/SECRET.png 2x"><video poster="/SECRET.png"></video>
          <i style="width: 1em; background: url(/SECRET.png)"></i><i style="background: url('/SECRET.png')"></i>
          <i style="background: image-set('/SECRET.png' 1x, '/SECRET.png' 2x)"></i>
          <i style='background: image-set(/* ; */ "/SECRET.png" 1x, "data:image/gif;base64,AA==" 2x, "/SECRET.png" 3x)'></i>`
        const json = await recordPage(`<img src="https://e.com/shown.jpg"><div contenteditable>${media}</div>`, {
          maskAllText,
          change: () => find('div').insertAdjacentHTML('beforeend', media),
        })

        expect(json).toContain('shown.jpg')
        expect(json).not.toContain('SECRET')
      },
    )

    it('leaves an editor its fonts and the parts of drawings that it refers to', async () => {
      const style = `font-family: 'Open Sans'; fill: url(#a); clip-path: url('#b')`
      const json = await recordPage(`<div contenteditable><i style="${style}"></i></div>`)

      expect(json).toContain(`"style":"${style}"`)
    })

    it('is masked on a page in design mode', async () => {
      Object.defineProperty(Document.prototype, 'designMode', { configurable: true, get: () => 'on' })
      const json = await recordPage('<p>SECRET</p>')
      Reflect.deleteProperty(Document.prototype, 'designMode')

      expect(json).toContain('******')
      expect(json).not.toContain('SECRET')
    })

    it('does not show which option was chosen', async () => {
      const json = await recordPage('<select><option>shown</option></select>', {
        change: () => document.querySelector('option')?.setAttribute('selected', ''),
      })

      expect(json).toContain('shown')
      expect(json).not.toContain('selected')
    })

    it('is masked in an editor, attributes included', async () => {
      const json = await recordPage(
        '<p>shown</p><div contenteditable="true">SECRET-text<img alt="SECRET-alt" data-name="SECRET-mention"></div>',
        {
          change: () => {
            find('img').title = 'SECRET-title'
            find('div').insertAdjacentHTML('beforeend', '<i>SECRET-added</i>')
          },
        },
      )

      expect(json).toContain('shown')
      expect(json).not.toContain('SECRET')
    })

    it.each([
      ['whose text is in its shadow root', '<x-editor contenteditable></x-editor>', '<p>SECRET-a</p>'],
      ['that shows it through a slot', '<x-editor>SECRET-a</x-editor>', '<div contenteditable><slot></slot></div>'],
    ])('is masked in an editor %s', async (_name, html, shadow) => {
      document.body.innerHTML = `<p>shown</p>${html}`
      const root = render(find('x-editor'), shadow)
      const json = await recordPage(null, {
        change: () => {
          for (const parent of [find('x-editor'), root]) {
            parent.append('SECRET-b', Object.assign(document.createElement('i'), { title: 'SECRET-c' }))
          }
        },
      })

      expect(json).toContain('shown')
      // Straight in the second editor's shadow root is outside the part of it that is edited.
      const outside = html.includes('contenteditable') ? 0 : 1
      expect(json.match(/SECRET-b/g) ?? []).toHaveLength(outside)
      expect(json.match(/SECRET-c/g) ?? []).toHaveLength(outside)
      expect(json).not.toContain('SECRET-a')
    })

    it('is masked in a frame in design mode', async () => {
      document.body.innerHTML = '<p>shown</p><iframe></iframe>'
      const page = find<HTMLIFrameElement>('iframe').contentDocument as Document
      page.body.innerHTML = '<b>SECRET-a</b>'
      Object.defineProperty(Document.prototype, 'designMode', {
        configurable: true,
        get() {
          return this === page ? 'on' : 'off'
        },
      })
      const json = await recordPage(null, {
        change: async () => {
          await tick()
          page.body.append('SECRET-b')
          setText(find('b', page), 'SECRET-c')
        },
      })
      Reflect.deleteProperty(Document.prototype, 'designMode')

      expect(json).toContain('isAttachIframe')
      expect(json).toContain('shown')
      expect(json).not.toContain('SECRET')
    })
  })

  describe('data-pug-no-capture', () => {
    it('hides what a marked web component comes to show', async () => {
      const json = await recordPage('<p>shown</p><user-card data-pug-no-capture></user-card>', {
        change: async () => {
          const root = render(find('user-card'), '<b title="SECRET-title">SECRET-text</b>')
          await tick()
          root.append('SECRET-added')
          find('b', root).id = 'SECRET-id'
          setText(find('b', root), 'SECRET-changed')
        },
      })

      expect(json).toContain('shown')
      expect(json).not.toContain('SECRET')
    })

    it('hides what a web component shows in a marked slot', async () => {
      document.body.innerHTML = `<user-card>SECRET-text<b class="name" title="SECRET-title">SECRET-child</b>
        <i slot="job">shown</i></user-card>`
      render(find('user-card'), '<div data-pug-no-capture>SECRET-inside<slot></slot></div><slot name="job"></slot>')
      const json = await recordPage(null, {
        change: () => {
          find('b').title = 'SECRET-title-later'
          setText(find('user-card'), 'SECRET-text-later')
          find('b').append('SECRET-child-later')
          find('user-card').append('SECRET-last', Object.assign(document.createElement('u'), { id: 'SECRET-id' }))
          setText(find('i'), 'shown later')
        },
      })

      expect(json).not.toContain('SECRET')
      expect(json).toContain('shown later')
      expect(json).toContain('"attributes":{"class":"name","rr_width":"0px","rr_height":"0px"},"childNodes":[]')
    })

    it('hides what changes in a region that is marked after it was recorded', async () => {
      document.body.innerHTML = '<p>shown</p><section><b>a</b><user-card></user-card><iframe></iframe></section>'
      const root = render(find('user-card'), '<i>b</i>')
      const page = find<HTMLIFrameElement>('iframe').contentDocument as Document
      page.body.innerHTML = '<u>c</u>'
      const json = await recordPage(null, {
        change: async () => {
          await tick()
          find('section').setAttribute('data-pug-no-capture', '')
          for (const el of [find('b'), find('i', root), find('u', page)]) {
            el.title = 'SECRET-title'
            setText(el, 'SECRET-changed')
            el.append('SECRET-added')
          }
          root.append('SECRET-root')
        },
      })

      expect(json).toContain('isAttachIframe')
      expect(json).toContain('shown')
      expect(json).not.toContain('SECRET')
    })

    const mark = () => find('section').setAttribute('data-pug-no-capture', '')

    it.each<[string, string, () => void]>([
      ['that is marked itself', '<style data-pug-no-capture>.a { color: red }</style>', () => {}],
      ['in a region that is marked later', '<section><style>.a { color: red }</style></section>', mark],
    ])('hides what a script puts into a style sheet %s', async (_name, html, change) => {
      const json = await recordPage(`${html}<style>.a { color: red }</style>`, {
        change: () => {
          change()
          const sheets = Array.from(document.querySelectorAll('style'), ({ sheet }) => sheet as CSSStyleSheet)
          for (const [i, word] of ['SECRET', 'shown'].entries()) {
            sheets[i].insertRule(`.b::before { content: "${word}-inserted" }`)
            const { style } = sheets[i].cssRules[1] as CSSStyleRule
            style.setProperty('content', `"${word}-set"`)
          }
        },
      })

      expect(json).toContain('shown-inserted')
      expect(json).toContain('shown-set')
      expect(json).not.toContain('SECRET')
    })

    describe('hides a constructed style sheet', () => {
      const cssOf = (json: string) =>
        json
          .split('\n')
          .flatMap(chunk => JSON.parse(chunk) as eventWithTime[])
          .flatMap(({ data }) => {
            const { styles, adds, replaceSync } = data as {
              styles?: { rules: { rule: string }[] }[]
              adds?: { rule?: string }[]
              replaceSync?: string
            }
            return [...(styles ?? []).flatMap(({ rules }) => rules), ...(adds ?? [])]
              .map(({ rule }) => rule)
              .concat(replaceSync)
          })
          .filter(css => css !== undefined)

      it('until one that is recorded adopts it too', async () => {
        document.body.innerHTML = '<x-frame><x-card></x-card></x-frame><x-card id="shown"></x-card>'
        render(find('x-frame'), '<div data-pug-no-capture><slot></slot></div>')
        const inside = render(find('x-card'), '<b>a</b>')
        const outside = render(find('#shown'), '<b>a</b>')
        const sheet = sheetOf('.a::before { content: "SECRET-first" }')
        inside.adoptedStyleSheets = [sheet]
        const json = await recordPage(null, {
          change: async () => {
            inside.adoptedStyleSheets = [sheetOf('.b { color: red }'), sheet]
            sheet.insertRule('.b::before { content: "SECRET-inserted" }')
            sheet.replaceSync('.a { color: red } .c { color: blue }')
            outside.adoptedStyleSheets = [sheetOf('.own { color: red }'), sheet]
            sheet.insertRule('.d { color: green }')
            outside.adoptedStyleSheets = [sheet]
          },
        })

        expect(cssOf(json)).toEqual([
          '.own { color: red; }',
          '.a { color: red; }',
          '.c { color: blue; }',
          '.d { color: green }',
        ])
      })

      it('that was given a number of one that is recorded', async () => {
        document.body.innerHTML = '<x-frame><x-card></x-card></x-frame><x-card id="shown"></x-card>'
        render(find('x-frame'), '<div data-pug-no-capture><slot></slot></div>')
        const inside = render(find('x-card'), '<b>a</b>')
        const outside = render(find('#shown'), '<b>a</b>')
        outside.adoptedStyleSheets = [sheetOf('.a { color: red }')]
        const json = await recordPage(null, {
          change: async () => {
            const sheet = sheetOf('.b::before { content: "SECRET-first" }')
            outside.adoptedStyleSheets = []
            inside.adoptedStyleSheets = [sheet]
            record.takeFullSnapshot() // after which rrweb counts from 1 again
            await tick()
            sheet.insertRule('.b::before { content: "SECRET-inserted" }')
          },
        })

        expect(cssOf(json)).toEqual(['.a { color: red; }'])
      })

      it.each<[string, (root: ShadowRoot) => void]>([
        [
          'another list',
          root => {
            root.adoptedStyleSheets = [root.adoptedStyleSheets[0]]
          },
        ],
        ['splice()', root => root.adoptedStyleSheets.splice(1)],
      ])('once those that are recorded have dropped it with %s', async (_name, drop) => {
        document.body.innerHTML = '<x-frame><x-card></x-card></x-frame><x-card id="shown"></x-card>'
        render(find('x-frame'), '<div data-pug-no-capture><slot></slot></div>')
        const inside = render(find('x-card'), '<b>a</b>')
        const outside = render(find('#shown'), '<b>a</b>')
        const sheet = sheetOf('.a { color: red }')
        inside.adoptedStyleSheets = [sheet]
        outside.adoptedStyleSheets = [sheetOf('.own { color: red }'), sheet]
        const json = await recordPage(null, {
          change: () => {
            sheet.insertRule('.b { color: red }')
            drop(outside)
            sheet.insertRule('.c::before { content: "SECRET-inserted" }')
            sheet.replaceSync('.d { color: red }')
            outside.adoptedStyleSheets = [sheet]
            sheet.insertRule('.e { color: red }')
          },
        })

        expect(cssOf(json)).toEqual([
          '.own { color: red; }',
          '.a { color: red; }',
          '.b { color: red }',
          '.d { color: red; }',
          '.e { color: red }',
        ])
      })

      it('once the one that is recorded has another, which had its number before the snapshot', async () => {
        document.body.innerHTML = '<x-frame><x-card></x-card></x-frame><x-card id="shown"></x-card>'
        render(find('x-frame'), '<div data-pug-no-capture><slot></slot></div>')
        const inside = render(find('x-card'), '<b>a</b>')
        const outside = render(find('#shown'), '<b>a</b>')
        const [before, after] = [sheetOf('.before { color: red }'), sheetOf('.after { color: red }')]
        outside.adoptedStyleSheets = [before]
        const json = await recordPage(null, {
          change: async () => {
            outside.adoptedStyleSheets = []
            record.takeFullSnapshot()
            await tick()
            outside.adoptedStyleSheets = [after]
            inside.adoptedStyleSheets = [after]
            outside.adoptedStyleSheets[0] = before
            after.insertRule('.after::before { content: "SECRET-inserted" }')
          },
        })

        expect(cssOf(json)).toEqual(['.before { color: red; }', '.after { color: red; }'])
      })

      it('only once all that have it are marked', async () => {
        document.body.innerHTML = '<x-card id="shown"></x-card><section><x-card></x-card></section>'
        const sheet = sheetOf('.a { color: red }')
        for (const card of document.querySelectorAll('x-card')) {
          render(card, '<b>a</b>').adoptedStyleSheets = [sheet]
        }
        const json = await recordPage(null, {
          change: () => {
            mark()
            sheet.insertRule('.b { color: red }')
          },
        })

        expect(cssOf(json)).toEqual(['.a { color: red; }', '.b { color: red }'])
      })

      it('once all that have it are marked, and gives the next one all its rules', async () => {
        document.body.innerHTML = '<section><x-card></x-card></section><x-card id="shown"></x-card>'
        const inside = render(find('x-card'), '<b>a</b>')
        const outside = render(find('#shown'), '<b>a</b>')
        const sheet = sheetOf('.a { color: red }')
        inside.adoptedStyleSheets = [sheet]
        const json = await recordPage(null, {
          change: async () => {
            sheet.insertRule('.b { color: red }')
            mark()
            sheet.insertRule('.c::before { content: "SECRET-inserted" }')
            sheet.replaceSync('.d { color: red }')
            outside.adoptedStyleSheets = [sheet]
            sheet.insertRule('.e { color: red }')
          },
        })

        expect(cssOf(json)).toEqual([
          '.a { color: red; }',
          '.b { color: red }',
          '.d { color: red; }',
          '.e { color: red }',
        ])
      })
    })

    it('does not even show that something changed there', async () => {
      document.body.innerHTML = '<section><user-card></user-card></section>'
      const root = render(find('user-card'), '<b>a</b>')
      const json = await recordPage(null, {
        change: async () => {
          find('section').setAttribute('data-pug-no-capture', '')
          await tick()
          setText(find('b', root), 'c')
          await tick()
          root.append(document.createElement('i'))
        },
      })
      const events = json.split('\n').flatMap(chunk => JSON.parse(chunk) as eventWithTime[])

      expect(events.map(({ type }) => type)).toEqual([EventType.Meta, EventType.FullSnapshot])
    })

    it.each(['matches', 'classList', 'attributes', 'parentNode'])(
      'hides a marked form that has a field named %s',
      async name => {
        // jsdom does not let a form's fields hide its own properties, as browsers do.
        const markedForm = () => {
          const form = document.createElement('form')
          form.setAttribute('data-pug-no-capture', '')
          form.title = 'SECRET-title'
          form.append('SECRET-text', document.createElement('input'))
          Object.defineProperty(form, name, { value: form.querySelector('input') })
          return form
        }
        document.body.innerHTML = '<p>shown</p>'
        document.body.append(markedForm())
        const json = await recordPage(null, { change: () => document.body.append(markedForm(), 'shown later') })

        expect(json).toContain('shown')
        expect(json).toContain('shown later')
        expect(json).not.toContain('SECRET')
      },
    )

    it('hides a marked web component that has a property named matches', async () => {
      customElements.define(
        'pug-search',
        class extends HTMLElement {
          matches = ['a'] as never
        },
      )
      const json = await recordPage('<p>shown</p><pug-search data-pug-no-capture>SECRET</pug-search>')

      expect(json).toContain('shown')
      expect(json).not.toContain('SECRET')
    })

    it('does not tell where in a marked region the visitor points or clicks', () => {
      document.body.innerHTML = '<p></p><div data-pug-no-capture></div>'
      record.mirror.add(find('p'), { id: 1 } as serializedNodeWithId)
      record.mirror.add(find('div'), { id: 2 } as serializedNodeWithId)
      const redact = createTestRedactor()
      const event = (data: object) =>
        redact({ type: EventType.IncrementalSnapshot, data, timestamp: 0 } as unknown as eventWithTime, false)
      const click = (id: number) => event({ source: IncrementalSource.MouseInteraction, type: 2, id, x: 5, y: 5 })
      const move = (...ids: number[]) =>
        event({ source: IncrementalSource.MouseMove, positions: ids.map(id => ({ id, x: 5, y: 5, timeOffset: 0 })) })

      expect(click(1)).toBeDefined()
      expect(JSON.parse(move(1, 2) as string).data.positions).toMatchObject([{ id: 1 }])
      // rrweb gives a node inside a blocked region the id -1.
      for (const hidden of [2, -1]) {
        expect(click(hidden)).toBeUndefined()
        expect(move(hidden)).toBeUndefined()
      }
    })

    it('does not tell what is picked in a marked region', async () => {
      document.body.innerHTML = '<p>shown</p><user-card data-pug-no-capture></user-card><x-group></x-group>'
      const radio = '<input type="radio" value="SECRET">'
      const card = render(find('user-card'), radio)
      const group = render(find('x-group'), '<div data-pug-no-capture><slot></slot></div>')
      find('x-group').innerHTML = radio
      const json = await recordPage(null, {
        change: () => {
          find<HTMLInputElement>('input', card).checked = true
          find<HTMLInputElement>('x-group input').checked = true
        },
      })

      expect(group.querySelector('slot')).not.toBeNull()
      expect(json).toContain('shown')
      expect(json).not.toContain('SECRET')
      expect(json).not.toContain('isChecked')
    })
  })

  describe('data-pug-no-capture="mask"', () => {
    it('masks the text of a place, and records the rest of it', async () => {
      document.head.innerHTML = '<title data-pug-no-capture="mask">SECRET-tab</title>'
      const json = await recordPage(
        `<p title="shown tip">shown</p>
         <section data-pug-no-capture="mask">
           <h1 class="big" title="SECRET-tip" data-customer="SECRET jane@example.com">SECRET-text</h1>
           <img src="/photo.png" alt="SECRET-alt"><a href="/people/SECRET-link">SECRET-name</a>
           <input placeholder="SECRET-hint"><input type="submit" value="SECRET-button">
           <select><option label="SECRET-option">SECRET-choice</option></select>
           <input type="checkbox" value="SECRET-box"><input type="radio" value="SECRET-radio">
           <i style="background: url('data:image/svg+xml,%3Csvg%3E%3Ctext%3ESECRET')"></i>
           <style>.in-there { color: red }</style><svg><path d="M0 0h9"></path><text>SECRET-svg</text></svg>
         </section>`,
        {
          change: () => {
            find('p').textContent = 'shown later'
            find('h1').textContent = 'SECRET-text-later'
            find('h1').title = 'SECRET-tip-later'
            find('section').insertAdjacentHTML('beforeend', '<b title="SECRET-added">SECRET-added</b>')
            for (const box of document.querySelectorAll<HTMLInputElement>('[type=checkbox],[type=radio]')) {
              box.click()
            }
          },
        },
      )

      expect(json).not.toContain('SECRET')
      expect(json.match(/"isChecked":true/g)).toHaveLength(2)
      for (const kept of [
        'shown tip',
        'shown later',
        '"big"',
        '/photo.png',
        '.in-there {',
        'M0 0h9',
        '"***********"',
      ]) {
        expect(json).toContain(kept)
      }
    })

    it.each([
      ['button', '<button data-pug-no-capture="mask" class="big" title="SECRET" aria-label="SECRET">SECRET</button>'],
      ['editor', '<div data-pug-no-capture="mask" class="big" contenteditable data-placeholder="SECRET">SECRET</div>'],
    ])('covers the marked %s itself', async (_name, html) => {
      const json = await recordPage(html, {
        change: () => find('.big').setAttribute('aria-description', 'SECRET-later'),
      })

      expect(json).toContain('"class":"big"')
      expect(json).toContain('"aria-description":"************"')
      expect(json).not.toContain('SECRET')
    })

    it('says of no form or embedded page in it where it leads', async () => {
      const addresses = (html: string, name: string) => {
        document.body.innerHTML = `<div data-pug-no-capture="mask">${html}</div>`
        const el = find('div').firstElementChild as Element
        return redactAttributes({ [name]: 'https://a.test/jane', class: 'kept' }, { el })
      }
      const picture = '<object type="image/svg+xml"></object>'

      expect(addresses('<form></form>', 'action')).toEqual({ class: 'kept' })
      expect(addresses('<button></button>', 'formaction')).toEqual({ class: 'kept' })
      expect(addresses('<iframe></iframe>', 'rr_src')).toEqual({ class: 'kept' })
      expect(addresses('<object></object>', 'data')).toEqual({ class: 'kept' })
      expect(addresses('<embed>', 'src')).toEqual({ class: 'kept' })
      expect(addresses(picture, 'data')).toEqual({ data: 'https://a.test/jane', class: 'kept' })
      expect(addresses(picture, 'itemid')).toEqual({ class: 'kept' })
    })

    it('leaves the pictures out of an editor, as without it', async () => {
      const picture = (name: string) => `<img src="/${name}.png">`
      const json = await recordPage(
        `<div data-pug-no-capture="mask">${picture('shown')}<p contenteditable>${picture('SECRET-in')}</p></div>
         <div data-pug-no-capture="mask" contenteditable>${picture('SECRET-pasted')}</div>`,
      )

      expect(json).toContain('/shown.png')
      expect(json).not.toContain('SECRET')
    })

    it('covers what a web component shows, and where the links in it lead', async () => {
      document.body.innerHTML = `<user-card data-pug-no-capture="mask"></user-card>
        <x-frame>SECRET-slotted<a href="/people/SECRET-slotted">SECRET</a></x-frame>`
      const link = '<a href="/people/SECRET-link">SECRET-name</a>'
      const root = render(find('user-card'), link)
      render(find('x-frame'), '<div data-pug-no-capture="mask"><slot></slot></div>')
      const json = await recordPage(null, {
        change: () => {
          root.append('SECRET-added')
          find('a', root).setAttribute('href', '/people/SECRET-later')
          find('x-frame').insertAdjacentHTML('beforeend', link)
        },
      })

      expect(json.match(/"href":"[^"]*"/g)?.slice(1)).toEqual(Array(4).fill('"href":"#"'))
      expect(json).not.toContain('SECRET')
    })

    it('gives way to the plain marker, inside it and around it', async () => {
      const json = await recordPage(
        `<section data-pug-no-capture="mask"><b data-pug-no-capture class="in">SECRET</b></section>
         <section data-pug-no-capture class="out"><b data-pug-no-capture="mask">SECRET</b></section>`,
        {
          change: () => {
            for (const b of document.querySelectorAll('b')) {
              b.append('SECRET')
            }
          },
        },
      )

      for (const name of ['in', 'out']) {
        expect(json).toContain(`{"class":"${name}","rr_width":"0px","rr_height":"0px"},"childNodes":[]`)
      }
      expect(json).not.toContain('"******"')
    })

    it.each(['', 'true', 'masked', 'MASK', 'mask '])('is not what the value "%s" says', async value => {
      const json = await recordPage(`<p>shown</p><b data-pug-no-capture="${value}">SECRET</b>`)

      expect(json).toContain('shown')
      expect(json).toContain('"rr_width":"0px"')
      expect(json).not.toContain('"******"')
    })

    it('still shows where the visitor points and clicks', () => {
      document.body.innerHTML = '<div data-pug-no-capture="mask"></div>'
      record.mirror.add(find('div'), { id: 1 } as serializedNodeWithId)
      const redact = createTestRedactor()
      const event = (data: object) =>
        redact({ type: EventType.IncrementalSnapshot, data, timestamp: 0 } as unknown as eventWithTime, false)

      expect(event({ source: IncrementalSource.MouseInteraction, type: 2, id: 1, x: 5, y: 5 })).toBeDefined()
      expect(event({ source: IncrementalSource.MouseMove, positions: [{ id: 1, x: 5, y: 5 }] })).toBeDefined()
    })
  })

  describe('with all text masked', () => {
    it('leaves no text at all', async () => {
      document.head.innerHTML = '<title>SECRET-title</title><style>.shown { color: red }</style>'
      const json = await recordPage(
        `<h1 title="SECRET-tip" aria-label="SECRET-label" data-customer="SECRET jane@example.com">SECRET-text</h1>
         <img alt="SECRET-alt"><input placeholder="SECRET-hint"><input type="submit" value="SECRET-button">
         <select><option label="SECRET-option">SECRET-choice</option></select>
         <input type="checkbox" value="SECRET-box"><input type="radio" value="SECRET-radio">
         <time datetime="SECRET-date"></time><a download="SECRET-file"></a><table><th abbr="SECRET-abbr"></table>
         <svg><style>.shown-too { fill: red }</style><text aria-label="SECRET-svg">SECRET-svg</text></svg>`,
        {
          maskAllText: true,
          change: () => {
            const heading = find('h1')
            heading.textContent = 'SECRET-text-later'
            heading.title = 'SECRET-tip-later'
            for (const box of document.querySelectorAll<HTMLInputElement>('[type=checkbox],[type=radio]')) {
              box.click()
            }
            find('svg style').textContent = '.shown-later { fill: blue }'
          },
        },
      )

      expect(json).not.toContain('SECRET')
      expect(json.match(/"isChecked":true/g)).toHaveLength(2)
      for (const css of ['.shown {', '.shown-too {', '.shown-later {']) {
        expect(json).toContain(css)
      }
    })

    it('masks what a web component comes to show', async () => {
      document.body.innerHTML = '<user-card></user-card>'
      const root = render(find('user-card'), 'SECRET-text')
      const json = await recordPage(null, {
        maskAllText: true,
        change: () => {
          root.append('SECRET-added')
          setText(find('user-card').shadowRoot as unknown as Element, 'SECRET-changed')
        },
      })

      expect(json).toContain('"***********"')
      expect(json).not.toContain('SECRET')
    })

    it.each([
      ['data-ssn', '123-45-6789'],
      ['data-name', 'Jane'],
      ['data-state', 'open since Monday'],
      ['aria-label', 'open'],
      ['aria-valuetext', 'low'],
      ['wire:key', 'jane'],
      ['@click', 'greet(jane)'],
    ])('masks %s="%s"', (name, value) => {
      expect(redactAttributes({ [name]: value }, { maskAllText: true })).toEqual({ [name]: value.replace(/\S/g, '*') })
    })

    it('keeps common states and what an element is styled by', () => {
      const attributes = {
        'data-state': 'open',
        'data-headlessui-state': 'open active',
        'data-side': 'bottom',
        'data-v-7ba5bd90': '',
        'aria-expanded': 'true',
        class: 'a b',
        id: 'plan',
        style: 'color: red',
        colspan: '2',
      }

      expect(redactAttributes(attributes, { maskAllText: true })).toEqual(attributes)
    })

    it('keeps the shape of a drawing', () => {
      const attributes = { d: 'M0 0h9', 'stroke-width': '2', 'fill-rule': 'evenodd', 'xlink:href': '#a' }
      const el = document.createElementNS('http://www.w3.org/2000/svg', 'path')

      expect(redactAttributes({ ...attributes, 'data-name': 'Jane' }, { maskAllText: true, el })).toEqual({
        ...attributes,
        'data-name': '****',
      })
    })

    it('masks what a web component is given, but not its place and state', () => {
      const attributes = { class: 'a', id: 'b', slot: 'c', part: 'd', role: 'tab', variant: 'primary', size: 'sm' }
      const el = document.createElement('user-card')

      expect(redactAttributes({ ...attributes, name: 'Jane', plan: 'Pro 9' }, { maskAllText: true, el })).toEqual({
        ...attributes,
        name: '****',
        plan: '*** *',
      })
    })
  })
})

describe('dropInlineFiles', () => {
  const base64 = 'A'.repeat(100)
  const drop = dropInlineFiles as (json: string, length: number) => string

  it('replaces files of at least the given length', () => {
    const json = JSON.stringify({
      src: `data:image/png;base64,${base64}`,
      css: `url("data:image/svg+xml;charset=utf-8;base64,${base64}")`,
      pdf: `data:application/pdf;base64,${base64}==`,
    })

    expect(drop(json, 101)).toContain(base64)
    expect(drop(json, 100)).not.toContain(base64)
    expect(Object.keys(JSON.parse(drop(json, 100)))).toEqual(['src', 'css', 'pdf'])
  })

  it('keeps fonts, without which icons turn into boxes', () => {
    const json = JSON.stringify([
      `url(data:font/woff2;base64,${base64})`,
      `data:application/x-font-ttf;base64,${base64}`,
    ])

    expect(drop(json, 10)).toBe(json)
  })

  it('copes with the style sheet of an icon font', () => {
    const css = String.raw`.a::before{content:"\f101"}`.repeat(30_000)

    expect(redactRule(css, 'https://a.test/a.css')).toBe(css)
  }, 1000)

  it('copes with a style that holds a file of 16 MB', () => {
    const file = `data:image/jpeg;base64,${'A'.repeat(16 * 1024 * 1024)}`
    for (const css of [`url(${file})`, `url("${file}")`]) {
      expect((redactAttributes({ style: css }).style as string).length).toBe(css.length)
    }
  })

  it('copes with a file of 16 MB', () => {
    expect(drop(`data:image/jpeg;base64,${'A'.repeat(16 * 1024 * 1024)}`, 100)).toMatch(/^data:image\/gif/)
  })
})
