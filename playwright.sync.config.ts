import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: './tests/e2e-sync',
  fullyParallel: false,
  workers: 1,
  timeout: 60_000,
  expect: { timeout: 15_000 },
  use: {
    baseURL: 'http://127.0.0.1:5181',
    headless: true,
    channel: 'chromium',
    trace: 'retain-on-failure',
    ...(process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH ? {
      launchOptions: { executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH },
    } : {}),
  },
  webServer: {
    command: 'node node_modules/next/dist/bin/next dev --webpack --hostname 127.0.0.1 --port 5181',
    url: 'http://127.0.0.1:5181/demo/login',
    reuseExistingServer: false,
    timeout: 120_000,
  },
  projects: [
    { name: 'http', testMatch: '**/sync-api.spec.ts' },
    { name: 'browser', testMatch: '**/sync-browser.spec.ts' },
  ],
  reporter: 'list',
});
