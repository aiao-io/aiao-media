---
id: RV-01a2c4f4d003632122c30458d35c4053
title: '同步引擎 product-sync-store 无专属单测'
project: 'aiao-media'
status: Open
severity: 'P2'
anchors: ['apps/web/src/local-data/product-sync-store.ts']
affected_projects: []
related_findings: []
found_on_branch: 'refs/heads/main'
found_view: commit
found_snapshot: '6ec7fea2e8835a225ed9760f4df754a1c5b3574b'
found_range: project
found_base: null
created: 2026-12-30
updated: 2026-12-30
pr: null
---

# RV-01a2c4f4d003632122c30458d35c4053：同步引擎 product-sync-store 无专属单测

## 问题与影响

839 行的同步引擎核心没有专属 spec：同步轮、水位推进、冲突持久化、tombstone、退避等逻辑只经 `product-workspace.spec.ts`（fake replica）、sso 相关 spec 与 e2e 间接覆盖。这是全仓测试收益最高的缺口——同步是数据正确性最敏感的区域（MEDIA-US-302），间接覆盖对回归的定位能力弱。

## 证据与根因

- `apps/web/src/local-data/product-sync-store.ts` 无同名 spec；`apps/web/src/local-data/` 下其余 store 大多有专属 spec（workspace-registry、workspace-session、image-sync 等）。
- 间接覆盖：`product-workspace.spec.ts`、`product-image-references.spec.ts`、`local-image-mvp.sso.spec.ts`、e2e `product-local.spec.mts`。

## 修复方向

补专属 spec：用 fake replica + 内存后端覆盖水位推进、冲突表写入与阻塞、tombstone 幂等、退避重试、跨账号隔离。

## 处理记录

### EV-01a2c4f583dfc2dea6e5f48db987de31：发现

- 时间：2026-12-30T11:18+08:00
- 操作：review/full
- 执行者：ai；anthropic/claude；会话 unknown
- 输入快照：6ec7fea2e8835a225ed9760f4df754a1c5b3574b
- 输出快照：6ec7fea2e8835a225ed9760f4df754a1c5b3574b
- 状态：未登记 → Open
- 结论：同步引擎核心缺少直接单测，仅间接覆盖。
- 验证：评审代理盘点 apps/web 全部 spec 文件后得出；本会话未复核（未运行测试）。
- 剩余事项：按修复方向补 spec，理想对齐 US-302 各 AC 一一对应。
