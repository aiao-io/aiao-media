---
id: RV-01a2c4f4d0054f471dcffabb431b056d
title: 'API 契约三套手写定义并存，漂移已发生'
project: 'api-contracts'
status: Open
severity: 'P1'
anchors: ['apps/api/src/openapi.ts#InstallationStatusSchema']
affected_projects: [aiao-media-api, aiao-media]
related_findings:
  [RV-01a2c4f4d006d20adb10c88f4ea42da0, RV-01a2c4f4d007a4630eb45bf9f039c0af, RV-01a2c4f4d0085329d994411a8f198e5e]
found_on_branch: 'refs/heads/main'
found_view: commit
found_snapshot: '6ec7fea2e8835a225ed9760f4df754a1c5b3574b'
found_range: project
found_base: null
created: 2026-12-30
updated: 2026-12-30
pr: null
---

# RV-01a2c4f4d0054f471dcffabb431b056d：API 契约三套手写定义并存，漂移已发生

## 问题与影响

契约包不是单一来源：同一契约存在三份手工维护的定义——`packages/api-contracts` 手写 interface（`contracts/generation-jobs.ts` 等）、手写校验器（`generation-validation.ts`，851 行）、以及 `apps/api/src/openapi.ts` 手写的第三份 zod schema（仅文档用途）。漂移已实际发生（见证据）。影响：契约文档与实际行为偏离、新增字段需同步三处、校验逻辑与类型可能不一致。定为 P1 是因为这是仓库「跨应用复用契约进 packages」红线的结构性债，且漂移有实证。

## 证据与根因

- `packages/api-contracts/src/contracts/installation.ts:12`：`InstallationStatus` 含 `business?: true`。
- `apps/api/src/openapi.ts:16-27`：手写 `InstallationStatusSchema`（initialized/managed/bootstrapRequired/auth），**缺 `business` 字段**——本会话实际执行 sed 确认。
- 同一请求路径的实际校验不在 OpenAPI 层，而是 handler 内手工校验（`local-first-worker.ts:98-99` 注明 OpenAPI 仅文档用途）。

## 修复方向

收敛为单一来源：zod/valibot schema 定义于 `api-contracts`，类型由 schema 派生、OpenAPI 由 schema 生成、校验器自动导出；至少先消灭手写 OpenAPI 层，并补一条「契约 schema 变更时 OpenAPI 同步」的测试或生成检查。

## 处理记录

### EV-01a2c4f583e1f4c7afa3a2ea806d2b48：发现

- 时间：2026-12-30T11:18+08:00
- 操作：review/full
- 执行者：ai；anthropic/claude；会话 unknown
- 输入快照：6ec7fea2e8835a225ed9760f4df754a1c5b3574b
- 输出快照：6ec7fea2e8835a225ed9760f4df754a1c5b3574b
- 状态：未登记 → Open
- 结论：三份手写定义并存，OpenAPI 与契约的字段漂移已实证。
- 验证：实际执行 `sed -n '10,30p' apps/api/src/openapi.ts` 确认 schema 缺 business；契约字段经评审代理核对。
- 剩余事项：定迁移方案（schema 单一来源）后排期；迁移前新字段改动须同步三处。
