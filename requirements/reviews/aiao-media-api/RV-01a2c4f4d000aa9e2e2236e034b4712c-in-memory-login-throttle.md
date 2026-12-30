---
id: RV-01a2c4f4d000aa9e2e2236e034b4712c
title: '旧后台登录限流存于 Worker 内存且可被多 isolate 绕过，自建可伪造来源头'
project: 'aiao-media-api'
status: Open
severity: 'P2'
anchors: ['apps/api/src/admin-api.ts#loginFailures']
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

# RV-01a2c4f4d000aa9e2e2236e034b4712c：旧后台登录限流存于 Worker 内存且可被多 isolate 绕过，自建可伪造来源头

## 问题与影响

弃用中的旧后台登录路径（带 deprecation 头但仍在线）的失败计数是进程内 Map：Cloudflare 各 isolate 独立计数，攻击者轮换请求即可让爆破防护形同虚设；自建部署中 `x-forwarded-for`/`x-real-ip` 回退在反向代理未清洗时可由客户端伪造，同样绕过限流。该路径已计划下线，故 P2；但在下线前仍是有效攻击面。

## 证据与根因

- `apps/api/src/admin-api.ts:29`：`const loginFailures = new Map<...>()` 进程内状态。
- `apps/api/src/admin-api.ts:34-40`：来源 IP 取 `x-forwarded-for`/`x-real-ip` 回退，未限定受信代理。
- 云环境多 isolate 各自持有独立 Map，计数不共享。

## 修复方向

优先下线该路径；下线前把限流计数迁到 KV/D1 或交由上游网关限流，自建部署强制使用受信代理头（如仅信任本机反代来源）。

## 处理记录

### EV-01a2c4f583dc34634f1ed9f95ffec2cc：发现

- 时间：2026-12-30T11:18+08:00
- 操作：review/full
- 执行者：ai；anthropic/claude；会话 unknown
- 输入快照：6ec7fea2e8835a225ed9760f4df754a1c5b3574b
- 输出快照：6ec7fea2e8835a225ed9760f4df754a1c5b3574b
- 状态：未登记 → Open
- 结论：进程内限流在多 isolate/自建伪造头场景下可被绕过。
- 验证：评审代理静态核对 file:line；本会话未复核。
- 剩余事项：确认该弃用路径的下线计划；下线前排期加固或网关限流。
