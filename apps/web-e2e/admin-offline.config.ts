import { defineConfig } from '@playwright/test';
import base from './local-first.config';

export default defineConfig({
  ...base,
  testMatch: 'admin-offline.spec.ts',
  outputDir: './test-output/playwright/admin-offline',
  timeout: 90_000,
  expect: { timeout: 15_000 },
  use: { ...base.use, baseURL: 'http://127.0.0.1:4396' },
  webServer: {
    command: 'node apps/web-e2e/scripts/admin-offline-server.mjs',
    url: 'http://127.0.0.1:4396',
    cwd: new URL('../../', import.meta.url).pathname,
    reuseExistingServer: false,
    gracefulShutdown: { signal: 'SIGTERM', timeout: 5000 }
  }
});
