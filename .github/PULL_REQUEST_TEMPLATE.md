<!-- 仓库三种合并方式都开着，落到 main 的说明可能来自 PR 标题，也可能来自 PR 里的任何一条提交：两者都必须是 `type(scope): subject`（冒号后一个半角空格；可用的 type / scope 见 scripts/commit-convention.mjs），`pr-title` 检查会校验，改标题后也会重跑。 -->

## Summary

<!-- 改了什么、解决什么问题。 -->

## Related Stories

<!-- 关联的需求故事与 issue，例如 `Refs: MEDIA-US-102`。故事编号不是 issue 编号，不要写 `Closes #MEDIA-US-...`。 -->

## Change type

- [ ] 🐛 Bug fix
- [ ] ✨ New feature
- [ ] 💥 Breaking change（数据格式、备份、同步协议、Supabase 迁移或部署配置不兼容）
- [ ] 📖 Documentation / requirements
- [ ] 🧹 Refactor / build / CI

## Checklist

- [ ] 先写失败的测试，再写实现（TDD）；没有靠加超时、重试或兜底让测试变绿。
- [ ] `pnpm nx run-many -t lint typecheck test build` 通过（TypeScript strict、ESLint 零警告）。
- [ ] 改了需求或故事状态：`pnpm nx run aiao-media:requirements-check` 通过，派生视图已同步。
- [ ] 动了浏览器行为：跑过相关 e2e（如 `aiao-media-e2e:e2e`、`offline-update-e2e`、`multimodal-e2e`）。
- [ ] 动了 Supabase 迁移、同步或积分：跑过本地栈的 `product-test` / `product-e2e` / `supabase-test` 等，或说明为什么不需要。
- [ ] 动了桌面壳：`aiao-media-desktop:desktop-format-check` / `desktop-check` / `desktop-test` 通过。
- [ ] 升级了 `@aiao/*`：`aiao-rxdb-tauri` tag、`docker/sql`、`requirements/external` 已同步（`node scripts/ci/rxdb-version.mjs --verify-tag`）。
- [ ] 不能在 CI 验证的部分（真机、正式环境、真实供应商）写明了验证方式或待验项。

## Breaking change details

<!-- 若是不兼容变更，写清影响面、升级步骤（含已有站点要执行的 SQL）与回退方式。 -->
