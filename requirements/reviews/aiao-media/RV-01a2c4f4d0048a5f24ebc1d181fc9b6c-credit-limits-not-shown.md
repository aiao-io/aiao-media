---
id: RV-01a2c4f4d0048a5f24ebc1d181fc9b6c
title: 'US-212 AC11：API 已返回并发上限但用户端无任何呈现'
project: 'aiao-media'
status: Open
severity: 'P2'
anchors: ['apps/web/src/app/product-client.ts#credits']
affected_projects: [aiao-media-api]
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

# RV-01a2c4f4d0048a5f24ebc1d181fc9b6c：US-212 AC11：API 已返回并发上限但用户端无任何呈现

## 问题与影响

MEDIA-US-212 AC11「普通用户能读到自己的上限」：服务端已实现（`/api/credits` 返回 `limits.concurrentImages`），但 web/admin 全端无任何消费——用户读不到自己的上限。故事未把该 UI 明确划给其他故事（US-117 只认领「按原因显示」），形成「文档与代码之间的悬空 AC」。

## 证据与根因

- `apps/api/src/credits-api.ts:65-67`：可读上限时附上 `limits.concurrentImages`。
- `apps/web/src/app/product-client.ts:72`：`credits()` 以 `CreditSnapshot` 类型化返回值，丢弃 `limits` 字段。
- 本会话实际执行 `grep -rn concurrentImages apps/web/src apps/admin/src`：零命中。

## 修复方向

二选一并记录决策：在需求中把读上限 UI 划给明确的故事（如 US-117），或在用户端积分面板补展示（如「本账号同时生成上限 N」）。修复后补 AC11 对应的验收证据。

## 处理记录

### EV-01a2c4f583e00adb8321020b00f54e6f：发现

- 时间：2026-12-30T11:18+08:00
- 操作：review/full
- 执行者：ai；anthropic/claude；会话 unknown
- 输入快照：6ec7fea2e8835a225ed9760f4df754a1c5b3574b
- 输出快照：6ec7fea2e8835a225ed9760f4df754a1c5b3574b
- 状态：未登记 → Open
- 结论：AC11 服务端满足、用户端缺失，且需求未明确 UI 归属。
- 验证：实际执行 `grep -rn concurrentImages apps/web/src apps/admin/src` 零命中；API 返回字段经评审代理核对 credits-api.ts。
- 剩余事项：需求决策（归属故事）或直接补 UI。
