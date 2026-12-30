---
id: RV-01a2c4f4cffba85647de9636536c3e9c
title: '桌面端单次保存 64MiB 硬上限，大备份与视频导出无法完成'
project: 'aiao-media-desktop'
status: Open
severity: 'P2'
anchors: ['apps/desktop/src-tauri/src/files.rs#media_write_save']
affected_projects: []
related_findings: [RV-01a2c4f4cff96a1231dba41114cc661d]
found_on_branch: 'refs/heads/main'
found_view: commit
found_snapshot: '6ec7fea2e8835a225ed9760f4df754a1c5b3574b'
found_range: project
found_base: null
created: 2026-12-30
updated: 2026-12-30
pr: null
---

# RV-01a2c4f4cffba85647de9636536c3e9c：桌面端单次保存 64MiB 硬上限，大备份与视频导出无法完成

## 问题与影响

保存会话累计超过 64MiB 直接报「文件大小超限」。影响：大图库用户的备份 ZIP（`aiao-backup-*.zip`，经同一保存路径）与较长成片视频的导出无法完成。失败路径明确报错、原文件保留，不构成数据丢失，故 P2；但上限未在 MEDIA-US-005 或 README 中说明，用户无从预期。注意 web 端备份同样有 64MiB 上限（`apps/web/src/local-data/local-backup.ts:37`），两处设计一致——问题是视频导出这类必然超限的场景未单独考虑。

## 证据与根因

- `apps/desktop/src-tauri/src/files.rs:230`：`session.bytes + bytes.len() > 64 * 1024 * 1024` 时返回「文件大小超限」。
- 备份入口 `apps/web/src/app/local-image-mvp.ts:1991` 与视频导出（同文件 `:2707`）均经 `saveDownload` 走原生保存会话。
- 转写文本 `.txt` 体积小不受影响；`film-*.mp4` 按片长与码率很容易超过 64MiB。

## 修复方向

选项一：保持上限但按文件类型区分（视频走流式写盘或单独放宽）；选项二：上限对齐产品承诺并在 README/US-005 标注。至少先在文档中写明该限制，让用户提前知道备份与长视频的边界。

## 处理记录

### EV-01a2c4f583d7448c8e29fdd470d72a48：发现

- 时间：2026-12-30T11:18+08:00
- 操作：review/full
- 执行者：ai；anthropic/claude；会话 unknown
- 输入快照：6ec7fea2e8835a225ed9760f4df754a1c5b3574b
- 输出快照：6ec7fea2e8835a225ed9760f4df754a1c5b3574b
- 状态：未登记 → Open
- 结论：64MiB 上限存在且无文档说明；备份与视频导出路径共用该上限。
- 验证：实际执行 `sed -n '225,235p' apps/desktop/src-tauri/src/files.rs` 确认上限代码；未做超限实测（是否达到用户体量为推测）。
- 剩余事项：确认产品对备份/视频大小的承诺后决定放宽还是文档化。
