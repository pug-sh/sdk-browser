import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { followLink, readLink, restoreCss } from './css.js'

const HERO = '.hero { background: var(--photo); background-size: cover; }'

const read = ({ cssRules }: CSSStyleSheet): string => Array.from(cssRules, ({ cssText }) => cssText).join('')

const addStyle = (...texts: string[]): HTMLStyleElement => {
  const style = document.head.appendChild(document.createElement('style'))
  style.append(...texts)
  return style
}

/** Whose `@import`s have these sheets. A browser gives null for one that is still loading. */
const addImporting = (css: string, ...sheets: (object | null)[]): HTMLStyleElement => {
  const style = addStyle(css)
  Array.from(style.sheet?.cssRules ?? [])
    .filter(rule => 'styleSheet' in rule)
    .forEach((rule, i) => {
      Object.defineProperty(rule, 'styleSheet', { value: sheets[i] })
    })
  return style
}

const addLink = (sheet: object | null): HTMLLinkElement => {
  const link = document.head.appendChild(document.createElement('link'))
  Object.defineProperty(link, 'sheet', { value: sheet, configurable: true })
  return link
}

const file = (css: string, href = 'https://a.test/css/app.css') => {
  const sheet = new CSSStyleSheet()
  sheet.replaceSync(css)
  Object.defineProperty(sheet, 'href', { value: href })
  return { link: addLink(sheet), css: read(sheet) }
}

const unreadable = (href: string) => ({
  href,
  get cssRules(): CSSRuleList {
    throw new DOMException('Cannot access rules', 'SecurityError')
  },
})

const settle = () => new Promise(resolve => setTimeout(resolve, 0))

const onFail = vi.fn()
const restore = (
  css: string,
  owner: HTMLStyleElement | HTMLLinkElement,
  onLoad: (restored: string) => void = () => {},
): string => restoreCss(css, owner, onLoad, onFail)

const restoreStyle = (style: HTMLStyleElement): string => restore(read(style.sheet as CSSStyleSheet), style)

const fetchFile = vi.fn()

beforeEach(() => {
  vi.stubGlobal('fetch', fetchFile)
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  fetchFile.mockReset()
  onFail.mockReset()
  document.head.replaceChildren()
})

