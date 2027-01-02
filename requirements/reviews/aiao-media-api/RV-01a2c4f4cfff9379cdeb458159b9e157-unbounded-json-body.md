---
id: RV-01a2c4f4cfff9379cdeb458159b9e157
title: '音视频任务 PUT 的 JSON 请求体无大小上限'
project: 'aiao-media-api'
status: Fixed
severity: 'P2'
anchors: ['apps/api/src/relay-task-api.ts']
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

# RV-01a2c4f4cfff9379cdeb458159b9e157：音视频任务 PUT 的 JSON 请求体无大小上限

## 问题与影响

音视频任务提交的 JSON 请求体无界读取：大体积 JSON 触发 Worker CPU/内存耗尽，构成请求级 DoS 面（无需登录凭据之外的任何条件，登录取令牌用户即可放大）。对比图片路径有明确上限（`platform-models.ts:210` 约 5.7MB），说明这是遗漏而非设计。

## 证据与根因

- `apps/api/src/relay-task-api.ts:52-56`：`request.clone().json()` 无界读取（且读两次）。
- `apps/api/src/media-provider.ts:227`：`await request.json()` 无界。
- 对照：`apps/api/src/platform-models.ts:210` 图片路径有体积上限校验。

## 修复方向

复用仓库已有的有界 body 读取（`body(request, limit)` 模式），按音视频输入上限常量统一；超限返回 `request_invalid` 413 语义，与既有拒绝原因对齐。

## 处理记录

### EV-01a2c4f583dbd434ccb012c541aa28f5：发现

- 时间：2026-12-30T11:18+08:00
- 操作：review/full
- 执行者：ai；anthropic/claude；会话 unknown
- 输入快照：6ec7fea2e8835a225ed9760f4df754a1c5b3574b
- 输出快照：6ec7fea2e8835a225ed9760f4df754a1c5b3574b
- 状态：未登记 → Open
- 结论：两处无界 JSON 读取，与图片路径的有界读取不一致。
- 验证：评审代理静态核对 file:line；本会话未复核（未运行请求级压力验证）。
- 剩余事项：修复后补超限请求被拒的回归测试。

### EV-01a2cc9af8c770d785359b4105574aa2：修复

- 时间：2026-12-31T22:57+08:00
- 操作：fix
- 执行者：ai；anthropic/claude-opus-5-6；会话 unknown
- 输入快照：04ca4205de11e3c2df48c17fd931470e18481bc9
- 输出快照：工作区树 fbcaf905a6c2144415fac663b039d9ef796fb185，没有提交；main 上由 525d7db（#86）修复，做法相近，以那一份为准
- 状态：Open → Fixed
- 结论：图片任务也受影响，原记录只写了音视频：`apps/api/src/relay-task-api.ts` 判断任务类型时先无上限地读了一遍，图片自己的 5.7 MB 上限在这之后才生效。现在在这里用 `body()` 只读一遍，超过 5,700,000 字节就停止读取，返回 413 和 `request_invalid`。`mediaProviderInput` 与 `platformImageInput` 改为接收解析后的内容。
- 验证：新增用例用 16 MiB 的流分别提交图片、音频和视频。旧代码在图片这一种就失败，读完了全部 16,777,216 字节，后两种没有跑到；修复后三种都是读到不足 6 MiB 就停，不接单、不预占、不调用上游。`apps/api` 的 `src` 80 项（跳过 1 项）、`scripts` 84 项、Node 运行时 20 项、vitest 26 项（跳过 3 项）没有失败，类型检查和 lint 通过。`multimodal` 端到端 17 项通过；`local-first` 端到端 133 项通过 132 项；失败的「存储被拒绝后保留结果与下载入口」（移动触控）是页面先自动保存成功、用例还在等「重试保存」按钮，在未改动的 04ca420 上重复 12 次失败 11 次，与本次修复无关。
- 剩余事项：无。
