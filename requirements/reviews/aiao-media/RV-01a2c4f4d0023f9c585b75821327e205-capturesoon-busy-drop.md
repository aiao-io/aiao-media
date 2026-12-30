---
id: RV-01a2c4f4d0023f9c585b75821327e205
title: 'captureSoon 防抖采集在 busy 时被静默丢弃，同步状态可能虚显'
project: 'aiao-media'
status: Open
severity: 'P2'
anchors: ['apps/web/src/app/product-workspace.ts#captureSoon']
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

# RV-01a2c4f4d0023f9c585b75821327e205：captureSoon 防抖采集在 busy 时被静默丢弃，同步状态可能虚显

## 问题与影响

`capture()` 开头在 busy 时直接 return；350ms 防抖窗口内若进入同步 busy，本次采集被静默丢弃且无补发。用户刚改完草稿，界面可能仍显示「已同步」而实际 pending，直到下一次编辑或全量 synchronize 才纠正。无数据丢失（`round()`/`synchronize()` 始终全量重采集），属状态显示正确性问题，P2。

## 证据与根因

- `apps/web/src/app/product-workspace.ts:280-287`：`captureSoon()` 设置 350ms 防抖定时器。
- `apps/web/src/app/product-workspace.ts:474-476`：`capture()` 开头 `if (... busy) return;`，无 dirty 标记或补发机制。

## 修复方向

busy 时置 dirty 标记，busy 结束后补采一次；或把「丢弃」改为「推迟到空闲」。补一条「busy 窗口内编辑→空闲后状态正确变为 pending/syncing」的单测。

## 处理记录

### EV-01a2c4f583de91e539f95633fa40e23a：发现

- 时间：2026-12-30T11:18+08:00
- 操作：review/full
- 执行者：ai；anthropic/claude；会话 unknown
- 输入快照：6ec7fea2e8835a225ed9760f4df754a1c5b3574b
- 输出快照：6ec7fea2e8835a225ed9760f4df754a1c5b3574b
- 状态：未登记 → Open
- 结论：防抖窗口内进入 busy 时采集丢失且无补发，状态可能虚显已同步。
- 验证：评审代理静态核对 file:line；本会话未复核。
- 剩余事项：修复时同步核对 `product-workspace.spec.ts` 现有 busy 相关用例。
