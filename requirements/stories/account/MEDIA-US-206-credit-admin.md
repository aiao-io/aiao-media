---
id: MEDIA-US-206
product: aiao-media
title: 后台积分管理
status: Done
priority: High
epic: MEDIA-EPIC-003
created: 2026-11-13
updated: 2026-12-24
dependsOn: [MEDIA-US-201, MEDIA-US-203]
tags: [credits, admin, platform, billing]
---

# 用户故事：后台积分管理

## 作为/我想要/以便

**作为** 平台运营管理员

**我想要** 在后台查看用户积分，并增加或减少积分、查看完整流水

**以便** 发放与回收积分，支撑 [MEDIA-US-108](../generation/MEDIA-US-108-platform-generation.md) 的积分生图

## 范围边界

### In Scope

- 按平台账号/邮箱查询用户，查看积分余额与流水；流水含时间、操作人、数值、原因与来源，生成消费与后台调整可区分。
- 增加/减少积分必须填写原因；服务端原子更新余额并写流水，防并发与负余额；重复提交不重复生效。
- 权限：仅有效管理员可操作（沿用 [MEDIA-US-203](MEDIA-US-203-business-admin.md) 的管理员授权与审计）；启用协作工作台后，有「管理」权限的成员就是管理员，其他成员不能调整积分；匿名/普通用户/跨站请求被拒；流水不可事后篡改（无修改/删除接口）。
- 用户端余额与本人流水可见，与 [MEDIA-US-108](../generation/MEDIA-US-108-platform-generation.md) 的生成消费同源。
- 海外 Cloudflare 与国内自建共用同一套账本表结构（D-18）。海外暂时没有管理端（[D-22](../../decisions.md#d-22管理端改用共享工作台)），不能在页面发放积分，这部分由[路线图](../../roadmap.md#管理端共享工作台)的「Cloudflare 部署的命令服务和管理端」接收。

### Out of Scope

- 充值、退款、价格体系与支付渠道（[MEDIA-US-205](MEDIA-US-205-platform-billing.md) 按 D-21 在独立测试账本验收）。
- 批量导入导出、积分有效期/过期回收策略、自动发放规则。
- 把积分用作生成以外的通用货币；仅用于平台生图消费。

## 验收标准

| #   | 前置条件               | 操作                                     | 预期结果                                                                                                                                 | 状态 |
| --- | ---------------------- | ---------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- | ---- |
| 1   | 管理员已登录后台       | 按邮箱/账号查询并查看余额/流水           | 余额与流水可见；流水含时间、操作人、数值、原因与来源，生成消费与后台调整可区分                                                           | ✅   |
| 2   | 用户 A 有余额          | 管理员增加/减少积分并填写原因            | 余额即时更新，用户端可见变化；流水记录完整                                                                                               | ✅   |
| 3   | 并发调整或余额不足     | 重复提交、扣减到负余额                   | 服务端原子执行；负余额被拒；重复提交不双扣                                                                                               | ✅   |
| 4   | 匿名/普通用户/伪造角色 | 调用积分管理接口                         | 仅有效管理员可操作；流水不可篡改；日志与响应无凭据                                                                                       | ✅   |
| 5   | 海外与国内自建部署就绪 | 国内在后台发放并生成，海外用已有积分生成 | 同一积分契约，账本与消费两侧一致；海外的页面发放由[路线图](../../roadmap.md#管理端共享工作台)的「Cloudflare 部署的命令服务和管理端」接收 | ✅   |

状态符号：⬜ 未开始 / ⚠️ 进行中或有保留 / ✅ 通过。

## 交付阶段

| 阶段 | 内容               | 关闭条件                                                     |
| ---- | ------------------ | ------------------------------------------------------------ |
| A    | 积分账本与后台接口 | AC1–4 通过；账本 schema 与权限已验                           |
| B    | 用户端余额与流水   | 与 MEDIA-US-108 的消费流水同源可见                           |
| C    | 双部署验收         | AC5 通过；两地账本与消费一致，海外的页面发放由路线图待办接收 |

## 技术笔记

2026-11-13 已完成积分账本、后台发放/回收、用户余额与流水及权限校验。AC1–4 通过 PGlite、真实本地 Supabase Auth/PostgreSQL 与 UI 单测验证，包含真实并发幂等、负余额保护、RLS 和即时撤权，见[交付证据](../../plans/credits-delivery-20261113.md)。生成消费已接入 MEDIA-US-109/108 的同一账本，登录、确认扣费、释放与本人流水通过本地浏览器验收，见[平台接线记录](../../plans/platform-relay-credits-20261113.md)；2026-11-14 海外与国内已分别完成真实后台发放 5、回收 1、同 requestId 重放、三画幅各消费 1，并回收最后 1 积分；普通用户/跨站返回 403、负余额返回 402，余额与预占归零。AC5 通过，全部 5 条 AC 已验，见[双区域真实积分与三画幅验收](../../plans/requirements-completion-20261114.md#双区域真实积分与三画幅验收)。本轮临时管理员已撤权且实测管理 API 返回 403；原管理员不变。账本与生成消费同源；管理员授权与审计沿用 [MEDIA-US-203](MEDIA-US-203-business-admin.md)。供应商策略管理随 D-19 移除，不进入本故事范围。

上面是换成新后台之前的记录。现在的后台页面由下面的用例验证：

- **AC1、AC2**。打包测试（`pnpm nx run aiao-media:production-bundle-test`）「增减任意账号的积分，按流水编号往前翻页」；[product-local.spec.mts](../../../apps/web-e2e/src/product-local.spec.mts)（`pnpm nx run aiao-media-e2e:product-e2e`）「后台直连与兼容：生产后台使用公开凭据，51 条本人积分与旧入口逐页一致」「后台直连与兼容：调整积分和停用要填原因并确认，回执丢失后重试不重复入账，操作记录写明原因」。
- **AC3、AC4**。[数据库契约](../../../scripts/product/credits-contract.test.mjs)「管理员调整记入同一账本，原样重试只生效一次，复用标识的参数冲突被拒绝」「并发预占与后台扣减按账户串行，只有余额允许的操作成功」「用户只能读取本人账本，不能调整积分、读取预占或篡改流水」；工作台测试（`pnpm nx run aiao-media-workbench:test`）「撤掉角色以后，读工作台、团队频道、改成员和调积分都被拒」。
- **AC5**。两地各自发放和消费的实测是 2026-11-14 的记录，海外当时还有管理端。海外现在的 `/admin/` 是说明页，由 [cloudflare-assets.test.mjs](../../../scripts/release/cloudflare-assets.test.mjs)「发布后每个后台地址都是说明页，写明不能新装；升级 SQL 能下载，用户端照常」验证。

单元测试和数据库用例在 [2026-12-24 的 CI](https://github.com/aiao-io/aiao-media/actions/runs/51474819177) 里通过，`product-local.spec.mts` 在 [2026-12-23 的 CI](https://github.com/aiao-io/aiao-media/actions/runs/51464538975) 里通过。

## 实现文件

- [账本迁移](../../../infra/supabase/migrations/012-credits.sql) — 余额、不可变流水、预占与结算。
- 后台查询和调整积分的数据库函数：[032](../../../infra/supabase/migrations/032-console-functions.sql)、[035](../../../infra/supabase/migrations/035-console-operations.sql)。
- [积分 API](../../../apps/api/src/credits-api.ts)、只供旧入口兼容的[管理 API](../../../apps/api/src/admin-api.ts)。
- [后台用户页](../../../apps/admin/src/app/ops/users-page.ts)、[账号详情与积分流水](../../../apps/admin/src/app/ops/account-detail.ts)、[用户积分面板](../../../apps/web/src/app/credits-panel.ts)。
- [数据库契约](../../../scripts/product/credits-contract.test.mjs)、[真实本地验收](../../../scripts/product/test-credits-local.mjs)。

## References

- 2026-12-20 核对合并记录。上述范围内的实现随[上游 PR #269](https://github.com/aiao-io/rxdb/pull/269)合入，经 `acf9944` 迁入独立仓库。[本仓 PR #13](https://github.com/aiao-io/aiao-media/pull/13) 合入后仍通过集成检查。验收依据见本故事各项记录，发布范围不扩大。

- [MEDIA-US-108 平台积分生图与额度](../generation/MEDIA-US-108-platform-generation.md)
- [MEDIA-US-203 跨用户业务后台管理](MEDIA-US-203-business-admin.md)
- [D-19 登录用户经平台积分生图](../../decisions.md#d-19登录用户经平台积分生图移除用户自配供应商)
- [需求约定](../../CONVENTIONS.md)
