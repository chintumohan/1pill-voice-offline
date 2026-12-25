import path from 'node:path';
import { defineConfig } from '@playwright/test';

process.env.PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD = '1';

export default defineConfig({
  testDir: path.join(__dirname, 'tests'),
  timeout: 60_000,
  expect: {
    timeout: 10_000,
  },
  fullyParallel: false,
  workers: 1,
  retries: 0,
  forbidOnly: !!process.env.CI,
  reporter: [
    ['list'],
    ['html', { open: 'never', outputFolder: path.join(__dirname, 'playwright-report') }],
  ],
  outputDir: path.join(__dirname, 'test-results'),
  use: {
    channel: 'chrome',
    headless: process.env.ONEPILL_PW_HEADLESS !== '0',
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
    video: 'off',
  },
  projects: [
    {
      name: 'tier1',
      testMatch: /tier1-features\.spec\.ts/,
    },
    {
      name: 'tier2',
      testMatch: /tier2-boundaries\.spec\.ts/,
    },
    {
      name: 'tier3',
      testMatch: /tier3-combinations\.spec\.ts/,
    },
    {
      name: 'tier4',
      testMatch: /tier4-scenarios\.spec\.ts/,
    },
    {
      name: 'tier5',
      testMatch: /tier5-adversarial\.spec\.ts/,
    },
    {
      name: 'stock-import',
      testMatch: /stock-import\.spec\.ts/,
    },
    {
      name: 'voice-pos',
      testMatch: /voice-pos\.spec\.ts/,
    },
  ],
});
