import { defineConfig } from '@playwright/test';

/**
 * The dashboard, in a real browser, against the built server with real
 * clients (the CLI from its npm tarball, its hooks and daemons). One worker:
 * the tests share one room and follow one story.
 */
export default defineConfig({
  testDir: 'dashboard',
  timeout: 120_000,
  expect: { timeout: 20_000 },
  workers: 1,
  fullyParallel: false,
  retries: 0,
  reporter: process.env.CI ? [['github'], ['list']] : 'list',
  outputDir: '.results/playwright',
  use: {
    colorScheme: 'dark',
    viewport: { width: 1280, height: 800 },
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
  },
});
