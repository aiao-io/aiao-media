import { defineConfig } from '@playwright/test';
import base from './supabase-local.config';
export default defineConfig({
  ...base,
  testMatch: 'product-local.spec.mts',
  outputDir: './test-output/playwright/product',
  timeout: 120000
});
