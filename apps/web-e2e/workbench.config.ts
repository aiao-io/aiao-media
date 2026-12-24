import { defineConfig, devices } from '@playwright/test';

/** 工作台的浏览器验收。站点由 scripts/workbench-acceptance.mjs 准备，不能直接用 playwright 跑。 */
export default defineConfig({
  testDir: './src',
  testMatch: 'workbench-*.spec.mts',
  outputDir: './test-output/playwright/workbench',
  // 每条用例都是新浏览器：第一次进工作台要在本机建库、取回主干，CI 上要几十秒
  timeout: 180_000,
  expect: { timeout: 15_000 },
  // 用例共用一套站点和同一条主干，只能依次跑
  workers: 1,
  reporter: 'line',
  use: {
    ...devices['Desktop Chrome'],
    channel: process.env['AIAO_PLAYWRIGHT_CHANNEL'] || 'chrome',
    locale: 'zh-CN',
    timezoneId: 'Asia/Shanghai',
    actionTimeout: 20_000,
    navigationTimeout: 30_000,
    // 账号和密钥每次随机生成，跑完随环境一起销毁
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
    video: 'off'
  }
});
