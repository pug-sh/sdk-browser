import { type BrowserContext, expect, type Page, test } from '@playwright/test'

// Two-tab tests for the stored identify(): two real tabs of one browser context share localStorage and
// its storage events, as two tabs of a site do. Never one tab faked twice.

const PROJECT = 'tabs'
const KEPT = `__pug_${PROJECT}_kept_identify__`
const TABS = `__pug_${PROJECT}_tabs__`
const served = (name: string) => ({ name, minor: 1, status: 'PACKAGE_STATUS_SERVED' })
const SERVES_ALL = { packages: [served('sdk.events.v1'), served('sdk.profiles.v1')] }
const HOLDS_IDENTIFY = { packages: [served('sdk.events.v1')] }

interface Pug {
  init(projectId: string, options: Record<string, unknown>): void
  identify(externalId: string): Promise<void>
}

/**
 * The fake server, on the page's own origin so nothing crosses CORS. It answers CheckCompatibility with
 * `hello`, takes every batch, and records each Identify from either tab, answering once `release` runs.
 * Routes are on the context, so both tabs reach one server and one count.
 */
const fakeServer = async (context: BrowserContext) => {
  const gate = () => {
    let open = () => {}
    const opened = new Promise<void>(resolve => (open = resolve))
    return { opened, open }
  }
  let identifyGate = { opened: Promise.resolve(), open: () => {} }
  let helloGate = { opened: Promise.resolve(), open: () => {} }
  const server = {
    hello: SERVES_ALL as object,
    identifies: [] as string[],
    holdIdentify: () => {
      identifyGate = gate()
    },
    releaseIdentify: () => identifyGate.open(),
    holdHello: () => {
      helloGate = gate()
    },
    releaseHello: () => helloGate.open(),
  }
  await context.route('**/public.protocol.v1.ProtocolService/CheckCompatibility**', async route => {
    await helloGate.opened
    await route
      .fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(server.hello) })
      .catch(() => {})
  })
  await context.route('**/sdk.events.v1.EventsService/BatchCreate', route =>
    route.fulfill({ status: 200, contentType: 'application/proto', body: Buffer.alloc(0) }),
  )
  await context.route('**/sdk.profiles.v1.ProfilesSDKService/Identify', async route => {
    // The body as text: enough to find an external id, or the `anon-` prefix of an anonymous id.
    server.identifies.push(route.request().postDataBuffer()?.toString('latin1') ?? '')
    await identifyGate.opened
    // A tab closed mid-send leaves nobody to answer.
    await route.fulfill({ status: 200, contentType: 'application/proto', body: Buffer.alloc(0) }).catch(() => {})
  })
  return server
}

const openTab = async (context: BrowserContext, unlisted = false): Promise<Page> => {
  const page = await context.newPage()
  if (unlisted) {
    // Its registry entry never lands, as when another tab's write at the same moment overwrote it.
    await page.addInitScript(key => {
      const setItem = Storage.prototype.setItem
      Storage.prototype.setItem = function (this: Storage, name: string, value: string) {
        if (name !== key) {
          setItem.call(this, name, value)
        }
      }
    }, TABS)
  }
  await page.goto('/page.html')
  await page.evaluate(project => {
    const pug = (window as unknown as { pug: Pug }).pug
    pug.init(project, { apiKey: 'key', endpoint: location.origin, autoCapture: false, trackingConsent: 'granted' })
  }, PROJECT)
  return page
}

const identify = (page: Page, externalId: string) =>
  page.evaluate(id => (window as unknown as { pug: Pug }).pug.identify(id), externalId)

const stored = (page: Page) => page.evaluate(key => localStorage.getItem(key), KEPT)

/** A call an earlier page made under anon-old and left, by a tab that is gone. */
const seedGoneTabCall = async (context: BrowserContext) => {
  const page = await context.newPage()
  await page.goto('/page.html')
  const value = {
    format: 1,
    calls: [{ id: 'seeded', externalId: 'user-1', traits: {}, anonymousId: 'anon-old', tab: 'gone' }],
  }
  await page.evaluate(([key, raw]) => localStorage.setItem(key, raw), [KEPT, JSON.stringify(value)])
  await page.close()
}

// Long enough for a claim's settle window, a send and its answer.
const settled = (page: Page) => page.waitForTimeout(600)

