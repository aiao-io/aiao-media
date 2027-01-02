---
id: RV-01a2c4f4d007a4630eb45bf9f039c0af
title: 'studio-draft.ts 在 web 内逐字节复制契约包文件'
project: 'api-contracts'
status: Open
severity: 'P2'
anchors: ['apps/web/src/local-data/studio-draft.ts']
affected_projects: [aiao-media]
related_findings:
  [RV-01a2c4f4d0054f471dcffabb431b056d, RV-01a2c4f4d006d20adb10c88f4ea42da0, RV-01a2c4f4d0085329d994411a8f198e5e]
found_on_branch: 'refs/heads/main'
found_view: commit
found_snapshot: '6ec7fea2e8835a225ed9760f4df754a1c5b3574b'
found_range: project
found_base: null
created: 2026-12-30
updated: 2026-12-30
pr: null
---

# RV-01a2c4f4d007a4630eb45bf9f039c0af：studio-draft.ts 在 web 内逐字节复制契约包文件

## 问题与影响

`apps/web/src/local-data/studio-draft.ts`（158 行）与 `packages/api-contracts/src/studio-draft.ts` 逐字节相同，且 web 文件零 import。草稿结构的任何演进要改两份，契约更新不传导；与「契约进 packages」的红线冲突。

## 证据与根因

- 本会话实际执行 `diff -q apps/web/src/local-data/studio-draft.ts packages/api-contracts/src/studio-draft.ts`：无差异输出（文件相同）。
- web 文件无 `@aiao-media/api-contracts` import。

## 修复方向

web 改为 re-export（`export * from '@aiao-media/api-contracts/studio-draft'` 或直接改各使用点 import 包内路径），删除本地副本。

## 处理记录

### EV-01a2c4f583e3ba74a11ada30395b54a3：发现

- 时间：2026-12-30T11:18+08:00
- 操作：review/full
- 执行者：ai；anthropic/claude；会话 unknown
- 输入快照：6ec7fea2e8835a225ed9760f4df754a1c5b3574b
- 输出快照：6ec7fea2e8835a225ed9760f4df754a1c5b3574b
- 状态：未登记 → Open
- 结论：web 本地副本与契约包逐字节相同，无 import。
- 验证：实际执行 `diff -q` 确认两文件相同。
- 剩余事项：替换为 re-export 后跑草稿相关单测与 e2e 回归。
