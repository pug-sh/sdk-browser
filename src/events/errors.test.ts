import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { log } from '../logger.js'
import type { TrackFn } from '../track.js'
import { setupClickTracking } from './click.js'
import { setupFormTracking } from './form.js'
import { setupDeadClickTracking, setupRageClickTracking } from './frustration.js'
import { setupScrollTracking } from './scroll.js'

describe('an error in a tracker', () => {
  const onError = vi.fn()
  let error: ReturnType<typeof vi.spyOn>
  let cleanup: (() => void) | undefined

  const find = (selector: string) => document.querySelector(selector) as HTMLElement
  const send = (selector: string, type: string) => find(selector).dispatchEvent(new Event(type, { bubbles: true }))

  beforeEach(() => {
    vi.useFakeTimers()
    document.body.innerHTML = '<form><input></form><p>text</p>'
    error = vi.spyOn(log, 'error').mockImplementation(() => {})
    window.addEventListener('error', onError)
  })

  afterEach(() => {
    cleanup?.()
    window.removeEventListener('error', onError)
    onError.mockReset()
    vi.restoreAllMocks()
    vi.useRealTimers()
    Reflect.deleteProperty(document, 'getSelection')
    document.body.innerHTML = ''
  })

  it.each<[string, (track: TrackFn) => () => void, () => void]>([
    ['click', setupClickTracking, () => find('p').click()],
    ['scroll', setupScrollTracking, () => window.dispatchEvent(new Event('scroll'))],
    [
      'form_start',
      setupFormTracking,
      () => {
        document.body.append(find('form').cloneNode(true))
        send('form:last-of-type input', 'input')
      },
    ],
    ['form_submit', setupFormTracking, () => send('form', 'submit')],
    ['rage_click', setupRageClickTracking, () => [1, 2, 3, 4].forEach(() => find('p').click())],
    ['dead_click', setupDeadClickTracking, () => find('p').click()],
  ])('of a %s does not reach the page, is told of once, and does not end the tracking', (_event, setup, act) => {
    const track = vi.fn(() => {
      throw new Error('boom')
    })
    cleanup = setup(track)
    for (let i = 0; i < 2; i++) {
      act()
      vi.advanceTimersByTime(3000)
    }

    expect(track).toHaveBeenCalledTimes(2)
    expect(onError).not.toHaveBeenCalled()
    expect(error).toHaveBeenCalledExactlyOnceWith(expect.any(String), new Error('boom'))
  })

  it('does not reach the page when a web component fails at being looked at', () => {
    const cleanups = [setupClickTracking, setupRageClickTracking, setupDeadClickTracking].map(setup => setup(vi.fn()))
    cleanup = () => cleanups.forEach(end => end())
    Object.defineProperty(find('p'), 'nodeType', {
      get: () => {
        throw new Error('boom')
      },
    })
    find('p').click()

    expect(onError).not.toHaveBeenCalled()
    expect(error).toHaveBeenCalled()
  })

  it('does not reach the page when an element hides document.getSelection()', () => {
    cleanup = setupDeadClickTracking(vi.fn())
    Object.defineProperty(document, 'getSelection', { value: find('form'), configurable: true })
    document.dispatchEvent(new Event('selectionchange'))

    expect(onError).not.toHaveBeenCalled()
    expect(error).toHaveBeenCalledExactlyOnceWith(expect.any(String), expect.any(TypeError))
  })
})
