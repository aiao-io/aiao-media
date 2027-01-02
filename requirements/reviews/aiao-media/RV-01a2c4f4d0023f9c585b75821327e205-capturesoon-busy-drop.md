---
id: RV-01a2c4f4d0023f9c585b75821327e205
title: 'captureSoon 防抖采集在 busy 时被静默丢弃，同步状态可能虚显'
project: 'aiao-media'
status: Fixed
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
updated: 2026-12-31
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

### EV-01a2cc9af8d27f6abcf2da5260404d00：修复

- 时间：2026-12-31T22:57+08:00
- 操作：fix
- 执行者：ai；anthropic/claude-opus-5-6；会话 unknown
- 输入快照：04ca4205de11e3c2df48c17fd931470e18481bc9
- 输出快照：工作区树 fbcaf905a6c2144415fac663b039d9ef796fb185，没有提交；main 上由 525d7db（#86）修复，做法相近，以那一份为准
- 状态：Open → Fixed
- 结论：`apps/web/src/app/product-workspace.ts` 的 `capture()` 遇到正在同步或页面在忙时，重新排一次采集，直到空下来；读取快照途中被移除作品、处理冲突等操作打断时也会补采。暂停或关闭以后不再补。
- 验证：新增 4 项用例：同步途中编辑、页面在忙时编辑、采集读到一半被打断，这三项在旧代码上失败，修复后通过；等着补采时停了同步则不再采集，新旧代码都通过。web 的 `aiao-media-ui` 1,629 项通过，类型检查和 lint 通过。`local-first` 端到端 133 项通过 132 项；失败的「存储被拒绝后保留结果与下载入口」（移动触控）是页面先自动保存成功、用例还在等「重试保存」按钮，在未改动的 04ca420 上重复 12 次失败 11 次，与本次修复无关。
- 剩余事项：没有连真实 Supabase 验过。
