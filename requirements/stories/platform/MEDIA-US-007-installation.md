---
id: MEDIA-US-007
product: aiao-media
title: 首次访问后台初始化
status: Done
priority: High
epic: MEDIA-EPIC-001
created: 2026-11-09
updated: 2026-12-24
dependsOn: [MEDIA-US-004, MEDIA-US-006, MEDIA-US-203]
tags: [installation, admin, auth, self-hosted, cloudflare]
---

# 用户故事：首次访问后台初始化

## 作为/我想要/以便

**作为** 站点部署者

**我想要** 安装后首次访问时，在 admin 完成账号服务配置和管理员邮箱、密码设置

**以便** 自建部署有统一的首次安装入口

## 范围边界

### In Scope

- 自建部署首次导航进入 `/admin/`，填写部署时生成的初始化密钥，配置账号服务与管理员账号。
- 账号服务由部署预置时自动使用；没有预置时在向导填写 Supabase URL、公开 Key 和服务端密钥。
- Cloudflare 部署暂时没有管理端，`/admin/` 是一页说明，写明不能新装（[D-22](../../decisions.md#d-22管理端改用共享工作台)）。那边的安装入口由[路线图](../../roadmap.md#管理端共享工作台)的「Cloudflare 部署的命令服务和管理端」接收。
- 提供新项目安装 SQL 和已有站点的增量迁移下载；提交前检查账号服务与数据库。
- 创建并确认首个管理员账号；已有账号验证原密码，已有站点仅允许原管理员接入。
- 服务端持久保存安装状态，防重复和并发提权；中途失败保留进度，同服务配置下可修改管理员邮箱继续。
- 完成后关闭初始化写入口，进入管理员登录；用户端在线取得公开配置，离线保留本机能力。

### Out of Scope

- 自动申请 Cloudflare / Supabase 账号、创建云项目、支付订阅或修改数据库管理凭据。
- 浏览器执行任意 SQL、保存管理员密码、重置已有管理员密码或重新开放初始化。
- 安装和初始化协作工作台、启动命令服务。步骤见[首次安装](../../../deploy/installation.md#self-hosted)第 5 至 7 步，归 [MEDIA-US-009](MEDIA-US-009-workbench-service.md)；没做时运营页照常可用。
- 生产发布；当前变更交付代码和安装产物，不替代两地真实部署记录。

## 验收标准

| #   | 前置条件                         | 操作                                                                     | 预期结果                                                                             | 状态 |
| --- | -------------------------------- | ------------------------------------------------------------------------ | ------------------------------------------------------------------------------------ | ---- |
| 1   | 未初始化安装                     | 首次进入用户端或 `/admin/`                                               | 自建部署进入独立后台的初始化界面；Cloudflare 部署进入说明页，写明暂时不能新装        | ✅   |
| 2   | 自建部署，账号服务已预置或未预置 | 填写部署初始化密钥、管理员邮箱和密码；账号服务未预置时再填 Supabase 配置 | 检查通过后创建并授权管理员                                                           | ✅   |
| 3   | 跨站请求、普通账号               | 初始化或登录后台                                                         | 服务端拒绝，不能自助提权，响应不暴露服务端 Key                                       | ✅   |
| 4   | 并发提交、初始化中断、进程重启   | 修正邮箱、重试或再次初始化                                               | 同服务配置下可修正邮箱，授权回执丢失仍防止接管，完成后拒绝重复初始化，密码不持久保存 | ✅   |
| 5   | 站点已有管理员                   | 使用其他账号或原管理员接入                                               | 其他账号被拒，原账号身份和密码保留                                                   | ✅   |
| 6   | 安装已完成或网络离线             | 打开用户端、登录/退出后台                                                | 公开账号配置即时生效，无需重建；离线本机功能继续可用；退出后会话失效                 | ✅   |

## 技术笔记

本地验证覆盖 Node SQLite、Worker 的持久对象寻址、PGlite 中的真实 PostgreSQL 授权函数和 Angular 界面；上游 Auth 请求使用 fixture，真实两地部署不在本次验收范围内。安装状态保存于单个 Installation Durable Object 或受保护的 `installation.sqlite`；SQL 初始化授权与管理员变更共用数据库事务锁。后台用邮箱密码登录时，会话存在这台浏览器的 `localStorage` 里，过期自动续期，退出后清除；联合部署用平台统一登录，会话只在页面内存里。

国内故障修复另在隔离数据库连接真实 GoTrue v2.189.0 与 PostgREST v14.12，验证重复邮箱、原密码错误、授权前中断、授权成功但响应丢失后的重试、管理员登录、受保护接口、重启保留状态及已有站点接入。对应发布记录见[国内部署记录](../../plans/self-hosted-release-20261109.md)。

验证入口：`aiao-media-api:test`、`aiao-media-api:script-test`、`aiao-media-admin:test`、`aiao-media:production-bundle-test`、`aiao-media:test`、`aiao-media:installation-browser-test`、`aiao-media:deploy-check`。真实浏览器走的是自建部署的两种配置：账号服务已预置，以及在向导里填写；上游账号服务使用 fixture。

## 当前实现证据

下面的用例在 [2026-12-24 的 CI](https://github.com/aiao-io/aiao-media/actions/runs/51474819177) 里通过，「210」开头的除外。

- **AC1**。[installation-browser.test.mjs](../../../scripts/release/installation-browser.test.mjs)「浏览器完成预置服务的初始化、登录和退出」从用户端进到首次初始化页；[workbench-members.spec.mts](../../../apps/web-e2e/src/workbench-members.spec.mts)「210 AC10：还没初始化时进首次安装页，装好之后到登录页」（`pnpm nx run aiao-media-e2e:workbench-e2e`，2026-12-24 在本机通过）。Cloudflare 的说明页见 [cloudflare-assets.test.mjs](../../../scripts/release/cloudflare-assets.test.mjs)「发布后每个后台地址都是说明页，写明不能新装；升级 SQL 能下载，用户端照常」。
- **AC2**。「浏览器完成预置服务的初始化、登录和退出」「浏览器完成向导配置服务的初始化、登录和退出」；[installation.test.ts](../../../apps/api/test/installation.test.ts)「需要部署初始化密钥，重启后关闭安装且不保存密码」。
- **AC3**。`installation.test.ts`「跨站初始化在任何外部请求或持久写入之前被拒绝」；后台单元测试（`pnpm nx run aiao-media-admin:test`）「没有后台角色的账号哪一页都进不去」；打包测试（`pnpm nx run aiao-media:production-bundle-test`）「匿名、服务端密钥和普通账号都被拒绝，什么也没写进去」。
- **AC4、AC5**。`installation.test.ts`「并发初始化只执行一次，部分失败重启后可以修正邮箱继续」「授权成功但回执丢失后，修改邮箱不能创建另一管理员，原账号可确认完成」「已有管理员先验证原账号，普通账号不能接管且不会额外创建账号」。
- **AC6**。`installation.test.ts`「Worker 使用持久对象统一检查首次访问并加载安装后的服务端配置」；上面两条浏览器用例登录后退出，回到登录页；用户端单元测试 [installation.spec.ts](../../../apps/web/src/app/installation.spec.ts)「离线恢复上次安装的公开配置，开发服务器缺少安装接口时仍能运行」。

## 实现文件

- [初始化状态机](../../../apps/api/src/installation.ts)
- [首次安装页](../../../apps/admin/src/app/pages/install-page.ts)、[登录页](../../../apps/admin/src/app/pages/login-page.ts)、[登录会话](../../../apps/admin/src/app/console/console-session.ts)
- [Cloudflare 说明页](../../../scripts/release/cloudflare-assets.mjs)
- [数据库授权](../../../infra/supabase/migrations/011-installation.sql)
- [用户端安装配置](../../../apps/web/src/app/installation.ts)

## References

- 2026-12-20 核对合并记录。上述范围内的实现随[上游 PR #269](https://github.com/aiao-io/rxdb/pull/269)合入，经 `acf9944` 迁入独立仓库。[本仓 PR #13](https://github.com/aiao-io/aiao-media/pull/13) 合入后仍通过集成检查。验收依据见本故事各项记录，发布范围不扩大。

- [部署与首次安装](../../../deploy/installation.md)
