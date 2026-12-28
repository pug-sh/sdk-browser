import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { setupClickTracking } from './click.js'

// textContent on a leaf creates exactly one child text node: real DOM, unlike the innerText stub
// this replaced, which faked a property jsdom does not implement and so never exercised the
// subtree-vs-own-text distinction the capture depends on.
const withText = <T extends HTMLElement>(el: T, text: string): T => {
  el.textContent = text
  return el
}

describe('setupClickTracking', () => {
  let cleanup: (() => void) | undefined

  afterEach(() => {
    cleanup?.()
    cleanup = undefined
    document.body.innerHTML = ''
  })

  const click = (el: Element) => {
    const track = vi.fn()
    cleanup = setupClickTracking(track)
    el.dispatchEvent(new MouseEvent('click', { bubbles: true, composed: true }))
    return track.mock.calls[0]?.[1]
  }

  it('captures element text, tag and coordinates on click', () => {
    const track = vi.fn()
    cleanup = setupClickTracking(track)

    const btn = withText(document.createElement('button'), 'Add to cart')
    btn.id = 'buy'
    btn.className = 'cta primary'
    document.body.appendChild(btn)

    btn.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: 12, clientY: 34 }))

    expect(track).toHaveBeenCalledWith('click', {
      class: 'cta primary',
      id: 'buy',
      label: 'Add to cart',
      tag: 'BUTTON',
      text: 'Add to cart',
      x: 12,
      y: 34,
    })
  })

  // The click target is often a wrapper rather than the leaf under the pointer, so a card wrapping
  // personal data was captured whole, and a data-pug-no-capture marker on the sensitive leaf never
  // ran, because the read happened at the ancestor.
  it('captures the element own text only, never descendant text', () => {
    const track = vi.fn()
    cleanup = setupClickTracking(track)

    const card = withText(document.createElement('div'), 'Open ')
    card.appendChild(withText(document.createElement('span'), 'jane@example.com'))
    card.appendChild(withText(document.createElement('span'), '4111 1111 1111 1111'))
    document.body.appendChild(card)

    card.dispatchEvent(new MouseEvent('click', { bubbles: true }))

    expect(track).toHaveBeenCalledWith('click', expect.objectContaining({ tag: 'DIV', text: 'Open' }))
  })

  it('still captures a leaf own text when it is the click target', () => {
    const track = vi.fn()
    cleanup = setupClickTracking(track)

    const card = document.createElement('div')
    const span = withText(document.createElement('span'), 'Add to cart')
    card.appendChild(span)
    document.body.appendChild(card)

    span.dispatchEvent(new MouseEvent('click', { bubbles: true }))

    expect(track).toHaveBeenCalledWith('click', expect.objectContaining({ tag: 'SPAN', text: 'Add to cart' }))
  })

  it('collapses whitespace and truncates to 50 characters', () => {
    const track = vi.fn()
    cleanup = setupClickTracking(track)

    const btn = withText(document.createElement('button'), `\n   Buy  now\t${'x'.repeat(80)}\n`)
    document.body.appendChild(btn)

    btn.dispatchEvent(new MouseEvent('click', { bubbles: true }))

    const text = track.mock.calls[0][1].text as string
    expect(text).toBe(`Buy now ${'x'.repeat(42)}`)
    expect(text).toHaveLength(50)
  })

  it('captures no text from a textarea or a contenteditable region', () => {
    const track = vi.fn()
    cleanup = setupClickTracking(track)

    const area = withText(document.createElement('textarea'), 'my private draft')
    const editable = withText(document.createElement('div'), 'typed by the user')
    editable.setAttribute('contenteditable', '')
    document.body.append(area, editable)

    area.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    editable.dispatchEvent(new MouseEvent('click', { bubbles: true }))

    expect(track).toHaveBeenNthCalledWith(1, 'click', expect.objectContaining({ tag: 'TEXTAREA', text: '' }))
    expect(track).toHaveBeenNthCalledWith(2, 'click', expect.objectContaining({ tag: 'DIV', text: '' }))
  })

  // Every editor built on ProseMirror/Quill/Lexical puts contenteditable on a root and the click
  // lands on the child element holding the typed text.
  it('captures no text when the click lands inside a contenteditable region', () => {
    const track = vi.fn()
    cleanup = setupClickTracking(track)

    const editor = document.createElement('div')
    editor.setAttribute('contenteditable', 'true')
    const line = withText(document.createElement('p'), 'Meeting notes: acquire Acme for $4.2M')
    editor.appendChild(line)
    document.body.appendChild(editor)

    line.dispatchEvent(new MouseEvent('click', { bubbles: true }))

    expect(track).toHaveBeenCalledWith('click', expect.objectContaining({ tag: 'P', text: '' }))
  })

  it('redacts text when the element is marked data-pug-no-capture, keeping structural fields', () => {
    const track = vi.fn()
    cleanup = setupClickTracking(track)

    const btn = withText(document.createElement('button'), 'jane@example.com')
    btn.setAttribute('data-pug-no-capture', '')
    document.body.appendChild(btn)

    btn.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: 1, clientY: 2 }))

    expect(track).toHaveBeenCalledWith('click', expect.objectContaining({ tag: 'BUTTON', text: '', x: 1, y: 2 }))
  })

  it('redacts text when an ancestor is marked data-pug-no-capture', () => {
    const track = vi.fn()
    cleanup = setupClickTracking(track)

    const wrapper = document.createElement('div')
    wrapper.setAttribute('data-pug-no-capture', '')
    const span = withText(document.createElement('span'), 'SSN 123-45-6789')
    wrapper.appendChild(span)
    document.body.appendChild(wrapper)

    span.dispatchEvent(new MouseEvent('click', { bubbles: true }))

    expect(track).toHaveBeenCalledWith('click', expect.objectContaining({ tag: 'SPAN', text: '' }))
  })

  it('tracks a label click and the click the browser forwards to its control', () => {
    const track = vi.fn()
    cleanup = setupClickTracking(track)

    const label = withText(document.createElement('label'), 'Subscribe')
    const checkbox = document.createElement('input')
    checkbox.type = 'checkbox'
    checkbox.id = 'newsletter'
    label.appendChild(checkbox)
    document.body.appendChild(label)

    label.dispatchEvent(new MouseEvent('click', { bubbles: true }))

    expect(track.mock.calls).toEqual([
      ['click', expect.objectContaining({ tag: 'LABEL', text: 'Subscribe' })],
      ['click', expect.objectContaining({ tag: 'INPUT', id: 'newsletter' })],
    ])
  })

  it('ignores a click dispatched at a non-element target', () => {
    const track = vi.fn()
    cleanup = setupClickTracking(track)
    // dispatchEvent swallows a listener's exception, so the window error event is what would show it.
    const errors: unknown[] = []
    const onError = (event: ErrorEvent) => errors.push(event.error)
    window.addEventListener('error', onError)

    document.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    window.dispatchEvent(new MouseEvent('click'))
    window.removeEventListener('error', onError)

    expect(errors).toEqual([])
    expect(track).not.toHaveBeenCalled()
  })

  it('stops capturing after cleanup', () => {
    const track = vi.fn()
    const dispose = setupClickTracking(track)

    dispose()

    const btn = document.createElement('button')
    document.body.appendChild(btn)
    btn.dispatchEvent(new MouseEvent('click', { bubbles: true }))

    expect(track).not.toHaveBeenCalled()
  })

  describe('href', () => {
    const link = (href: string, inner = ''): HTMLAnchorElement => {
      const a = document.createElement('a')
      a.setAttribute('href', href)
      a.innerHTML = inner
      document.body.appendChild(a)
      return a
    }

    it('sends where a link goes, without credentials, query or fragment', () => {
      expect(click(link('/pricing?email=jane@example.com#plans'))).toHaveProperty('href', `${location.origin}/pricing`)
      cleanup?.()
      expect(click(link('https://user:pass@shop.example.com/a/b?x=1'))).toHaveProperty(
        'href',
        'https://shop.example.com/a/b',
      )
    })

    it('finds the link around the clicked element', () => {
      const a = link('/pricing', '<span>See <b>plans</b></span>')
      expect(click(a.querySelector('b') as Element)).toMatchObject({ tag: 'B', href: `${location.origin}/pricing` })
    })

    it('finds a link inside an SVG and an image map', () => {
      const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
      svg.innerHTML = '<a href="/map"><circle r="4"/></a>'
      document.body.appendChild(svg)
      expect(click(svg.querySelector('circle') as Element)).toHaveProperty('href', `${location.origin}/map`)
      cleanup?.()
      document.body.innerHTML = '<map name="m"><area href="/north" shape="default"></map>'
      expect(click(document.querySelector('area') as Element)).toHaveProperty('href', `${location.origin}/north`)
    })

    // On a site that lists its customers, the number or address is one of theirs.
    it.each([
      ['mailto:jane@example.com?subject=Hi', 'mailto:redacted'],
      ['tel:+15550100', 'tel:redacted'],
      ['sms:+15550100', 'sms:redacted'],
      ['tel://+15550100', 'tel:redacted'],
      ['sms://+15550100', 'sms:redacted'],
      ['mailto://jane@example.com', 'mailto:redacted'],
      ['facetime-audio:jane@example.com', 'facetime-audio:redacted'],
      ['skype:jane?call', 'skype:redacted'],
      ['mailto:?to=jane@example.com&subject=Hi', 'mailto:redacted'],
      ['mailto:?cc=jane@example.com', 'mailto:redacted'],
      ['mailto:?subject=Hi&Bcc=jane@example.com', 'mailto:redacted'],
      ['whatsapp://send?phone=15550100&text=Hi', 'whatsapp:redacted'],
      ['https://wa.me/15550100?text=Hi', 'https://wa.me/redacted'],
      ['https://api.whatsapp.com/send?phone=15550100&text=Hi', 'https://api.whatsapp.com/send?phone=redacted'],
      ['https://api.whatsapp.com/send/?phone=15550100&text', 'https://api.whatsapp.com/send/?phone=redacted'],
      ['https://api.whatsapp.com/send&phone=15550100', 'https://api.whatsapp.com/redacted'],
      ['https://whatsapp.com/send?phone=15550100', 'https://whatsapp.com/send?phone=redacted'],
      ['https://www.whatsapp.com/catalog/15550100/?app_absent=0', 'https://www.whatsapp.com/redacted'],
      ['https://www.whatsapp.com/product/8817/15550100/', 'https://www.whatsapp.com/redacted'],
      ['tg://resolve?phone=15550100', 'tg:redacted'],
      ['https://t.me/+15550100?text=Hi', 'https://t.me/redacted'],
      ['https://t.me/+1 555 0100', 'https://t.me/redacted'],
      ['https://t.me/%2B15550100', 'https://t.me/redacted'],
      ['https://t.me/15550100', 'https://t.me/redacted'], // wa.me takes no +, so this is an easy slip
      ['https://telegram.me/+15550100', 'https://telegram.me/redacted'],
    ])('redacts who a link calls or writes to: %s', (href, want) => {
      expect(click(link(href))).toHaveProperty('href', want)
    })

    // Whoever holds the code can join the group or write to its owner, as with a number.
    it.each([
      ['https://chat.whatsapp.com/AbCd1234EfGh', 'https://chat.whatsapp.com/redacted'],
      ['https://call.whatsapp.com/video/AbCd1234EfGh', 'https://call.whatsapp.com/redacted'],
      ['https://wa.me/message/AbCd1234EfGh', 'https://wa.me/redacted'],
      ['https://api.whatsapp.com/message/AbCd1234EfGh?autoload=1', 'https://api.whatsapp.com/redacted'],
      ['https://api.whatsapp.com/qr/AbCd1234EfGh', 'https://api.whatsapp.com/redacted'],
      ['tg://join?invite=AbCd1234EfGh', 'tg:redacted'],
      ['https://t.me/+AbCd1234EfGh', 'https://t.me/redacted'],
      ['https://t.me/joinchat/AbCd1234EfGh', 'https://t.me/redacted'],
      ['https://t.me/addlist/AbCd1234EfGh', 'https://t.me/redacted'],
      ['https://t.me/call/AbCd1234EfGh', 'https://t.me/redacted'],
      ['https://t.me/contact/AbCd1234EfGh', 'https://t.me/redacted'],
      ['https://t.me/m/AbCd1234EfGh', 'https://t.me/redacted'],
    ])('redacts the private code in a WhatsApp or Telegram link: %s', (href, want) => {
      expect(click(link(href))).toHaveProperty('href', want)
    })

    // Other spellings of the same address.
    it.each([
      ['https://wa.me./15550100', 'https://wa.me./redacted'],
      ['https://api.whatsapp.com./send?phone=15550100', 'https://api.whatsapp.com./send?phone=redacted'],
      ['https://t.me./+15550100', 'https://t.me./redacted'],
      ['https://www.t.me/+15550100', 'https://www.t.me/redacted'],
      ['https://t.me//+15550100', 'https://t.me/redacted'],
      ['https://t.me/j%6Finchat/AbCd1234EfGh', 'https://t.me/redacted'],
      ['https://t.me/joinchat%2FAbCd1234EfGh', 'https://t.me/redacted'],
      ['https://whatsapp.com/Catalog/15550100', 'https://whatsapp.com/redacted'],
      ['https://whatsapp.com/%63atalog/15550100', 'https://whatsapp.com/redacted'],
      ['mailto:?%74o=jane@example.com', 'mailto:redacted'],
    ])('redacts it in any spelling of the address: %s', (href, want) => {
      expect(click(link(href))).toHaveProperty('href', want)
    })

    // "Share by email" or "Share on WhatsApp" contacts nobody, and must not read as if it did.
    it.each([
      ['mailto:?subject=Look&body=https://shop.example.com', 'mailto:'],
      ['mailto:?to=&subject=Look', 'mailto:'],
      ['mailto:?body=https://fly.example.com/?to=DEL', 'mailto:'],
      ['mailto:?body=Look%26to%3DDEL', 'mailto:'],
      ['mailto:?subject=Look&topic=pugs', 'mailto:'],
      ['mailto:?body=Fish & chips: https://shop.example.com/?p=1', 'mailto:'],
      ['sms:?&body=Look', 'sms:'],
      ['sms:&body=Look', 'sms:'],
      ['whatsapp://send?text=Look', 'whatsapp:'],
      ['whatsapp://send?phone=&text=Look', 'whatsapp:'],
      ['https://wa.me/?text=Look', 'https://wa.me/'],
      ['https://api.whatsapp.com/send?text=Look', 'https://api.whatsapp.com/send'],
      ['https://api.whatsapp.com/send?phone=&text=Look', 'https://api.whatsapp.com/send'],
      ['https://t.me/share/url?url=https://shop.example.com', 'https://t.me/share/url'],
    ])('leaves a link that shares the page without one: %s', (href, want) => {
      expect(click(link(href))).toHaveProperty('href', want)
    })

    // `redacted` marks a link that named a number, an address or an invite code. Nothing else may carry it.
    it.each([
      ['blob:https://shop.example.com/3f1c', 'blob:'],
      ['geo:37.78,-122.4', 'geo:'],
      ['myapp://open/orders/8817', 'myapp:'],
      ['myapp://open?to=orders', 'myapp:'],
      ['https://shop.example.com/cases?phone=iphone-15', 'https://shop.example.com/cases'],
      ['https://t.me/pug_news', 'https://t.me/pug_news'],
      ['https://t.me/Pug_News/12', 'https://t.me/Pug_News/12'],
      ['https://t.me/@pug_news', 'https://t.me/@pug_news'],
      ['https://t.me/addstickers/Pugs', 'https://t.me/addstickers/Pugs'],
      ['https://whatsapp.com/channel/0029VaAbCd', 'https://whatsapp.com/channel/0029VaAbCd'],
      ['https://notwa.me/15550100', 'https://notwa.me/15550100'],
      ['https://best.me/15550100', 'https://best.me/15550100'],
      ['https://notwhatsapp.com/send?phone=15550100', 'https://notwhatsapp.com/send'],
      ['tg://resolve?domain=pug_news', 'tg:'],
    ])('redacts nothing in any other link: %s', (href, want) => {
      expect(click(link(href))).toHaveProperty('href', want)
    })

    it.each(['#plans', '', ' #plans', 'javascript:void(0)', 'JavaScript:open()', 'https://'])(
      'sends none for a link that leads nowhere else: %j',
      href => {
        expect(click(link(href))).not.toHaveProperty('href')
      },
    )

    // A menu shared across pages links to its own page's sections in full.
    describe('on /pricing', () => {
      beforeEach(() => history.replaceState(null, '', '/pricing'))
      afterEach(() => {
        history.replaceState(null, '', '/')
        document.querySelector('base')?.remove()
      })

      it.each(['/pricing#plans', '/pricing#'])('sends none for a place on the same page: %s', href => {
        expect(click(link(href))).not.toHaveProperty('href')
      })

      it.each([
        ['/pricing', '/pricing'],
        ['/about#team', '/about'],
        ['/#plans', '/'],
      ])('sends the page of any other link: %s', (href, want) => {
        expect(click(link(href))).toHaveProperty('href', `${location.origin}${want}`)
      })

      it('sends the page a bare fragment leads to under a <base>', () => {
        const base = document.createElement('base')
        base.href = '/'
        document.head.append(base)
        expect(click(link('#plans'))).toHaveProperty('href', `${location.origin}/`)
      })
    })

    it('sends none for a click on anything but a link', () => {
      const a = document.createElement('a')
      document.body.append(a, document.createElement('button'))
      expect(click(a)).not.toHaveProperty('href')
      cleanup?.()
      expect(click(document.querySelector('button') as Element)).not.toHaveProperty('href')
    })

    it('sends none for a link under data-pug-no-capture, and still counts the click', () => {
      const a = link('/orders/8817', 'Order')
      a.setAttribute('data-pug-no-capture', '')
      const props = click(a)
      expect(props).toMatchObject({ tag: 'A', text: '' })
      expect(props).not.toHaveProperty('href')
    })

    it('sends none for a link the visitor typed into an editor', () => {
      document.body.innerHTML = '<div contenteditable="true"><a href="/draft">my draft</a></div>'
      expect(click(document.querySelector('a') as Element)).not.toHaveProperty('href')
    })

    it('sends none for an uneditable part of a link the visitor typed', () => {
      document.body.innerHTML =
        '<div contenteditable="true"><a href="/draft">my <i contenteditable="false">draft</i></a></div>'
      expect(click(document.querySelector('i') as Element)).not.toHaveProperty('href')
    })

    it('sends none for an editable part of a link', () => {
      const a = link('/cards/8817', 'Card for <i contenteditable="true">Jane</i>')
      expect(click(a.querySelector('i') as Element)).not.toHaveProperty('href')
    })

    it.each(['false', 'FALSE'])('sends a link in an uneditable part of an editor, and its text: %s', value => {
      document.body.innerHTML = `<div contenteditable="true"><p contenteditable="${value}"><a href="/help">Help</a></p></div>`
      expect(click(document.querySelector('a') as Element)).toMatchObject({
        text: 'Help',
        href: `${location.origin}/help`,
      })
    })

    // The marker can sit between the link and the clicked element.
    it('sends none when only the clicked part of the link is marked', () => {
      const a = link('/customers/jane', '<span data-pug-no-capture>Jane</span>')
      expect(click(a.querySelector('span') as Element)).not.toHaveProperty('href')
    })

    describe('and web components', () => {
      const attach = (host: Element, html: string): ShadowRoot => {
        const root = host.attachShadow({ mode: 'open' })
        root.innerHTML = html
        return root
      }
      // The <section> is a component too, and shows what it holds in a marked part.
      const attachNested = (host: Element, html: string): ShadowRoot => {
        const root = attach(host, html)
        attach(root.querySelector('section') as Element, '<p data-pug-no-capture><slot></slot></p>')
        return root
      }

      it.each<[string, (card: Element) => void]>([
        ['its slot', card => attach(card, '<div data-pug-no-capture><slot></slot></div>')],
        ['the slot of a component inside it', card => attachNested(card, '<section><slot></slot></section>')],
      ])('sends neither href nor text of a link shown in a component with the marker around %s', (_, build) => {
        const a = link('/customers/jane', '<b>Jane</b>')
        const card = document.createElement('div')
        document.body.append(card)
        card.append(a)
        build(card)
        const props = click(a.querySelector('b') as Element)
        expect(props).toMatchObject({ tag: 'B', text: '' })
        expect(props).not.toHaveProperty('href')
      })

      it('sends none for a marked part of a component inside a link, and sends it for the rest', () => {
        const a = link('/customers/jane', '<div></div>')
        const root = attach(a.querySelector('div') as Element, '<p data-pug-no-capture>Jane</p><i>Open</i>')
        expect(click(root.querySelector('p') as Element)).not.toHaveProperty('href')
        cleanup?.()
        expect(click(root.querySelector('i') as Element)).toHaveProperty('href', `${location.origin}/customers/jane`)
      })

      it.each([
        ['text', '<b>Jane</b>'],
        ['an image', '<img alt="Jane">'],
      ])('sends no label for a link by %s that a component shows in a marked part', (_, inner) => {
        const a = link('/customers/8817', `<div>${inner}</div>`)
        attach(a.querySelector('div') as Element, '<p data-pug-no-capture><slot></slot></p>')
        expect(click(a)).not.toHaveProperty('label')
      })

      it('sends no label for a click on a marked part of a component inside a link', () => {
        const a = link('/customers/8817', '<div></div>')
        a.setAttribute('aria-label', 'Jane')
        const root = attach(a.querySelector('div') as Element, '<p data-pug-no-capture>Jane</p><i>Open</i>')
        expect(click(root.querySelector('p') as Element)).not.toHaveProperty('label')
        cleanup?.()
        expect(click(root.querySelector('i') as Element)).toHaveProperty('label', 'Jane')
      })

      it('counts a click on a link inside a component as one on the component', () => {
        document.body.innerHTML = '<div>Menu</div>'
        const root = attach(document.querySelector('div') as Element, '<a href="/pricing">Pricing</a><slot></slot>')
        const props = click(root.querySelector('a') as Element)
        expect(props).toMatchObject({ tag: 'DIV', text: 'Menu' })
        expect(props).not.toHaveProperty('href')
      })

      // The click is on another part of the component, so only the text itself is in the marked one.
      it.each<[string, (card: Element) => ShadowRoot, string]>([
        ['in a marked part', card => attach(card, '<p data-pug-no-capture><slot></slot></p><i>Open</i>'), ''],
        [
          'in a marked part of a component inside it',
          card => attachNested(card, '<section><slot></slot></section><i>Open</i>'),
          '',
        ],
        [
          'deeper in a marked part of a component inside it',
          card => attachNested(card, '<section><b><slot></slot></b></section><i>Open</i>'),
          '',
        ],
        ['anywhere else', card => attach(card, '<p data-pug-no-capture></p><slot></slot><i>Open</i>'), 'Jane'],
      ])('reads the text a component shows %s', (_, build, text) => {
        document.body.innerHTML = '<div>Jane</div>'
        const root = build(document.querySelector('div') as Element)
        expect(click(root.querySelector('i') as Element)).toMatchObject({ tag: 'DIV', text })
      })
    })

    describe('and forms with fields named after their properties', () => {
      // In a browser, such a field replaces the form's own property. jsdom's don't, so this does it. The
      // field is marked: code that reads one in place of the property leaves something out.
      const nameFields = (form: Element | null) => {
        const field = document.createElement('input')
        field.setAttribute('data-pug-no-capture', '')
        for (const name of [
          'assignedSlot',
          'childNodes',
          'closest',
          'getAttribute',
          'hasAttribute',
          'id',
          'matches',
          'nodeType',
          'parentElement',
          'querySelector',
          'tagName',
        ]) {
          Object.defineProperty(form, name, { value: field })
        }
      }

      it('reports a click in one', () => {
        const a = link('/pricing', 'Pricing')
        const form = document.createElement('form')
        document.body.append(form)
        form.append(a)
        nameFields(form)
        expect(click(a)).toMatchObject({ tag: 'A', text: 'Pricing', href: `${location.origin}/pricing` })
      })

      it('reads the text a component shows in one', () => {
        document.body.innerHTML = '<div>Jane</div>'
        const root = (document.querySelector('div') as Element).attachShadow({ mode: 'open' })
        root.innerHTML = '<form><slot></slot></form><i>Open</i>'
        nameFields(root.querySelector('form'))
        expect(click(root.querySelector('i') as Element)).toMatchObject({ tag: 'DIV', text: 'Jane' })
      })

      it('reports a click on one itself', () => {
        document.body.innerHTML = '<form id="signup" class="card">Sign up</form>'
        const form = document.querySelector('form') as Element
        nameFields(form)
        expect(click(form)).toMatchObject({ tag: 'FORM', id: 'signup', class: 'card', text: 'Sign up' })
      })

      it('reports a click in an editable one, without its text', () => {
        document.body.innerHTML = '<form contenteditable="true"><b>my draft</b></form>'
        nameFields(document.querySelector('form'))
        expect(click(document.querySelector('b') as Element)).toMatchObject({ tag: 'B', text: '' })
      })

      it.each([
        ['around one', '<a href="/pricing"><form><b>Pricing</b></form></a>'],
        ['that is one', '<form role="button"><b>Pricing</b></form>'],
      ])('reads the label of a control %s', (_, html) => {
        document.body.innerHTML = html
        nameFields(document.querySelector('form'))
        expect(click(document.body.firstElementChild as Element)).toHaveProperty('label', 'Pricing')
      })

      // Its label is the choice it removes, and what tells is the input beside it.
      it.each([
        [
          'is one',
          '<div><div><form role="button" aria-label="Remove Diabetes"></form></div><input role="combobox"></div>',
        ],
        ['is in one', '<div><form><button aria-label="Remove Diabetes"></button></form><input role="combobox"></div>'],
        [
          'is further in one',
          '<form><div><button aria-label="Remove Diabetes"></button></div><input role="combobox"></form>',
        ],
      ])("sends no label for a dropdown's button that %s", (_, html) => {
        document.body.innerHTML = html
        nameFields(document.querySelector('form'))
        expect(click(document.querySelector('[aria-label]') as Element)).not.toHaveProperty('label')
      })

      it('sends neither href nor text of a link that a component shows in a marked one', () => {
        const a = link('/customers/jane', 'Jane')
        const card = document.createElement('div')
        document.body.append(card)
        card.append(a)
        const root = card.attachShadow({ mode: 'open' })
        root.innerHTML = '<form data-pug-no-capture><slot></slot></form>'
        nameFields(root.querySelector('form'))
        const props = click(a)
        expect(props).toMatchObject({ tag: 'A', text: '' })
        expect(props).not.toHaveProperty('href')
      })

      it('sends none in a marked one', () => {
        const a = link('/customers/jane', 'Jane')
        const form = document.createElement('form')
        form.setAttribute('data-pug-no-capture', '')
        document.body.append(form)
        form.append(a)
        nameFields(form)
        expect(click(a)).not.toHaveProperty('href')
      })
    })

    it('reads a very long address without stalling', () => {
      const href = `https://t.me/${'/'.repeat(100_000)}pug_news`
      const a = link(href)
      const start = performance.now()
      expect(click(a)).toHaveProperty('href', href)
      expect(performance.now() - start).toBeLessThan(1000)
    })
  })

  describe('label', () => {
    // Clicks the element marked `hit`, or the outermost one.
    const labelOf = (html: string): unknown => {
      document.body.innerHTML = html
      return click((document.querySelector('.hit') ?? document.body.firstElementChild) as Element).label
    }

    it.each([
      ['a link by its aria-label', '<a href="/" aria-label="Home"><svg class="hit"></svg></a>', 'Home'],
      ['a linked image by its alt', '<a href="/"><img class="hit" alt="Acme home"></a>', 'Acme home'],
      ['a linked icon by its aria-label', '<a href="/"><svg class="hit" aria-label="Home"></svg></a>', 'Home'],
      ['a linked icon by its <title>', '<a href="/"><svg class="hit"><title>Home</title></svg></a>', 'Home'],
      ['part of an image map by its alt', '<map name="m"><area class="hit" href="/north" alt="North"></map>', 'North'],
      ['a link by its text, from its icon', '<a href="/docs">Docs <svg class="hit"></svg></a>', 'Docs'],
      ['a link by the one element that holds its text', '<a href="/pricing"><span>Pricing</span></a>', 'Pricing'],
      ['a link to a place on the page', '<a href="#menu"><span>Menu</span></a>', 'Menu'],
      ['a link that shares the page', '<a href="mailto:?subject=Look" aria-label="Email this"></a>', 'Email this'],
      ['a button by its aria-label', '<button aria-label="Close"><svg class="hit"></svg></button>', 'Close'],
      ['a button by its aria-label over its text', '<button aria-label="Close">×</button>', 'Close'],
      ['a button by its own text over what it wraps', '<button>Inbox <b class="hit">3</b></button>', 'Inbox'],
      [
        'a button by its text over its image',
        '<button><img alt="Jane Doe"><i>Open user menu</i></button>',
        'Open user menu',
      ],
      ['a button by the aria-label on its text', '<button><i role="img" aria-label="Launch">🚀</i></button>', 'Launch'],
      ['an <input> button by its value', '<input type="submit" value="Sign up">', 'Sign up'],
      ['an image button by its alt', '<input type="image" alt="Search">', 'Search'],
      ['a <summary>', '<details><summary class="hit"><b>Shipping</b></summary></details>', 'Shipping'],
      ['a role="button"', '<div role="button"><b>Share</b></div>', 'Share'],
      ['a role="link"', '<div role="link"><b>Terms</b></div>', 'Terms'],
      ['a role="tab"', '<div role="tab"><b>Reviews</b></div>', 'Reviews'],
      ['a role="menuitem"', '<div role="menuitem"><b>Rename</b></div>', 'Rename'],
      [
        'a linked image over a button beside it',
        '<a href="/mug"><img class="hit" alt="Blue mug"><button>Quick add</button></a>',
        'Blue mug',
      ],
      [
        'a link beside a search field',
        '<div><a class="hit" href="/pricing"><b>Pricing</b></a><input role="combobox"></div>',
        'Pricing',
      ],
      [
        'the button that sends a search field',
        '<div><input role="combobox"><button class="hit" type="submit" aria-label="Search"></button></div>',
        'Search',
      ],
      [
        'a button far from a search field',
        '<div><p><button class="hit" aria-label="Menu"></button></p><p><i><input role="combobox"></i></p></div>',
        'Menu',
      ],
      [
        'the nearest control',
        '<a href="/mug" aria-label="Mug"><button class="hit">Add to cart</button></a>',
        'Add to cart',
      ],
    ])('names %s', (_, html, want) => {
      expect(labelOf(html)).toBe(want)
    })

    it.each([
      ['an arrow', '<a href="/tour"><b>Take the tour</b> <i aria-hidden="true">→</i></a>', 'Take the tour'],
      ['a hidden state', '<button><b>Save</b><i hidden>Saved</i></button>', 'Save'],
      ['a lazy image', '<a href="/"><noscript><img src="/a.png"></noscript><img alt="Acme home"></a>', 'Acme home'],
      ['a draft', '<div role="button"><b>Add a note</b><textarea>my draft</textarea></div>', 'Add a note'],
      [
        'a dropdown',
        '<details><summary class="hit"><b>Sex</b><select><option>F</option></select></summary></details>',
        'Sex',
      ],
    ])('leaves %s out of the text', (_, html, want) => {
      expect(labelOf(html)).toBe(want)
    })

    // Code, an icon's description, and what a browser shows when it can't show the rest.
    it.each(['script', 'style', 'noscript', 'desc', 'metadata', 'video', 'audio', 'canvas', 'object'])(
      'leaves the text of a <%s> out',
      tag => {
        expect(labelOf(`<a href="/"><${tag}>x</${tag}><b>Home</b></a>`)).toBe('Home')
      },
    )

    // React writes `Add {count} items` as three text nodes.
    it('reads a text that is in pieces', () => {
      document.body.innerHTML = '<button><b></b></button>'
      document.querySelector('b')?.append('Add ', '3', ' items')
      expect(click(document.querySelector('button') as Element)).toHaveProperty('label', 'Add 3 items')
    })

    // A carousel hides its copies from screen readers, but not from clicks.
    it('names a control in a region hidden from screen readers', () => {
      expect(labelOf('<div aria-hidden="true"><a class="hit" href="/next"><b>Next</b></a></div>')).toBe('Next')
    })

    it.each([
      ['its aria-label', (text: string) => `<button aria-label="${text}"></button>`],
      ['its text', (text: string) => `<button><b>${text}</b></button>`],
      ['its image', (text: string) => `<button><img alt="${text}"></button>`],
    ])('collapses whitespace and truncates to 50 characters in %s', (_, button) => {
      expect(labelOf(button(`\n  ${'Long \t'.repeat(20)}`))).toBe('Long '.repeat(10).trimEnd())
    })

    it('redacts the params of an address it shows', () => {
      const url = 'https://shop.example.com/reset?token='
      expect(labelOf(`<a href="${url}s3cr3t">${url}s3cr3t</a>`)).toBe(`${url}redacted`)
    })

    // The rest of a card is somebody's name, email or total.
    it.each([
      ['several texts', '<a href="/customers/8817"><h3>Jane Doe</h3><p>Order 8817</p></a>'],
      ['several lines', '<a href="/customers/8817"><p>Jane Doe<br>Order 8817</p></a>'],
      ['a text after a nested one', '<a href="/customers/8817"><p><b>Jane Doe</b> Order 8817</p></a>'],
      ['a separator that only shows', '<a href="/c"><p>Jane Doe <i aria-hidden="true">·</i> Order 8817</p></a>'],
      ['several images', '<a href="/team"><img alt="Jane Doe"><img alt="Joe Bloggs"></a>'],
    ])('sends none for a card with %s', (_, html) => {
      expect(labelOf(html)).toBeUndefined()
    })

    // Its label, or the text it shows, can be the visitor's answer. Many of these are buttons.
    it.each([
      ['a checkbox', '<button role="checkbox" aria-label="Diabetes"></button>'],
      ['a radio button', '<button role="radio" aria-label="Female"></button>'],
      ['a switch', '<button role="switch" aria-label="Share my location"></button>'],
      ['a dropdown', '<button role="combobox"><b>Female</b></button>'],
      ['a dropdown told by its popup', '<button aria-haspopup="listbox"><b>Female</b></button>'],
      ['a choice in a menu', '<button role="menuitemradio">Female</button>'],
      ['a box to tick in a menu', '<button role="menuitemcheckbox">Diabetes</button>'],
      ['a choice in a dropdown', '<div><p class="hit" role="button"><b>Diabetes</b></p><input role="combobox"></div>'],
      [
        'a button that removes one',
        '<div><p><i class="hit" role="button" aria-label="Remove Diabetes"></i></p><input role="combobox"></div>',
      ],
      [
        'a button that removes one, deeper',
        '<div><p><i class="hit" role="button" aria-label="Remove Diabetes"></i></p><p><input role="combobox"></p></div>',
      ],
      ['a button in a listbox', '<ul role="listbox"><li><button class="hit">Jane Doe</button></li></ul>'],
      ['a button that is an option', '<button role="option">Jane Doe</button>'],
      [
        'a day in a date picker',
        '<div role="grid"><button class="hit" aria-label="Wednesday, March 4th">4</button></div>',
      ],
      ['a link in a data grid', '<div role="treegrid"><a class="hit" href="/customers/8817">Jane Doe</a></div>'],
      ['a dropdown inside a link', '<a href="/me" aria-label="Me"><i class="hit" role="combobox">Female</i></a>'],
      ['a text field', '<input type="text" aria-label="Name" value="Jane Doe">'],
      ['a text field that opens a date picker', '<input role="button" value="Next Friday">'],
      ['a checkbox in a menu item', '<div role="menuitem">Female <input class="hit" type="checkbox"></div>'],
      ['a button around a checkbox', '<div role="button"><input type="checkbox" aria-label="Diabetes"></div>'],
    ])('sends none for %s', (_, html) => {
      expect(labelOf(html)).toBeUndefined()
    })

    // A row that ticks the box in it is called what the box is.
    it.each([
      '<input type="checkbox">',
      '<input type="radio">',
      '<i role="checkbox"></i>',
      '<i role="radio"></i>',
      '<i role="switch"></i>',
    ])('sends none for a control around %s', box => {
      expect(labelOf(`<div role="button">${box}<b>Diabetes</b></div>`)).toBeUndefined()
    })

    it('sends none for a control whose only text is an answer', () => {
      expect(labelOf('<details><summary class="hit"><i role="combobox">Female</i></summary></details>')).toBeUndefined()
    })

    // Its label tends to be the number or address that href leaves out.
    it.each([
      ['a link', '<a href="tel:+15550100" aria-label="Call Jane Doe"></a>'],
      ['a button in a link', '<a href="https://wa.me/15550100"><button class="hit">Jane Doe</button></a>'],
      ['a menu item around a link', '<p role="menuitem"><a href="tel:+15550100">Jane Doe</a></p>'],
    ])('sends none for %s that reaches somebody', (_, html) => {
      expect(labelOf(html)).toBeUndefined()
    })

    // However the page is built: a date picker is not always a grid, and a button can show what was picked in it.
    it.each([
      'jane@example.com',
      'Call +1 555 0100',
      '(555) 010-0000',
      'Card 4111 1111 1111 1111',
      'Choose Wednesday, March 4th, 1987',
      'Choose date, selected date is Mar 4, 1987',
      'Choose date, selected date is Wednesday, March 4, 1987', // the cut would take the year off
      `Choose March 4,\n${' '.repeat(24)}1987`,
      '3/4/1987',
      '3/4/87',
      '04.03.1987',
      '1987-03-04',
      '4 de septiembre de 1987',
      '1987年3月4日',
    ])('sends none that holds an email address, a long number or a full date: %s', text => {
      expect(labelOf(`<button aria-label="${text}"></button>`)).toBeUndefined()
      cleanup?.()
      expect(labelOf(`<button>${text}<svg class="hit"></svg></button>`)).toBeUndefined()
    })

    it.each([
      'Read our 2026 report',
      'Follow @pug_news',
      'Download v1.2.10',
      'Get 24/7 support',
      'Join 1,000,000 teams',
      'Inbox (12)',
      'Order 123456',
    ])('sends one that only looks like those: %s', text => {
      expect(labelOf(`<button aria-label="${text}"></button>`)).toBe(text)
    })

    // An injected element with that name replaces the document's own method.
    it('names a control on a page with an element named after a method this calls', () => {
      expect(labelOf('<button><b>Go</b></button><img name="createTreeWalker">')).toBe('Go')
    })

    it.each([
      ['on the control', '<button data-pug-no-capture aria-label="Jane Doe"></button>'],
      ['around it', '<p data-pug-no-capture><button class="hit" aria-label="Jane Doe"></button></p>'],
      // The label outside can repeat what is marked inside.
      ['inside it', '<button aria-label="Jane Doe"><b data-pug-no-capture>Jane Doe</b></button>'],
    ])('sends none with data-pug-no-capture %s', (_, html) => {
      expect(labelOf(html)).toBeUndefined()
    })

    it.each([
      ['a link in an editor', '<div contenteditable="true"><a class="hit" href="/draft">my draft</a></div>'],
      [
        'an uneditable part of one',
        '<p contenteditable><a href="/x" aria-label="my x">my <i class="hit" contenteditable="false">x</i></a></p>',
      ],
      [
        'an editable part of a link',
        '<a href="/cards/8817" aria-label="Jane"><i class="hit" contenteditable>Jane</i></a>',
      ],
      ['a link around an editable part', '<a href="/cards/8817"><i contenteditable>Jane</i></a>'],
      ['a link around an image in an editable part', '<a href="/x"><i contenteditable><img alt="Jane"></i></a>'],
      ['a button around a draft', '<div role="button"><textarea>my draft</textarea></div>'],
    ])('sends none for what the visitor typed: %s', (_, html) => {
      expect(labelOf(html)).toBeUndefined()
    })

    it.each([
      ['a control without one', '<button><svg class="hit"></svg></button>'],
      // Often the full address, with the query that href leaves out.
      ['a title', '<a href="/reset" title="https://shop.example.com/reset?token=s3cr3t"></a>'],
      ['a labelled region', '<section aria-label="Orders"><b class="hit">Jane Doe</b></section>'],
      ['an <a> that is no link', '<a aria-label="Home">Home</a>'],
    ])('sends none for %s', (_, html) => {
      expect(labelOf(html)).toBeUndefined()
    })
  })
})
