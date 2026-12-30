---
id: RV-01a2c4f4cff96a1231dba41114cc661d
title: '桌面端保存扩展名白名单遗漏成片/音频/视频/转写导出类型'
project: 'aiao-media-desktop'
status: Open
severity: 'P1'
anchors: ['apps/desktop/src-tauri/src/files.rs#valid_save_name']
affected_projects: [aiao-media]
related_findings: [RV-01a2c4f4cffba85647de9636536c3e9c]
found_on_branch: 'refs/heads/main'
found_view: commit
found_snapshot: '6ec7fea2e8835a225ed9760f4df754a1c5b3574b'
found_range: project
found_base: null
created: 2026-12-30
updated: 2026-12-30
pr: null
---

# RV-01a2c4f4cff96a1231dba41114cc661d：桌面端保存扩展名白名单遗漏成片/音频/视频/转写导出类型

## 问题与影响

桌面版导出成片、音频、视频、转写文件时必然失败并提示「文件名无效」。触发条件：用户在桌面版生成成片（MEDIA-US-116）或转写（MiniMax ASR）后点击保存/下载。这是用户可见的功能不可用，且提示文案误导（文件本身合法，是白名单不完整）。严重程度 P1：核心导出路径在桌面端整体不可用。

## 证据与根因

- `apps/desktop/src-tauri/src/files.rs:24-30`：`valid_save_name` 仅接受 `.png/.jpg/.json/.zip` 四种扩展名，经原生保存会话校验。
- 桌面构建完整复用 web 源码（`apps/desktop/project.json:28-39`，入口为 `apps/web/src/main.ts`），web 侧导出经同一原生保存通道：
  - `apps/web/src/app/local-image-mvp.ts:2703`：`saveDownload(transcriptDownload(...), 'transcript-${jobId}.txt')`
  - `apps/web/src/app/local-image-mvp.ts:2707`：`saveDownload(await store.filmBlob(work.id), 'film-${work.id}.mp4')`
  - `apps/web/src/app/film/film-export-panel.ts:149`：同样生成 `film-*.mp4` 文件名
  - 音频/视频类导出（`audio-*.wav`、`video-*.mp4`）走同一条 `saveDownload` 路径。
- `files.rs:126-127` 注释表明 schema 3 已含图文成片工程，即产品边界内该文件类型必然出现。

## 修复方向

白名单补充 `.mp4/.wav/.txt`（按产品目录核对是否还有 `.webm` 等其他导出类型），并顺带评估 `RV-01a2c4f4cffba85647de9636536c3e9c` 的 64MiB 会话上限对视频导出的意义。在 `files.rs` 单测中补一条「非白名单扩展名被拒、白名单内通过」的回归用例（现有 3 个单测不含扩展名矩阵）。核对文案：白名单拒绝与大小超限应给不同提示。

## 处理记录

### EV-01a2c4f583d592acab8bc8734c23f04a：发现

- 时间：2026-12-30T11:18+08:00
- 操作：review/full
- 执行者：ai；anthropic/claude；会话 unknown
- 输入快照：6ec7fea2e8835a225ed9760f4df754a1c5b3574b
- 输出快照：6ec7fea2e8835a225ed9760f4df754a1c5b3574b
- 状态：未登记 → Open
- 结论：桌面保存白名单只有 4 个扩展名，web 侧成片/转写/音视频导出文件名不在其中，桌面版导出必然失败。
- 验证：实际执行 `sed -n '20,40p' apps/desktop/src-tauri/src/files.rs` 与 `grep -n 'film-\|transcript-' apps/web/src/app/local-image-mvp.ts`，白名单与导出文件名均与结论一致；未运行桌面端构建。
- 剩余事项：确认产品边界内全部导出类型清单；修复后跑桌面版真实导出验收。
