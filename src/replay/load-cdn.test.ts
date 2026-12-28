import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { SDK_VERSION } from '../version.js'

// The module reads the current script as it is evaluated, so each test imports a fresh copy.
const load = async (attributes: Record<string, string> | null) => {
  let script: HTMLScriptElement | null = null
  if (attributes) {
    script = document.createElement('script')
    for (const [name, value] of Object.entries(attributes)) {
      script.setAttribute(name, value)
    }
    // jsdom reflects neither of these.
    Object.assign(script, { nonce: attributes.nonce ?? '', integrity: attributes.integrity ?? '' })
  }
  vi.spyOn(Document.prototype, 'currentScript', 'get').mockReturnValue(script)
  Object.setPrototypeOf(document, Object.create(Document.prototype))
  const { loadRecorder } = await import('./load-cdn.js')
  const loaded = loadRecorder()
  const added = document.head.querySelector('script') as HTMLScriptElement
  return { loaded, added }
}

beforeEach(() => {
  vi.resetModules()
  vi.stubGlobal('__PUG_REPLAY_SRI__', 'sha384-recorder')
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  Object.setPrototypeOf(document, Document.prototype)
  document.head.replaceChildren()
  delete (window as { __pugReplay?: unknown }).__pugReplay
})

describe('loadRecorder', () => {
  it.each([
    ['https://cdn.pugs.dev/v1.2.3/pug.min.js', 'https://cdn.pugs.dev/v1.2.3/pug-replay.min.js'],
    ['/assets/analytics.js?v=2', 'http://localhost:3000/assets/pug-replay.min.js'],
    [
      'https://cdn.jsdelivr.net/npm/@pug-sh/browser@1.2.3/dist/cdn/pug.min.js',
      'https://cdn.jsdelivr.net/npm/@pug-sh/browser@1.2.3/dist/cdn/pug-replay.min.js',
    ],
  ])('fetches the recorder from beside %s', async (src, expected) => {
    const { added } = await load({ src })

    expect(added.src).toBe(expected)
  })

  it.each([
    'https://cdn.jsdelivr.net/npm/@pug-sh/browser',
    'https://cdn.jsdelivr.net/npm/@pug-sh/browser@1',
    'https://cdn.jsdelivr.net/npm/@pug-sh/browser@1.2.3/',
    'https://cdn.jsdelivr.net/npm/@pug-sh/browser@latest?v=2',
  ])("finds it in the package when this script came from the package's own address, %s", async src => {
    const { added } = await load({ src })

    expect(added.src).toBe(`https://cdn.jsdelivr.net/npm/@pug-sh/browser@${SDK_VERSION}/dist/cdn/pug-replay.min.js`)
  })

  it.each([
    ['inlined in the page', {}],
    ['run without a script of its own', null],
  ])('falls back to its own version on the CDN when %s', async (_name, attributes) => {
    const { added } = await load(attributes)

    expect(added.src).toBe(`https://cdn.pugs.dev/v${SDK_VERSION}/pug-replay.min.js`)
  })

  it('is not led elsewhere by a <base> added to the page later', async () => {
    vi.spyOn(Document.prototype, 'currentScript', 'get').mockReturnValue(
      Object.assign(document.createElement('script'), { src: '/pug.min.js' }),
    )
    Object.setPrototypeOf(document, Object.create(Document.prototype))
    const { loadRecorder } = await import('./load-cdn.js')
    document.head.innerHTML = '<base href="https://evil.example/">'
    void loadRecorder()

    expect(document.head.querySelector('script')?.src).toBe('http://localhost:3000/pug-replay.min.js')
  })

  it("carries the page's nonce", async () => {
    const { added } = await load({ src: '/pug.min.js', nonce: 'abc' })

    expect(added.nonce).toBe('abc')
  })

  it('holds the recorder to its hash on a page that holds this script to one', async () => {
    const { added } = await load({
      src: 'https://cdn.example.com/pug.min.js',
      integrity: 'sha384-core',
      crossorigin: 'anonymous',
    })

    expect(added.integrity).toBe('sha384-recorder')
    expect(added.crossOrigin).toBe('anonymous')
  })

  it.each(['/assets/pug.min.js', 'pug.min.js', '../pug.min.js?v=2'])(
    'holds it to its hash when a <base> may have led src="%s" elsewhere before this script ran',
    async src => {
      document.head.innerHTML = '<base href="https://evil.example/">'
      const { added } = await load({ src })

      expect(added.src).toContain('https://evil.example/')
      expect(added.integrity).toBe('sha384-recorder')
      expect(added.crossOrigin).toBe('anonymous')
    },
  )

  it.each(['https://cdn.example.com/pug.min.js', '//cdn.example.com/pug.min.js'])(
    'asks for no hash for src="%s", since checking one needs CORS on the CDN',
    async src => {
      const { added } = await load({ src })

      expect(added.integrity).toBeFalsy()
      expect(added.crossOrigin).toBeNull()
    },
  )

  it('is fetched with CORS when this script was, which a page can require of every script', async () => {
    const { added } = await load({ src: 'https://cdn.example.com/pug.min.js', crossorigin: 'anonymous' })

    expect(added.integrity).toBeFalsy()
    expect(added.crossOrigin).toBe('anonymous')
  })

  it("resolves to the file's global once it has run", async () => {
    const { loaded, added } = await load({ src: '/pug.min.js' })
    const recorder = { startRecording: vi.fn() }
    Object.assign(window, { __pugReplay: recorder })
    added.dispatchEvent(new Event('load'))

    await expect(loaded).resolves.toBe(recorder)
  })

  it.each([
    ['cannot be fetched', 'error', 'could not load http://localhost:3000/pug-replay.min.js'],
    ['is something else', 'load', 'http://localhost:3000/pug-replay.min.js is not the recorder'],
  ])('rejects, naming the address, when the file %s', async (_name, type, message) => {
    const { loaded, added } = await load({ src: '/pug.min.js' })
    added.dispatchEvent(new Event(type))

    await expect(loaded).rejects.toThrow(message)
  })
})
