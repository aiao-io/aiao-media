---
id: MEDIA-US-008
product: aiao-media
title: 平台统一登录的自托管子应用
status: In Progress
priority: High
epic: MEDIA-EPIC-001
created: 2026-12-21
updated: 2026-12-21
dependsOn: [MEDIA-US-006, MEDIA-US-007]
tags: [deployment, self-hosted, sso]
---

# 平台统一登录的自托管子应用

## 作为/我想要/以便

**作为** 部署维护者  
**我想要** 让 Media 接入平台的统一身份、应用注册和权限  
**以便** 不在 Media 内维护第二套账号服务，并保留旧发布的回退边界

## 范围边界

### In Scope

- 独立维护 `self-sso-hosted`。公开来源、SSH 目标、路径和端口由环境提供，两处回调均精确登记。
- Web 与 Admin 使用平台 SDK；Admin 会话不持久化，新部署不接受旧密码、独立安装或旧后台令牌。
- 产品 API 和直连数据策略只接受当前应用 OAuth 会话。后台特权限于 Media，不持有中央项目级密钥。
- 演练账号 UUID、工作区、积分、原图和任务恢复；发布、回滚不能产生双写。

### Out of Scope

- 以预发包覆盖现有生产模式、改变已有浏览器来源或变更海外发布。
- 按相同邮箱自动合并两个身份源的用户，或把旧管理员提升为平台管理员。

## 验收标准

| #   | 前置条件                   | 操作                                     | 预期结果                                                              | 状态 |
| --- | -------------------------- | ---------------------------------------- | --------------------------------------------------------------------- | ---- |
| 1   | 同一份预发包和两套配置     | 走 Web 与 Admin 登录回调                 | 两套精确回调可用，授权码从地址栏移除，不展示密码入口                  | ✅   |
| 2   | 普通平台成员及独立预发 API | 进入 Admin、请求旧安装 POST 和旧后台登录 | Admin 拒绝普通成员；预发不创建账号、不接收旧凭据                      | ✅   |
| 3   | 真实身份网关和隔离产品库   | 访问受保护 API、同步、原图及 Realtime    | 拒绝中央会话、其他应用、跨用户及撤权访问；子应用无中央 `service_role` | ⚠️   |
| 4   | 可恢复的现网数据副本       | 演练切换、写入并回滚                     | UUID、工作区、原图、积分及任务保留，回滚不丢写入                      | ⬜   |

## 技术笔记

验收 1–2 已在浏览器和一次性夹具中通过。验收 3 已在真实 GoTrue、PostgreSQL、PostgREST、Storage 和 Realtime 的隔离产品库验证，包括 Media Node API 与无表权限的账本角色；尚未在目标环境经过实际入口和网关复验。验收 4 已在一次性 Docker 栈验证迁移重放、错绑回滚、PostgreSQL 备份恢复、原图卷字节对账，以及第二个 OAuth 会话凭原设备令牌读取冷恢复的任务夹具。正式数据副本、真实浏览器双设备续接和写入后回迁尚未验收。

## 实现文件

- [运行时配置和预发部署](../../../deploy/self-sso-hosted/README.md)
- [浏览器预发测试](../../../apps/web-e2e/src/sso-preview.spec.ts)

## References

- 浏览器任务：`pnpm nx run aiao-media-e2e:self-sso-hosted-e2e`。
- 预发 Node 入口：`pnpm nx run aiao-media-api:node-test`。

- 业务授权与真实数据服务：`pnpm nx run aiao-media:self-sso-hosted-database-test`，通过环境变量提供平台 checkout。