describe('restoreCss', () => {
  it('has something to restore', () => {
    expect(read(addStyle(HERO).sheet as CSSStyleSheet)).not.toContain('--photo')
  })

  it.each([
    ['background', HERO],
    ['padding', '.a { padding: var(--p); padding-top: 0; }'],
    ['border', '.a { border: var(--b); border-bottom: 0; }'],
    ['font', '.a { color: red; font: var(--f); font-weight: 400; }'],
    ['important', '.a { background: var(--p) !important; background-image: none !important; }'],
    ['in a group of rules', '@media screen { .a { color: red; } .b { border: var(--b); border-top: 0; } }'],
    ['nested', '.a { color: red; & .b { border: var(--b); border-top: 0; } }'],
    // As PostCSS writes it for browsers without variables.
    ['after a fallback', '.a { padding: 1px; padding: var(--p); padding-top: 3px; }'],
    ['with env()', '.a { padding: env(safe-area-inset-top) 0; padding-top: 3px; }'],
    ['with attr()', '.a { padding: attr(data-p type(<length>)) 0; padding-top: 3px; }'],
    ['with if()', '.a { padding: if(else: 1px) 0; padding-top: 3px; }'],
    ['with a function of its own', '.a { padding: --p() 0; padding-top: 3px; }'],
    [
      'next to a font',
      '@layer a { @font-face { font-family: F; src: url("https://a.test/f.woff2"); } .b { border: var(--b); border-top: 0; } }',
    ],
    ['between others', '.a { margin-top: 1px; margin: var(--m); margin-left: 2px; }'],
    ['a system font', '.a { font: menu; font-size: 15px; }'],
  ])('restores each value as it was written: %s', (_name, css) => {
    expect(restoreStyle(addStyle(css)).replace(/\s+/g, ' ')).toBe(css)
  })

  it('leaves the rest as the browser reads it out', () => {
    const style = addStyle(
      `.a{color:RED}${HERO.replace(/(?=background)/g, '/* {;} */')}@font-face{font-family:F;src:url("https://a.test/f.woff2")}`,
    )
    style.sheet?.insertRule('.b { color: blue; }')

    expect(restoreStyle(style)).toBe(
      `.b { color: blue; }.a { color: red; }${HERO}@font-face { font-family: F; src: url("https://a.test/f.woff2"); }`,
    )
  })

  it('makes the addresses in the text of a <style> full ones, as rrweb had', () => {
    expect(restoreStyle(addStyle(`.a { background: url("a.png"); }${HERO}`))).toBe(
      `.a { background: url("http://localhost:3000/a.png"); }${HERO}`,
    )
  })

  it('does not go by the source of a rule that a script has changed', () => {
    const style = addStyle(HERO)
    const [rule] = Array.from(style.sheet?.cssRules ?? []) as CSSStyleRule[]
    rule.style.setProperty('color', 'red')

    expect(restoreStyle(style)).toBe(rule.cssText)
  })

  it('does not take a nested rule for a value', () => {
    const style = addStyle('.a { padding: var(--p); padding-top: 0; b:hover { color: red; } }')

    expect(restoreStyle(style)).toContain('b:hover { color: red; }')
  })

  it('leaves a sheet that loses nothing to rrweb', () => {
    const css = '* { --tw-ring: ; --tw-blur: ; color: red; }/* as rrweb has it */'

    expect(restore(css, addStyle(css))).toBe(css)
  })

  it.each([
    'url("https://a.test/css?f=Inter:400;500")',
    '"https://a.test/css?f=Inter:400;500"',
    "'https://a.test/css?f=Inter:400;500'",
  ])('restores the rules after @import %s, which the browser would warn of in a constructed sheet', address => {
    const replaceSync = vi.spyOn(CSSStyleSheet.prototype, 'replaceSync')
    const style = addImporting(`@import ${address};@import ${address};${HERO}`, null, null)

    expect(restoreStyle(style)).toBe(`${'@import url("https://a.test/css?f=Inter:400;500");'.repeat(2)}${HERO}`)
    expect(replaceSync).toHaveBeenCalled()
    expect(replaceSync.mock.calls.join()).not.toContain('@import')
  })

  it('gives the browser no @import to warn of when a <style> ends in one without a semicolon', () => {
    const replaceSync = vi.spyOn(CSSStyleSheet.prototype, 'replaceSync')
    restoreStyle(addImporting(`${HERO}.a { color: red; } @import "https://a.test/a.css"`))

    expect(replaceSync).toHaveBeenCalled()
    expect(replaceSync.mock.calls.join()).not.toContain('@import')
  })

  it('leaves a sheet to rrweb in a browser that cannot construct one', () => {
    const style = addStyle(HERO)
    const css = read(style.sheet as CSSStyleSheet)
    vi.spyOn(globalThis, 'CSSStyleSheet').mockImplementation(function () {
      throw new TypeError('Illegal constructor')
    })

    expect(restore(css, style)).toBe(css)
    expect(onFail).toHaveBeenCalledExactlyOnceWith(expect.any(TypeError))
  })

  describe('of a style sheet that imports others', () => {
    const B = '.b { color: red; }'
    const own = '.a { color: blue; }'
    const b = () => file(B, 'https://a.test/b.css').link.sheet
    const font = unreadable('https://b.test/font.css')

    it.each([
      ['print', `@media print{${B}}`],
      ['layer(base)', `@layer base{${B}}`],
      ['layer', `@layer {${B}}`],
      ['supports(display: grid)', `@supports (display: grid){${B}}`],
      [
        'layer(base) supports(display: grid) screen and (width > 1px)',
        `@media screen and (width > 1px){@supports (display: grid){@layer base{${B}}}}`,
      ],
    ])('keeps their rules under the condition %s, which rrweb drops', (condition, expected) => {
      expect(restore(B + own, addImporting(`@import "https://a.test/b.css" ${condition};${own}`, b()))).toBe(
        expected + own,
      )
    })

    it('puts one that a script may not read ahead of all rules, as anywhere else it would not count', () => {
      const style = addImporting(
        `@import "https://a.test/b.css";@import "https://b.test/font.css" print;${own}`,
        b(),
        font,
      )

      expect(restore(B + own, style)).toBe(`@import url("https://b.test/font.css") print;${B}${own}`)
    })

    // Repeating it changes nothing.
    it('keeps an order of layers ahead of that one, or its own would come first', () => {
      const order = '@layer app, vendor;'
      const vendor = '@import url("https://b.test/font.css") layer(vendor);'
      const style = addImporting(`${order}@import "https://a.test/b.css";${vendor}${own}`, b(), font)

      expect(restore(order + B + vendor + own, style)).toBe(order + vendor + order + B + own)
    })

    it.each([
      ['', `@import url("https://b.test/font.css");${B}${own}`],
      // Read out, the font would be loaded for the screen too.
      [' print', `@import url("https://a.test/b.css") print;${own}`],
    ])(
      'leaves what such a file is imported by to the player when that has a condition: "%s"',
      (condition, expected) => {
        const importing = addImporting(`@import "https://b.test/font.css";${B}`, font).sheet as CSSStyleSheet
        Object.defineProperty(importing, 'href', { value: 'https://a.test/b.css' })

        expect(restore(B + own, addImporting(`@import "https://a.test/b.css"${condition};${own}`, importing))).toBe(
          expected,
        )
      },
    )

    // A web font's is the usual one, and a large style sheet takes long to read out.
    it.each([
      ['a file that a script may not read', '', font, '@import url("https://b.test/font.css");'],
      ['the same after an order of layers', '@layer app, vendor;', font, '@import url("https://b.test/font.css");'],
      ['a file that it may read', '', b(), B],
    ])('is not read out again when rrweb has it right: %s', (_name, order, sheet, imported) => {
      const css = `${order}${imported}.a { color: green; }`

      expect(restore(css, addImporting(`${order}@import url("${sheet?.href}");${own}`, sheet))).toBe(css)
    })

    it('does not ask for the files when nothing is lost', async () => {
      restore(B + own, addImporting(`@import "https://a.test/b.css";${own}`, b()))
      await settle()

      expect(fetchFile).not.toHaveBeenCalled()
    })
  })

  describe('in a <style> of several text nodes', () => {
    const split = '/* rr_split */'

    it('keeps them apart, as rrweb does', () => {
      const style = addStyle('.a{background:url(a.png)}/* why */', HERO)

      expect(restore(`.a { background: url(); }${split}.hero { background-image: ; }`, style)).toBe(
        `.a{background:url(http://localhost:3000/a.png)} ${split}${HERO}`,
      )
    })

    it('leaves them to rrweb once a script has changed the sheet', () => {
      const style = addStyle('.a{color:red}', HERO)
      style.sheet?.insertRule('.b { color: blue; }')
      const css = `.b { color: blue; }.a { color: red; }${split}.hero { background-image: ; }`

      expect(restore(css, style)).toBe(css)
    })

    it('reads out what they import, after an order of layers and ahead of the rest', () => {
      const order = '@layer app, vendor;'
      const [b, c] = ['.b { color: red; }', '.c { color: red; }']
      const text = `${order}@import "https://a.test/b.css" layer(vendor);@import "https://a.test/c.css" print;`
      const style = addStyle(text, HERO)
      const imports = Array.from(style.sheet?.cssRules ?? []).slice(1, 3)
      Object.defineProperty(imports[0], 'styleSheet', { value: file(b, 'https://a.test/b.css').link.sheet })
      Object.defineProperty(imports[1], 'styleSheet', { value: file(c, 'https://a.test/c.css').link.sheet })

      expect(restore(`${order}${b}${c}${split}.hero { background-image: ; }`, style)).toBe(
        `${order}@layer vendor{${b}}@media print{${c}}${split}${HERO}`,
      )
    })
  })

  describe('from the file of a <link>', () => {
    it('restores them once it is there, with addresses relative to it', async () => {
      const source = '.a{background:var(--p) url(../a.png);background-size:cover}'
      fetchFile.mockResolvedValue(new Response(source))
      const { link, css } = file(source)
      const onLoad = vi.fn()

      expect(restore(css, link, onLoad)).toBe(css)
      expect(onLoad).not.toHaveBeenCalled()
      await settle()

      const restored = '.a { background: var(--p) url(https://a.test/css/../a.png); background-size: cover; }'
      expect(onLoad).toHaveBeenCalledExactlyOnceWith(restored)
      expect(restore(css, link, onLoad)).toBe(restored)
      expect(fetchFile).toHaveBeenCalledExactlyOnceWith('https://a.test/css/app.css', { cache: 'force-cache' })
    })

    it('restores what the files lose that a sheet imports, all at once', async () => {
      const sources: Record<string, string> = {
        'https://a.test/css/lossless.css': '.a{color:red}',
        'https://a.test/css/gone.css': '.gone{padding:var(--p);padding-top:0}',
        'https://a.test/css/b.css': '.b{background:var(--p) url(b.png);background-size:cover}',
        'https://a.test/css/c.css': '.c{border:var(--b);border-top:0}',
      }
      fetchFile.mockImplementation(
        async (href: string) => new Response(sources[href], { status: href.includes('gone') ? 404 : 200 }),
      )
      const imported = Object.entries(sources).map(([href, source]) => file(source, href))
      const statements = Object.keys(sources).map(href => `@import "${href}";`)
      const style = addImporting(`${statements.join('')}.d { color: red; }`, ...imported.map(({ link }) => link.sheet))
      const onLoad = vi.fn()
      restore(imported.map(({ css }) => css).join(''), style, onLoad)
      await settle()

      expect(fetchFile.mock.calls.map(([href]) => href)).toEqual(Object.keys(sources).slice(1))
      expect(onLoad).toHaveBeenCalledExactlyOnceWith(
        `.a { color: red; }${imported[1].css}` +
          '.b { background: var(--p) url(https://a.test/css/b.png); background-size: cover; }' +
          '.c { border: var(--b); border-top: 0; }.d { color: red; }',
      )
    })

    it('restores them for each of two that ask while it loads, as after an opt-out and an opt-in', async () => {
      fetchFile.mockImplementation(async () => new Response(HERO))
      const { link, css } = file(HERO)
      const [first, second] = [vi.fn(), vi.fn()]
      restore(css, link, first)
      restore(css, link, second)
      await settle()

      expect(first).toHaveBeenCalledExactlyOnceWith(HERO)
      expect(second).toHaveBeenCalledExactlyOnceWith(HERO)
    })

    it('asks for it without the name and password that the page was opened with', async () => {
      fetchFile.mockResolvedValue(new Response('', { status: 403 }))
      const { link, css } = file(HERO, 'https://name:password@a.test/app.css')
      restore(css, link)
      await settle()

      expect(fetchFile).toHaveBeenCalledExactlyOnceWith('https://a.test/app.css', { cache: 'force-cache' })
      expect(onFail).toHaveBeenCalledExactlyOnceWith(new Error('cannot read https://a.test/app.css'))
    })

    // The browser would log an error for one that the page has revoked.
    it('does not ask for a blob:', async () => {
      const { link, css } = file(HERO, 'blob:https://a.test/1')

      expect(restore(css, link)).toBe(css)
      await settle()
      expect(fetchFile).not.toHaveBeenCalled()
      expect(onFail).toHaveBeenCalledOnce()
    })

    it('does not ask for an imported file that a script may not read', async () => {
      const style = addImporting(`@import "https://b.test/font.css";${HERO}`, unreadable('https://b.test/font.css'))

      expect(restoreStyle(style)).toBe(`@import url("https://b.test/font.css");${HERO}`)
      expect(fetchFile).not.toHaveBeenCalled()
      expect(onFail).not.toHaveBeenCalled()
    })

    it('does not go by a file that the page has replaced meanwhile', async () => {
      fetchFile.mockResolvedValue(new Response(HERO))
      const { link, css } = file(HERO)
      const onLoad = vi.fn()
      restore(css, link, onLoad)
      Object.defineProperty(link, 'sheet', { value: new CSSStyleSheet() })
      await settle()

      expect(fetchFile).toHaveBeenCalledOnce()
      expect(onLoad).not.toHaveBeenCalled()
    })

    it.each([
      ['it cannot be loaded', () => Promise.reject(new TypeError('Failed to fetch')), 1],
      ['it is refused', () => Promise.resolve(new Response(HERO, { status: 403 })), 1],
      ['it is not the same any more', () => Promise.resolve(new Response('<h1>Not found</h1>')), 0],
    ])('leaves them out when %s', async (_name, answer, failures) => {
      fetchFile.mockImplementation(answer)
      const { link, css } = file(HERO)
      const onLoad = vi.fn()
      restore(css, link, onLoad)
      await settle()

      expect(onLoad).not.toHaveBeenCalled()
      expect(onFail).toHaveBeenCalledTimes(failures)
      expect(restore(css, link, onLoad)).toBe(css)
      expect(fetchFile).toHaveBeenCalledOnce()
    })

    it('tells of what fails once the file is there', async () => {
      fetchFile.mockResolvedValue(new Response(HERO))
      const { link, css } = file(HERO)
      restore(css, link, () => {
        throw new Error('boom')
      })
      await settle()

      expect(onFail).toHaveBeenCalledExactlyOnceWith(new Error('boom'))
    })

    it('restores them in what readLink() reads out too', async () => {
      fetchFile.mockResolvedValue(new Response(HERO))
      const { link } = file(HERO)
      const onLoad = vi.fn()
      restore(readLink(link), link, onLoad)
      await settle()

      expect(onLoad).toHaveBeenCalledExactlyOnceWith(HERO)
    })

    it('is not asked for when nothing is lost', () => {
      const { link, css } = file('* { --tw-ring: ; } .a { background: var(--p); }')

      expect(restore(css, link)).toBe(css)
      expect(fetchFile).not.toHaveBeenCalled()
    })
  })
})

