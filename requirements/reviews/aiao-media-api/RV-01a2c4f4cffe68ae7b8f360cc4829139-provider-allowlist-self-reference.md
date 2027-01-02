---
id: RV-01a2c4f4cffe68ae7b8f360cc4829139
title: '供应商允许列表由 DB 配置自引用生成，base() 无端口/私网防护'
project: 'aiao-media-api'
status: Open
severity: 'P1'
anchors: ['apps/api/src/platform-config.ts#platformConfigurationEnvironment', 'apps/api/src/relay-input.ts#base']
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

# RV-01a2c4f4cffe68ae7b8f360cc4829139：供应商允许列表由 DB 配置自引用生成，base() 无端口/私网防护

## 问题与影响

「后台配置的地址必须在部署级白名单里」这道防线在 Cloudflare 部署中失效：`ALLOWED_PROVIDER_BASE_URLS` 由 DB 配置行自身的 baseUrl 集合生成（自引用，恒通过）；且 `base()` 校验不拒绝端口、私网/环回地址。管理员账号失陷后（或配置行被越权写入后），可把全部生成流量——用户 prompt、参考图、生成结果——引向任意 HTTPS 地址并携带任意凭据，是平台级数据外泄的放大器。前提是管理员侧失陷，故非直接可利用；作为纵深防御的缺失定 P1。

## 证据与根因

- `apps/api/src/platform-config.ts:83`：`ALLOWED_PROVIDER_BASE_URLS: JSON.stringify(configuredBases)`，其中 `configuredBases` 来自 `media_platform_configuration` 行。
- `apps/api/src/relay-input.ts:17-22`：`base()` 只拒绝非 https、带凭据、query、hash，不查端口、IP、私网/环回域名。
- 生产 `apps/api/wrangler.json` 顶层无 `ALLOWED_PROVIDER_BASE_URLS`，Cloudflare 部署完全依赖 DB 行；`providerAllowlist()` 读取的正是 env 里这份自引用值。
- 旧路径 `apps/api/src/platform-coordinator.ts:95-96` 反而有 localhost/内网域名黑名单，新 relay 路径没有。

## 修复方向

允许列表取「部署 env 与 DB 配置的交集」（部署 env 未配则视为空集，显式放行才生效）；`base()` 增加私网/环回地址与非常规端口拒绝；保留旧路径的黑名单作为新路径基线。

## 处理记录

### EV-01a2c4f583da2240eb8bcdfd7d8adf1c：发现

- 时间：2026-12-30T11:18+08:00
- 操作：review/full
- 执行者：ai；anthropic/claude；会话 unknown
- 输入快照：6ec7fea2e8835a225ed9760f4df754a1c5b3574b
- 输出快照：6ec7fea2e8835a225ed9760f4df754a1c5b3574b
- 状态：未登记 → Open
- 结论：部署级白名单被 DB 配置自引用覆盖，地址校验无网络位置防护。
- 验证：实际执行 `sed -n '78,100p' apps/api/src/platform-config.ts` 与 `sed -n '12,30p' apps/api/src/relay-input.ts` 确认两处代码；未做越权写入实证（需管理员失陷前提，标注疑似）。
- 剩余事项：确认 Cloudflare 部署是否可在 wrangler 配部署级白名单 env；修复后补「DB 配置地址不在部署白名单即 503」测试。
