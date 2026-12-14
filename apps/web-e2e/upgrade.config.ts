import { defineConfig } from '@playwright/test';
import base from './local-first.config';

export default defineConfig({
  ...base,
  testMatch: 'upgrade.spec.ts',
  outputDir: './test-output/playwright/upgrade',
  use: { ...base.use, serviceWorkers: 'block' }
});