// Two tabs load at once and both find the gone tab's call: each claims it, and once the settle window has
// shown whose claim came last, only that tab sends it. Held, Hello answers after the window; answered at
// once, as a cached answer is, it is there before the window ends.
for (const helloAt of ['held', 'answered at once'] as const) {
  test(`one tab sends a restored identify, with Hello ${helloAt}`, async ({ context }) => {
    const server = await fakeServer(context)
    await seedGoneTabCall(context)
    if (helloAt === 'held') {
      server.holdHello()
    }

    const [a] = await Promise.all([openTab(context), openTab(context)])
    await settled(a)
    server.releaseHello()
    await settled(a)

    expect(server.identifies.filter(body => body.includes('user-1'))).toHaveLength(1)
    expect(await stored(a)).toBeNull()
  })
}

test('a landing in one tab reaches the other before it sends under the same id', async ({ context }) => {
  const server = await fakeServer(context)
  const [a, b] = await Promise.all([openTab(context), openTab(context)])

  await identify(a, 'user-1')
  await settled(a)
  await identify(b, 'user-2')
  await settled(b)

  expect(server.identifies).toHaveLength(2)
  expect(server.identifies[0]).toContain('anon-')
  // user-1 landed under the tabs' shared anonymous id, so user-2 goes without it.
  expect(server.identifies[1]).toContain('user-2')
  expect(server.identifies[1]).not.toContain('anon-')
})

test('a tab closed mid-send hands over without a duplicate', async ({ context }) => {
  const server = await fakeServer(context)
  server.holdIdentify()
  const a = await openTab(context)
  // Its evaluate ends with the tab, which this test closes.
  identify(a, 'user-1').catch(() => {})
  await expect.poll(() => server.identifies.length).toBe(1)

  await a.close()
  const b = await openTab(context)
  await settled(b)
  server.releaseIdentify()
  await settled(b)

  expect(server.identifies).toHaveLength(1)
  expect(await stored(b)).toBeNull()
})

test('a claim stolen from a stale tab goes once', async ({ context }) => {
  const server = await fakeServer(context)
  server.hello = HOLDS_IDENTIFY
  const a = await openTab(context)
  await identify(a, 'user-1')
  // Tab a crashed long ago, as far as its registry entry tells: its call is another tab's to take.
  await a.evaluate(key => {
    const tabs = JSON.parse(localStorage.getItem(key) ?? '{}') as Record<string, number>
    for (const id of Object.keys(tabs)) {
      tabs[id] = Date.now() - 31 * 60 * 1000
    }
    localStorage.setItem(key, JSON.stringify(tabs))
  }, TABS)

  server.hello = SERVES_ALL
  const b = await openTab(context)
  await settled(b)

  expect(server.identifies.filter(body => body.includes('user-1'))).toHaveLength(1)
  expect(await stored(b)).toBeNull()
})

test('the latest in one tab waits for the restored call in another', async ({ context }) => {
  const server = await fakeServer(context)
  await seedGoneTabCall(context)
  server.holdIdentify()
  const b = await openTab(context)
  await expect.poll(() => server.identifies.length).toBe(1)

  const a = await openTab(context)
  identify(a, 'user-2').catch(() => {})
  await settled(a)
  expect(server.identifies).toHaveLength(1)

  server.releaseIdentify()
  await settled(b)

  expect(server.identifies).toHaveLength(2)
  expect(server.identifies[0]).toContain('user-1')
  expect(server.identifies[1]).toContain('user-2')
})

// A tab whose registry entry was lost looks gone to the others, and one claims the call it has out from a
// read made before its sent mark. The owner claims it back inside the claim's window, so a send slower
// than the window still goes once. Three rounds, since the stale read comes in most rounds, not all.
test('a send slower than the claim window goes once from a tab another took for gone', async ({ browser }) => {
  for (let round = 0; round < 3; round++) {
    const context = await browser.newContext({ baseURL: test.info().project.use.baseURL })
    try {
      const server = await fakeServer(context)
      const a = await openTab(context, true)
      await openTab(context)
      server.holdIdentify()

      const identifying = identify(a, 'user-1')
      await a.waitForTimeout(400)
      server.releaseIdentify()
      await identifying
      await settled(a)

      expect(server.identifies.filter(body => body.includes('user-1'))).toHaveLength(1)
      expect(await stored(a)).toBeNull()
    } finally {
      await context.close()
    }
  }
})
