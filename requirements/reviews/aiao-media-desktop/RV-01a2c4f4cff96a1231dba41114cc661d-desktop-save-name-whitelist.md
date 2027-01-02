---
id: RV-01a2c4f4cff96a1231dba41114cc661d
title: '桌面端保存扩展名白名单遗漏成片/音频/视频/转写导出类型'
project: 'aiao-media-desktop'
status: Fixed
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
updated: 2026-12-31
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

### EV-01a2cc9af8bc73a593581657d6a135e4：修复

- 时间：2026-12-31T22:57+08:00
- 操作：fix
- 执行者：ai；anthropic/claude-opus-5-6；会话 unknown
- 输入快照：04ca4205de11e3c2df48c17fd931470e18481bc9
- 输出快照：工作区树 fbcaf905a6c2144415fac663b039d9ef796fb185，没有提交；main 上由 525d7db（#86）修复，做法相近，以那一份为准
- 状态：Open → Fixed
- 结论：`apps/desktop/src-tauri/src/files.rs` 的 `valid_save_name` 补上 `.txt`、`.wav`、`.mp4`。只改白名单还不够，另有两处原记录没写到的问题一起修了：`apps/web/src/app/local-image-mvp.ts` 的 `downloadMedia` 原来用 `fetch` 读 `blob:` 地址，桌面和网页的内容安全策略都不允许，图库里的音频和视频在两边都下载不了，现在直接读本机原文件；`apps/web/src/app/media-generation/media-generation.html` 的下载链接原来没有接到原生保存，现在经 `interceptDownload` 交给桌面保存对话框，网页仍走链接下载。
- 验证：新增用例在旧代码上先确认失败，修复后通过。`cargo test --locked` 4 项通过，覆盖页面会用到的每一种文件名；`cargo fmt --check` 通过。web 的 `aiao-media-ui` 53 个文件 1,629 项、`aiao-media-data` 423 项、桌面 vitest 3 项通过，类型检查、lint 和 `aiao-media-desktop:build` 通过。用仓库里的两份内容安全策略在 Chromium 中实测，`fetch(blob:)` 都被拒绝。`multimodal` 端到端 17 项通过，含四种媒体的生成与下载；`local-first` 端到端 133 项通过 132 项；失败的「存储被拒绝后保留结果与下载入口」（移动触控）是页面先自动保存成功、用例还在等「重试保存」按钮，在未改动的 04ca420 上重复 12 次失败 11 次，与本次修复无关。
- 剩余事项：没有在真实安装包里点过保存，要做一次桌面验收。单个文件 64 MiB 的上限没有改，见 RV-01a2c4f4cffba85647de9636536c3e9c。
