---
id: RV-01a2c4f4cfff9379cdeb458159b9e157
title: '音视频任务 PUT 的 JSON 请求体无大小上限'
project: 'aiao-media-api'
status: Open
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
updated: 2026-12-30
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
