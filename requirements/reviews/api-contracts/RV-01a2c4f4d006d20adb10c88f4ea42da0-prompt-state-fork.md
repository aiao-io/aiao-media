---
id: RV-01a2c4f4d006d20adb10c88f4ea42da0
title: 'web 内分叉复制 prompt-state.ts，契约更新不会传导'
project: 'api-contracts'
status: Open
severity: 'P2'
anchors: ['apps/web/src/app/prompts/prompt-state.ts']
affected_projects: [aiao-media]
related_findings:
  [RV-01a2c4f4d0054f471dcffabb431b056d, RV-01a2c4f4d007a4630eb45bf9f039c0af, RV-01a2c4f4d0085329d994411a8f198e5e]
found_on_branch: 'refs/heads/main'
found_view: commit
found_snapshot: '6ec7fea2e8835a225ed9760f4df754a1c5b3574b'
found_range: project
found_base: null
created: 2026-12-30
updated: 2026-12-30
pr: null
---

# RV-01a2c4f4d006d20adb10c88f4ea42da0：web 内分叉复制 prompt-state.ts，契约更新不会传导

## 问题与影响

`apps/web/src/app/prompts/prompt-state.ts` 与 `packages/api-contracts/src/prompt-state.ts` 同构分叉：web 版 `plainPrompt` 多约 900 行折叠逻辑，其余（含 `serializePrompt`）逐字相同，且 web 版零 import。契约包更新（如校验规则、2000 字语义）不会传到 web——MEDIA-US-102 的关键校验逻辑存在两份。违反 AGENTS.md「跨应用复用的领域模型和 API 契约进 packages」。

## 证据与根因

- `apps/web/src/app/prompts/prompt-state.ts` 无 `@aiao-media/api-contracts` import（本会话 grep 零命中）。
- 5 个 web 文件 import 的是本地副本（local-image-mvp.ts、product-sync-store.ts 等）。
- 两文件 121 行结构相同，差异仅在 `plainPrompt` 折叠逻辑。

## 修复方向

web 改为 `import { serializePrompt, plainPrompt } from '@aiao-media/api-contracts'`；折叠逻辑下沉到包内或作为显式扩展（组合而非复制）。迁移时以 `prompt-state.spec.ts` 与 prompt 相关 e2e 回归。

## 处理记录

### EV-01a2c4f583e2343f45d276af2036b1c4：发现

- 时间：2026-12-30T11:18+08:00
- 操作：review/full
- 执行者：ai；anthropic/claude；会话 unknown
- 输入快照：6ec7fea2e8835a225ed9760f4df754a1c5b3574b
- 输出快照：6ec7fea2e8835a225ed9760f4df754a1c5b3574b
- 状态：未登记 → Open
- 结论：web 内存在契约包 prompt-state 的分叉副本，无 import 关系。
- 验证：实际执行 `grep -n '@aiao-media/api-contracts' apps/web/src/app/prompts/prompt-state.ts` 零命中；两文件差异经评审代理 diff 核对。
- 剩余事项：合并后确认折叠逻辑的归属与两处单测合并。
