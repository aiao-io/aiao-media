import { defineConfig, devices } from '@playwright/test';

const mode =
  process.env['AIAO_FIXTURE_BACKEND_RX'] === '1' ? 'backend-rx'
  : process.env['AIAO_FIXTURE_SYNC_MANAGEMENT'] === '1' ? 'sync-management'
  : 'acceptance';

export default defineConfig({
  testDir: './src',
  // 失败现场留在仓库的 test-output 下（CI 失败时上传），不放进跑完即删的临时栈目录。
  outputDir: `./test-output/playwright/capability-${mode}`,
  projects:
    process.env['AIAO_FIXTURE_BACKEND_RX'] === '1' ? [{ name: 'backend-rx', testMatch: 'backend-rx-supabase.spec.mts' }]
    : process.env['AIAO_FIXTURE_SYNC_MANAGEMENT'] === '1' ?
      [
        {
          name: 'sync-management',
          testMatch: 'product-local.spec.mts',
          grep: /同步管理|真实登录不绑定|两台独立设备通过原生 AiaoRx|离线多次编辑与重开可推送/
        }
      ]
    : [
        { name: 'catalog-preview', testMatch: 'product-local.spec.mts', grep: /目录预览/ },
        { name: 'admin-boundary', testMatch: 'product-local.spec.mts', grep: /后台直连与兼容/ },
        { name: 'billing', testMatch: 'billing-supabase.spec.mts' },
        { name: 'capability', testMatch: 'capability-supabase.spec.mts', dependencies: ['catalog-preview'] },
        { name: 'image-generation', testMatch: 'image-generation-supabase.spec.mts', dependencies: ['capability'] }
      ],
  timeout: 120000,
  workers: 1,
  reporter: 'line',
  use: {
    ...devices['Desktop Chrome'],
    channel: process.env['AIAO_PLAYWRIGHT_CHANNEL'] || 'chrome',
    baseURL: process.env['AIAO_FIXTURE_ORIGIN'],
    actionTimeout: 15000,
    navigationTimeout: 20000,
    serviceWorkers: 'block',
    permissions: ['clipboard-read', 'clipboard-write'],
    // 隔离栈的账号与密钥每次随机生成、跑完随栈销毁，trace 里没有长期有效的凭据。
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
    video: 'off'
  }
});
