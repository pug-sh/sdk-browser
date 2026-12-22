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
    const click = (el: Element) => {
      const track = vi.fn()
      cleanup = setupClickTracking(track)
      el.dispatchEvent(new MouseEvent('click', { bubbles: true }))
      return track.mock.calls[0]?.[1]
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
      ['whatsapp://send?phone=15550100&text=Hi', 'whatsapp:redacted'],
      ['https://wa.me/15550100?text=Hi', 'https://wa.me/redacted'],
      ['https://api.whatsapp.com/send?phone=15550100&text=Hi', 'https://api.whatsapp.com/send?phone=redacted'],
      ['tg://resolve?phone=15550100', 'tg:redacted'],
      ['https://t.me/+15550100?text=Hi', 'https://t.me/redacted'],
      ['https://t.me/+1 555 0100', 'https://t.me/redacted'],
      ['https://t.me/%2B15550100', 'https://t.me/redacted'],
      ['https://telegram.me/+15550100', 'https://telegram.me/redacted'],
      ['https://t.me/+AbCd1234EfGh', 'https://t.me/redacted'], // a group's invite code
    ])('redacts who a link calls or writes to: %s', (href, want) => {
      expect(click(link(href))).toHaveProperty('href', want)
    })

    // "Share by email" or "Share on WhatsApp" contacts nobody, and must not read as if it did.
    it.each([
      ['mailto:?subject=Look&body=https://shop.example.com', 'mailto:'],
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

    // Counting `redacted` counts the clicks that contact somebody, so nothing else may carry it.
    it.each([
      ['blob:https://shop.example.com/3f1c', 'blob:'],
      ['geo:37.78,-122.4', 'geo:'],
      ['myapp://open/orders/8817', 'myapp:'],
      ['https://shop.example.com/cases?phone=iphone-15', 'https://shop.example.com/cases'],
      ['https://t.me/pug_news', 'https://t.me/pug_news'],
      ['tg://resolve?domain=pug_news', 'tg:'],
    ])('redacts nothing in a link with no number or address: %s', (href, want) => {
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
      afterEach(() => history.replaceState(null, '', '/'))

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
        base.remove()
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

    // The marker can sit between the link and the clicked element.
    it('sends none when only the clicked part of the link is marked', () => {
      const a = link('/customers/jane', '<span data-pug-no-capture>Jane</span>')
      expect(click(a.querySelector('span') as Element)).not.toHaveProperty('href')
    })
  })
})
