---
id: RV-01a2c4f4d0015a9c8eb330af61678c93
title: '生产 workers_dev: true 暴露第二公开入口'
project: 'aiao-media-api'
status: Open
severity: 'P2'
anchors: ['apps/api/wrangler.json#workers_dev']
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

# RV-01a2c4f4d0015a9c8eb330af61678c93：生产 workers_dev: true 暴露第二公开入口

## 问题与影响

生产 Worker 同时暴露 `*.workers.dev` 子域：该入口不在文档中、无自定义域名守卫，可被探测与打点（爆破、弃用接口利用），扩大攻击面。同一 Worker 含 `/api/admin/*`（弃用路径）与 `/api/installation`（有 bootstrap secret 保护，但仍是额外暴露面）。

## 证据与根因

- `apps/api/wrangler.json:134`：`"workers_dev": true`。
- 部署脚本按自定义域名发布，workers.dev 子域是未在宣传口径内的旁路入口。

## 修复方向

生产环境关闭 `workers_dev`（`false`）或加自定义域名守卫（来源域校验中间件）；本地开发如依赖 workers.dev 可保留 dev 配置。

## 处理记录

### EV-01a2c4f583ddcd1950ccd607fa0299ff：发现

- 时间：2026-12-30T11:18+08:00
- 操作：review/full
- 执行者：ai；anthropic/claude；会话 unknown
- 输入快照：6ec7fea2e8835a225ed9760f4df754a1c5b3574b
- 输出快照：6ec7fea2e8835a225ed9760f4df754a1c5b3574b
- 状态：未登记 → Open
- 结论：生产配置保留 workers.dev 公开入口。
- 验证：评审代理静态核对 wrangler.json:134；本会话未复核（未访问生产子域）。
- 剩余事项：确认关闭 workers.dev 对本地开发/部署脚本的影响。