describe('readLink', () => {
  it('reads out what the <link> shows and imports, with full addresses', () => {
    const { sheet } = addStyle('@import "parts/b.css";.a { background: url("../a.png"); }')
    const imported = file('.b { background: url("b.png"); }', 'https://a.test/css/parts/b.css').link.sheet
    Object.defineProperty(sheet, 'href', { value: 'https://a.test/css/app.css' })
    Object.defineProperty(sheet?.cssRules[0], 'styleSheet', { value: imported })

    expect(readLink(addLink(sheet))).toBe(
      '.b { background: url("https://a.test/css/parts/b.png"); }.a { background: url("https://a.test/css/../a.png"); }',
    )
  })

  it('names a file that a script may not read, for the player to load', () => {
    expect(readLink(addLink(unreadable('https://b.test/app.css')))).toBe('@import "https://b.test/app.css";')
  })

  // The player takes an empty string for no CSS, and goes by the href that it knows.
  it.each([
    ['there is no sheet', () => addLink(null)],
    ['its file is empty', () => file('').link],
  ])('is blank, not empty, when %s', (_name, add) => {
    expect(readLink(add())).toBe(' ')
  })
})

describe('followLink', () => {
  const DARK = '.dark { color: blue; }'
  const onChange = vi.fn()
  let link: HTMLLinkElement

  const show = (css: string): void => {
    Object.defineProperty(link, 'sheet', { value: file(css).link.sheet, configurable: true })
  }

  beforeEach(() => {
    vi.useFakeTimers()
    link = file('.light { color: red; }').link
    restore(readLink(link), link)
  })

  afterEach(() => {
    vi.useRealTimers()
    onChange.mockReset()
  })

  it.each([0, 3000, 25_000])('reports another file once, also one that takes %i ms to load', ms => {
    followLink(link, onChange, onFail)
    vi.advanceTimersByTime(ms)
    expect(onChange).not.toHaveBeenCalled()
    show(DARK)
    vi.advanceTimersByTime(120_000)

    expect(onChange).toHaveBeenCalledExactlyOnceWith(DARK)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('waits until the page is done switching', () => {
    for (let i = 0; i < 20; i++) {
      show(`.a${i} { color: blue; }`)
      followLink(link, onChange, onFail)
      vi.advanceTimersByTime(60)
    }
    expect(onChange).not.toHaveBeenCalled()
    vi.advanceTimersByTime(60)

    expect(onChange).toHaveBeenCalledExactlyOnceWith('.a19 { color: blue; }')
  })

  it('tells of a <link> that it cannot read', () => {
    followLink(link, onChange, onFail)
    Object.defineProperty(link, 'sheet', {
      get: () => {
        throw new Error('boom')
      },
    })
    vi.advanceTimersByTime(100)

    expect(onFail).toHaveBeenCalledExactlyOnceWith(new Error('boom'))
    expect(onChange).not.toHaveBeenCalled()
  })

  it('leaves out a <link> whose CSS was not recorded, which the player loads by itself', () => {
    followLink(file(DARK).link, onChange, onFail)

    expect(vi.getTimerCount()).toBe(0)
  })
})
