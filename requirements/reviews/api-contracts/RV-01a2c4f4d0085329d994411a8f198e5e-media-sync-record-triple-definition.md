---
id: RV-01a2c4f4d0085329d994411a8f198e5e
title: 'MediaSyncRecord 实体与 kind 枚举三处重复定义'
project: 'api-contracts'
status: Open
severity: 'P2'
anchors: ['packages/domain/src/media-sync-record.ts']
affected_projects: [aiao-media, domain]
related_findings:
  [RV-01a2c4f4d0054f471dcffabb431b056d, RV-01a2c4f4d006d20adb10c88f4ea42da0, RV-01a2c4f4d007a4630eb45bf9f039c0af]
found_on_branch: 'refs/heads/main'
found_view: commit
found_snapshot: '6ec7fea2e8835a225ed9760f4df754a1c5b3574b'
found_range: project
found_base: null
created: 2026-12-30
updated: 2026-12-30
pr: null
---

# RV-01a2c4f4d0085329d994411a8f198e5e：MediaSyncRecord 实体与 kind 枚举三处重复定义

## 问题与影响

同一张同步表 `media_sync_records`（public 命名空间）的实体在三处定义：domain 包声明为「与 Supabase 表一一对应的共享同步实体」但 web 不采用，web 在 `product-sync-store.ts` 重声明同名同表实体（索引名不同：`media_record_workspace` vs `workspace_kind_source`）；kind 三值 `draft/provider/work` 又在 domain 与契约包各定义一次。影响：索引差异可能造成两处对表结构的理解不一致（迁移若按其一调整，另一处静默漂移）；同步域两套形状并存。

## 证据与根因

- `packages/domain/src/media-sync-record.ts:7-31`：共享实体声明；`:3` `MEDIA_SYNC_RECORD_KINDS`。
- `apps/web/src/local-data/product-sync-store.ts:57-77`：本地重声明同名同表实体，kind 用本地 `ProductRecordKind`。
- `packages/api-contracts/src/contracts/product-data.d.mts:6`：`ProductRecordKind` 再定义。

## 修复方向

web 删除本地 Record 声明，import domain 实体（索引名差异以迁移实际为准核对统一）；kind 类型单一来源。迁移后以同步相关 spec 与 e2e 回归。

## 处理记录

### EV-01a2c4f583e47992a0228fab6ba9b7c6：发现

- 时间：2026-12-30T11:18+08:00
- 操作：review/full
- 执行者：ai；anthropic/claude；会话 unknown
- 输入快照：6ec7fea2e8835a225ed9760f4df754a1c5b3574b
- 输出快照：6ec7fea2e8835a225ed9760f4df754a1c5b3574b
- 状态：未登记 → Open
- 结论：同步表实体与 kind 枚举三处定义，索引名不一致。
- 验证：评审代理三方 file:line 核对；本会话未复核（未执行迁移对比）。
- 剩余事项：核对数据库实际索引后统一实体定义。
