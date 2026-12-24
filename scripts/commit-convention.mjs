/**
 * scripts/commit-convention.mjs
 *
 * 提交 / PR 标题的 type 与 scope 清单，由 scripts/commit-lint.mjs 校验。
 * 从 aiao-io/rxdb 的 scripts/commitizen.mjs 裁剪而来：scope 换成本仓库的 Nx 项目与目录，
 * 不再带 rxdb 的包名；type 用 Conventional Commits 的常用集合加 rxdb 的 `cleanup`。
 */

// prettier-ignore
const scopes = [
  { value: 'media',         name: 'media:          跨应用的产品级变更' },
  { value: 'web',           name: 'web:            apps/web（aiao-media）' },
  { value: 'admin',         name: 'admin:          apps/admin（aiao-media-admin）' },
  { value: 'api',           name: 'api:            apps/api（aiao-media-api）' },
  { value: 'workbench',     name: 'workbench:      apps/workbench（管理端的命令服务）' },
  { value: 'desktop',       name: 'desktop:        apps/desktop（aiao-media-desktop，Tauri）' },
  { value: 'web-e2e',       name: 'web-e2e:        apps/web-e2e（aiao-media-e2e）' },
  { value: 'api-contracts', name: 'api-contracts:  packages/api-contracts' },
  { value: 'domain',        name: 'domain:         packages/domain' },
  { value: 'supabase',      name: 'supabase:       infra/supabase 与 docker/sql' },
  { value: 'deploy',        name: 'deploy:         deploy/（Cloudflare、自托管）' },
  { value: 'requirements',  name: 'requirements:   requirements/' },
  { value: 'ci',            name: 'ci:             .github/ 与 scripts/ci' },
  { value: 'deps',          name: 'deps:           依赖升级' },
  { value: 'release',       name: 'release:        发版' }
];

// prettier-ignore
const types = [
  { value: 'feat',     name: 'feat:     ✨ 新功能' },
  { value: 'fix',      name: 'fix:      🐛 修复错误' },
  { value: 'docs',     name: 'docs:     📖 修改文档' },
  { value: 'style',    name: 'style:    🎨 格式（不影响行为）' },
  { value: 'refactor', name: 'refactor: ♻️ 重构（不是 feat，不是 fix）' },
  { value: 'perf',     name: 'perf:     ⚡ 性能' },
  { value: 'test',     name: 'test:     ✅ 测试' },
  { value: 'build',    name: 'build:    📦 构建与依赖工具' },
  { value: 'ci',       name: 'ci:       🤖 CI 配置' },
  { value: 'cleanup',  name: 'cleanup:  🧹 代码清理（源码内、非 feat / fix）' },
  { value: 'chore',    name: 'chore:    🔨 杂活（其他非源码改动）' }
];

/** commit-lint 读取的 type / scope 清单。 */
export const commitConvention = { types, scopes };
