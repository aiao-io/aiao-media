import { defineConfig } from '@playwright/test';
import base from './local-first.config';

export default defineConfig({
  ...base,
  // 开发时单独跑作品库套件（独立端口，可与 4398 上的 local-first 并行）；CI 里同一套件由 local-first-e2e 覆盖。
  // 作品库用例会先生成作品，Worker 必须带与 base 相同的供应商 fixture。
  testMatch: 'library.spec.ts',
  outputDir: './test-output/playwright/library',
  use: { ...base.use, baseURL: 'http://127.0.0.1:4407' },
  webServer: {
    command:
      'pnpm --dir apps/api exec wrangler dev --config wrangler.json --env local-first --env-file "$(pwd)/apps/web-e2e/fixture.env" --local --port 4407 --show-interactive-dev-session false',
    env: { CLOUDFLARE_INCLUDE_PROCESS_ENV: 'false' },
    url: 'http://127.0.0.1:4407',
    cwd: new URL('../../', import.meta.url).pathname,
    reuseExistingServer: false,
    gracefulShutdown: { signal: 'SIGTERM', timeout: 5000 },
    timeout: 30000
  }
});
