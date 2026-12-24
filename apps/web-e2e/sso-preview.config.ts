import { defineConfig, devices } from '@playwright/test';

export default defineConfig({
  testDir: './src',
  testMatch: 'sso-preview.spec.ts',
  outputDir: './test-output/playwright/sso-preview',
  workers: 1,
  use: {
    ...devices['Desktop Chrome'],
    channel: process.env['AIAO_PLAYWRIGHT_CHANNEL'] || 'chrome',
    serviceWorkers: 'block',
    trace: 'off'
  }
});
