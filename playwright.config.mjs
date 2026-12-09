// Browser tests for the Context pane (e2e/*.spec.mjs): `npm run test:e2e`.
// They drive the shipped UI against the real sidecar and parser over sample
// transcripts (see e2e/server.mjs). Uses the Google Chrome already installed
// on the machine (GitHub's Ubuntu runners have it), so nothing is downloaded;
// set PW_CHANNEL=chromium after `npx playwright install chromium` to use
// Playwright's own build instead.
import { defineConfig } from '@playwright/test';

const CI = Boolean(process.env.CI);

export default defineConfig({
  testDir: 'e2e',
  testMatch: '*.spec.mjs',
  outputDir: 'e2e/.results',
  fullyParallel: true,
  forbidOnly: CI,
  retries: CI ? 1 : 0,
  reporter: CI ? [['list'], ['html', { outputFolder: 'e2e/.report', open: 'never' }]] : 'list',
  timeout: 20_000,
  expect: { timeout: 5_000 },
  use: {
    channel: process.env.PW_CHANNEL || 'chrome',
    headless: true,
    // The pane is a side panel: this is its usual width in Antigravity.
    viewport: { width: 380, height: 900 },
    colorScheme: 'light',
    locale: 'en-US',
    timezoneId: 'UTC',
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
  },
});
