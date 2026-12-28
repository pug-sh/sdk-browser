import { gunzipSync } from 'node:zlib'
import { fromBinary } from '@bufbuild/protobuf'
import type { eventWithTime, serializedNodeWithId } from '@rrweb/types'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { RecordingTrigger } from '../gen/common/v1/recording_pb.js'
import { UploadRecordingChunkRequestSchema } from '../gen/sdk/recordings/v1/recordings_pb.js'
import { configureUrlRedaction, getSafeLinkTarget, scrubUrl } from '../utils.js'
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
const render = (host: Element, html: string): ShadowRoot => {
  const root = host.attachShadow({ mode: 'open' })
  root.innerHTML = html
  return root
}

// Through the recorder and rrweb, so that these pin what is uploaded, whichever part an upgrade moves.
const recordPage = async (
  html: string | null,
  options: { change?: () => void | Promise<void>; maskAllText?: boolean } = {},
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
    getSafeLinkTarget,
    log,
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
  { maskAllText = false, el = document.createElement('div') as Element } = {},
): Record<string, unknown> => {
  document.body.append(el)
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
  const json = createRedactor(scrubUrl, getSafeLinkTarget)(event, maskAllText) as string
  return JSON.parse(json).data.attributes[0].attributes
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
       <iframe sandbox srcdoc="<p>SECRET-frame</p>"></iframe>`,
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
      ['without quotes', `background: red url( ${encoded}), url(/a.png)`],
      ['without the quotes it needs', `background: url(${drawing}); color: red`],
      ['in image-set()', `background: image-set('${encoded}' 1x, '/b.png' 2x)`],
      ['in a custom property', `--avatar: url('${encoded}')`],
    ])('gives way to a blank image with all text masked, %s', (_name, style) => {
      const masked = style.replace(drawing, blank).replace(encoded, blank)

      expect(redactAttributes({ style })).toEqual({ style })
      expect(redactAttributes({ style }, { maskAllText: true })).toEqual({ style: masked })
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
    const redact = createRedactor(scrubUrl, getSafeLinkTarget)
    const data = { source: IncrementalSource.CanvasMutation, commands: [{ args: ['SECRET'] }] }
    expect(
      redact({ type: EventType.IncrementalSnapshot, data, timestamp: 0 } as unknown as eventWithTime, false),
    ).toBeUndefined()
  })

  it('drops an event of a kind it does not know', () => {
    const redact = createRedactor(scrubUrl, getSafeLinkTarget)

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
    '@import "/a.css?token=SECRET" print; .b { color: red }',
    `image-set("/a.png?token=SECRET" 1x, linear-gradient(rgb(0 0 0), red) 2x, '/b,c.png?token=SECRET' 3x)`,
    'url("/a(1).png?token=SECRET&a=1") no-repeat',
    'url(/a.png?token=SECRET) no-repeat, url(/b.png?token=SECRET)',
    'URL(/a.png?token=SECRET)',
    'url(\n\t/a.png?token=SECRET)',
    'url(/a\\(1\\).png?token=SECRET)',
    `url("/a.png?q=O'Brien&token=SECRET")`,
    `.a{font-family:'Inter'}.b{background:url(/b.png?token=SECRET)}.c{color:red}.e{content:'e'}`,
    `/* don't */ .b{background:url(/b.png?token=SECRET)} .c{content:'c'}`,
    `url(/a.png?q='&token=SECRET) no-repeat`,
  ])('scrubs only the addresses in the CSS %s', css => {
    expect(redactAttributes({ style: css }).style).toBe(css.replaceAll('SECRET', 'redacted'))
  })

  it('follows redactUrlParams', () => {
    configureUrlRedaction(['ref'])
    expect(redactAttributes({ href: '/?ref=x&token=y' })).toEqual({ href: '/?ref=redacted&token=y' })

    configureUrlRedaction(false)
    expect(redactAttributes({ href: '/?ref=x&token=y' })).toEqual({ href: '/?ref=x&token=y' })
  })

  describe('what a visitor enters', () => {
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
          <i style="width: 1em; background: url(/SECRET.png)"></i><i style="background: url('/SECRET.png')"></i>`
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
      const redact = createRedactor(scrubUrl, getSafeLinkTarget)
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

  it('copes with a style that holds a file of 16 MB', () => {
    const file = 'A'.repeat(16 * 1024 * 1024)
    for (const css of [`url(${file})`, `url("${file}")`]) {
      expect((redactAttributes({ style: css }).style as string).length).toBe(css.length)
    }
  })

  it('copes with a file of 16 MB', () => {
    expect(drop(`data:image/jpeg;base64,${'A'.repeat(16 * 1024 * 1024)}`, 100)).toMatch(/^data:image\/gif/)
  })
})
