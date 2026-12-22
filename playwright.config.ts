import { defineConfig, devices } from '@playwright/test'

const chromiumExecutable = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH
// Another deployment to test. It has no side servers with tight limits, and its store is out of reach.
const deployment = process.env.NYANBIN_E2E_URL
const pages = ['web/**/*.spec.ts', 'cross/**/*.spec.ts']

export default defineConfig({
  testDir: './test',
  outputDir: './test-results',
  fullyParallel: true,
  forbidOnly: Boolean(process.env.CI),
  retries: process.env.CI ? 2 : 0,
  workers: process.env.CI ? 2 : undefined,
  timeout: 45_000,
  expect: { timeout: 10_000 },
  reporter: process.env.CI
    ? [['line'], ['html', { outputFolder: 'playwright-report', open: 'never' }]]
    : 'list',
  use: {
    baseURL: deployment ?? 'http://127.0.0.1:3000',
    actionTimeout: 15_000,
    navigationTimeout: 30_000,
    // A click can miss while the page still scrolls smoothly.
    contextOptions: { reducedMotion: 'reduce' },
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
    video: 'retain-on-failure',
  },
  webServer: deployment
    ? undefined
    : {
        command: 'pnpm run docker:up',
        url: 'http://127.0.0.1:3000/api/ready',
        reuseExistingServer: process.env.PLAYWRIGHT_REUSE_SERVER === '1' || !process.env.CI,
        timeout: 420_000,
        stdout: 'pipe',
        stderr: 'pipe',
      },
  projects: [
    // These specs open no page, so once is enough.
    {
      name: 'node',
      testIgnore: pages,
    },
    {
      name: 'chromium',
      testMatch: pages,
      use: {
        ...devices['Desktop Chrome'],
        ...(chromiumExecutable ? { launchOptions: { executablePath: chromiumExecutable } } : {}),
      },
    },
    { name: 'firefox', testMatch: pages, use: { ...devices['Desktop Firefox'] } },
    { name: 'webkit', testMatch: pages, use: { ...devices['Desktop Safari'] } },
  ],
})
