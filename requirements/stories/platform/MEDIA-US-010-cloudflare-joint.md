---
id: MEDIA-US-010
product: aiao-media
title: Cloudflare 上的联合部署
status: In Progress
priority: High
epic: MEDIA-EPIC-001
created: 2026-12-31
updated: 2026-12-31
dependsOn: [MEDIA-US-008, MEDIA-US-009]
tags: [deployment, cloudflare, sso]
---

# Cloudflare 上的联合部署

## 作为/我想要/以便

**作为** 部署维护者  
**我想要** 把接入平台统一登录的 Media 部署到 Cloudflare，管理端和内容工作台都能用  
**以便** 不用自己维护服务器，也不用为 Cloudflare 单独留一套账号服务

## 范围边界

### In Scope

- 产品 API 在 Worker 上用平台统一登录，请求入口和生成任务都经 Hyperdrive 用 Media 专用的数据库登录。
- 设置不全、连接账号不对或带着高权限凭据时停止服务，不退回自己的账号服务。
- 工作台命令服务跑在 Cloudflare 容器里，外部只能访问管理端用到的三类路径。
- 上传真的管理端，安全响应头、缓存和 404 规则与自托管入口一致。
- 和现有 Cloudflare 站点分开发布：名字、存储桶、任务对象和域名都不共用。

### Out of Scope

- 现有 Cloudflare 站点的管理端。它继续是一页说明（[MEDIA-US-209](../account/MEDIA-US-209-admin-shell-operations.md)）。
- 把现有站点的账号、作品和域名换到联合部署。要不要换、什么时候换由产品负责人决定，不参与本故事关闭。
- 平台登录域、换票接口和平台迁移的部署，归平台仓库。
- 桌面版登录联合部署。

## 验收标准

| #   | 前置条件                               | 操作                                                       | 预期结果                                                                                                       | 状态 |
| --- | -------------------------------------- | ---------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- | ---- |
| 1   | 缺设置、缺 Hyperdrive 或带服务角色密钥 | 访问接口、页面和健康检查                                   | 都回 503，不说缺的是什么；日志写明变量名，没有它的内容；不访问旧账号服务                                       | ✅   |
| 2   | 联合部署的数据库                       | 用 Media 专用登录、数据库属主和没有媒体角色的账号连接      | 只有专用登录能用，另外两种健康检查和业务都是 503；每次调用的连接用完就关                                       | ✅   |
| 3   | 设置有问题的生成任务                   | 到了结算时间                                               | 不接请求，推迟再试，占着的积分不会没人处理                                                                     | ✅   |
| 4   | 命令服务没启动                         | 同时来几条命令；换过连接串或发布过新版本以后再来一条       | 只启动一次，就绪以后都转发；旧版本的容器被换掉；起不来时回 502，日志没有口令                                   | ✅   |
| 5   | 任意访问者                             | 访问 `/collaboration-api/` 下的各种路径                    | 只有 `config`、`teams`、`workspaces` 转发，健康检查和其他路径回 404                                            | ✅   |
| 6   | 联合部署的发布目录                     | 打开用户端、管理端、登录回调、不存在的旧脚本               | 管理端是真的；响应头、缓存和 404 规则与自托管入口相同；目录里没有 SQL                                          | ✅   |
| 7   | 现有站点的发布流程                     | 执行演练，和联合部署的配置比较                             | 现有站点的绑定不变，管理端仍是说明页；联合部署的配置里没有现有站点的名字、存储桶和域名，占用它的域名要明确确认 | ✅   |
| 8   | 真实的 Cloudflare 和平台环境           | 登录用户端和管理端，生成一张图片，在工作台推送、审核、合并 | 全部可用；撤权以后访问被拒                                                                                     | ⬜   |
| 9   | 已部署的联合部署                       | 发布新版本，再退回                                         | 页面、接口和命令服务一起换；退回以后可用，任务和余额不丢                                                       | ⬜   |

验收证据：

- **AC1、AC3**：[joint-worker.test.ts](../../../apps/api/src/joint-worker.test.ts)「配置不全时接口和页面都回 503，不说缺的是什么；日志写明原因」「配置有问题时任务对象不接请求，闹钟推迟再试，不会丢」。
- **AC2**：[joint-deployment.test.ts](../../../apps/api/src/joint-deployment.test.ts)，跑在装好联合部署授权的进程内数据库上。
- **AC4、AC5**：[workbench-container.test.ts](../../../apps/api/src/workbench-container.test.ts)，容器是替身。
- **AC6、AC7**：[joint-site.test.ts](../../../apps/api/src/joint-site.test.ts) 和 [cloudflare-assets.test.mjs](../../../scripts/release/cloudflare-assets.test.mjs)；`pnpm nx run aiao-media:joint-deploy-check` 用 Wrangler 演练，并真的构建命令服务的镜像。

以上是单元测试、进程内数据库和 Wrangler 演练的证据，不代表 Hyperdrive、Cloudflare 容器和真实平台已经验证，那些归 AC8、AC9。

## 技术笔记

- 单独的入口 `joint-worker.ts`：数据库驱动不会打进现有站点的 Worker。
- 持久对象拿到的是原始绑定，要自己建统一登录的服务。请求入口传过去的环境到不了那里。
- Node 在启动时核对数据库；Worker 没有启动这一步，改在第一次用数据库之前核对，通过以后同一份绑定不再重复。`/api/health` 每次都重新核对。
- 任务对象在设置有问题时不能在构造时报错：平台重试几次闹钟就放弃，占着的积分没有人退。
- 命令服务只看应答判断就绪，不看它的健康检查：后者把身份服务也算进去，身份服务断开时会把好好的容器停掉。
- 容器用 `durable_object` 调度。平台不会替换正在跑的容器，所以启动时记下 Worker 版本，版本不同就停掉重来。
- 测试账本的 `PlatformCoordinator` 只用于本机，联合部署不带它，和 Node 一样。

## 实现文件

- `apps/api/src/joint-worker.ts` — 联合部署的入口和任务对象
- `apps/api/src/joint-deployment.ts`、`hyperdrive.ts`、`sso-service.ts` — 设置、连接和两种部署共用的数据库语句
- `apps/api/src/joint-site.ts` — 静态文件的地址和缓存规则
- `apps/api/src/workbench-container.ts`、`apps/workbench/Dockerfile` — 命令服务的容器
- `apps/api/wrangler.json` 的 `joint` 环境
- `scripts/release/cloudflare-assets.mjs`、`deploy-joint.mjs` — 准备和发布

## References

- [联合部署（Cloudflare）](../../../deploy/cloudflare/joint.md)
- [D-22：管理端改用共享工作台](../../decisions.md#d-22管理端改用共享工作台)
