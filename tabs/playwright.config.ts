import { defineConfig } from '@playwright/test'

// Two tabs of one browser context share localStorage and its storage events, as two tabs of a site do.
export default defineConfig({
  testDir: '.',
  testMatch: 'tabs.ts',
  forbidOnly: true,
  fullyParallel: false,
  workers: 1,
  retries: 0,
  timeout: 60_000,
  reporter: 'list',
  use: {
    browserName: 'chromium',
    headless: true,
    baseURL: 'http://localhost:8081',
  },
  webServer: {
    command: 'node serve.mjs',
    url: 'http://localhost:8081/page.html',
    reuseExistingServer: false,
  },
})
