---
id: MEDIA-US-205
product: aiao-media
title: 平台支付、退款与生产运维
status: In Progress
priority: High
epic: MEDIA-EPIC-003
created: 2026-10-30
updated: 2026-12-24
dependsOn: [MEDIA-US-203]
tags: [product-completion]
---

# 用户故事：平台支付、退款与生产运维

## 作为/我想要/以便

**作为** 图片创作者或产品运营者  
**我想要** 使用平台支付、退款与生产运维  
**以便** 在本地优先的边界下完成创作、数据管理和运营

## 当前决定

2026-12-20 按 [D-21](../../decisions.md#d-21移动与支付的隔离验收) 重新评审。沿用一次性积分包与未消费积分的整单退款，限本机开发、模拟支付回执与隔离验收。独立测试账本不发放现行 Supabase 生图积分。正式服务继续由[后台积分管理](MEDIA-US-206-credit-admin.md)发放积分。D-17 暂缓前的证据保留在[产品交付计划](../../plans/product-completion-20261030.md#已有证据)。

## 范围边界

### In Scope

- 用户查看测试报价、创建 Checkout、查看测试余额和流水。管理员调价、查看订单与预算、申请全额退款并审计。测试账本独立核对，禁止影响现有生图任务。
- 真实购买、消费、退款和对账保留为 AC6，需另行批准后实施和验收。

### Out of Scope

- 未承诺的其他操作系统、自动更新、图片文件跨设备同步和任意历史版本迁移。
- 通过模拟结果替代正式供应商、支付、签名公证或真实设备证据。

## 验收标准

| #   | 前置条件                       | 操作                             | 预期结果                                                                               | 状态 |
| --- | ------------------------------ | -------------------------------- | -------------------------------------------------------------------------------------- | ---- |
| 1   | 价格和商户已配置               | 创建 Checkout 并修改积分包价格   | 订单保存原价与币种，商户 Key 仅在服务端                                                | ✅   |
| 2   | 收到支付通知                   | 伪造签名、过期通知或重复支付事件 | 原始正文验签、金额校验，成功跳转不入账，重复仅入账一次                                 | ✅   |
| 3   | 订单已支付                     | 退款、失败、未知结果和重复回执   | 先冻结未消费积分，未知不释放，不重复退款或记账                                         | ✅   |
| 4   | 管理员有效、已撤权或账号被禁用 | 操作任务、策略、价格或退款       | 每次独立授权，敏感操作有操作者和审计                                                   | ✅   |
| 5   | 测试账本和平台生图任务均有数据 | 查看测试账本页和「任务与用量」页 | 测试账本单独一页，不与生图积分流水混在一起；不暴露私有提示词或 Key，预算预占不冒充账单 | ✅   |
| 6   | 正式支付商户与生产服务就绪     | 真实购买、消费、退款和对账       | 支付与退款可实际结算、幂等且金额一致                                                   | ⬜   |

## 技术笔记

### 隔离验收与复验

- `node --test apps/api/test/platform*.test.ts` 使用本机 Worker 路由、内存 SQLite、模拟 Auth 和 Stripe。无需账号或商户配置。AC1–2 核对原价重试、过时报价拒绝、原始字节验签、时间窗、金额、异步付款、支付凭证唯一归属与重放。AC3 核对先冻结、未知时保持冻结、同步成功后异步重复通知、失败退回和重复回执。AC4–5 核对禁用、撤权、操作人、流水、预算预占与私有字段隔离。
- `pnpm nx run-many -t test -p aiao-media aiao-media-admin --parallel=1` 复验账号切换后丢弃旧入口、同一请求重试、后台退款确认和撤权。
- 本地浏览器回归 `pnpm exec playwright test -c apps/web-e2e/local-first.config.ts --grep 本机支付必须显式开启` 在构建离线资产后执行。模拟账号和商户，核对跳转不入账、已入账订单移除结账链接、生图积分不变。
- `pnpm nx run aiao-media-e2e:capability-supabase-e2e` 的[支付用例](../../../apps/web-e2e/src/billing-supabase.spec.mts)用两个独立浏览器会话登录一次性 Supabase，实际调用本机 Worker 和 SQLite 订单库。管理员把 20 积分报价从 USD 5 调为 USD 6，原单按 USD 5 入账。重复发送同一签名通知后只有一条购买流水。退款后测试余额从 20 归零，管理员审计可查，生图积分表没有新增流水。撤权后接口返回 403，后台不再显示测试账本的内容。商户请求由[本机替身](../../../apps/web-e2e/scripts/capability-provider.mjs)校验并响应，未访问外部结账页面，不计入 AC6。
- 验收界面只在回环地址带 `?billing=test` 时显示。登录隔离账号后从 `/providers?billing=test` 打开「我的账号」，后台打开 `/admin/dev-ledger?billing=test`（菜单「开发 › 测试账本」），手动刷新测试账本。使用带 `MEDIA_PLATFORM` 绑定的本地 Wrangler Worker，连接隔离账号服务。Worker 需同时设置 `MEDIA_BILLING_MODE=test`、测试商户配置 `MEDIA_STRIPE_SECRET_KEY` 和测试通知签名配置 `MEDIA_STRIPE_WEBHOOK_SECRET`。仅服务端读取配置。本轮使用测试替身，未连接 Stripe。
- 测试命名空间 `billing-test-v1` 与历史订单分离。跳转不入账，通知核对订单后入账。退款结果未知时按原单查看状态，等待匹配回执，不重发。真实商户对账、生产授权与生图账本衔接均未验收。

## 实现文件

- [测试账本契约](../../../packages/api-contracts/src/billing.ts)
- [用户积分面板](../../../apps/web/src/app/credits-panel.ts)
- [测试账本页](../../../apps/admin/src/app/ops/dev-ledger-page.ts)
- [本机路由](../../../apps/api/src/local-first-worker.ts)
- [platform-api.ts](../../../apps/api/src/platform-api.ts)
- [platform-coordinator.ts](../../../apps/api/src/platform-coordinator.ts)

## References

- [实施和证据](../../plans/product-completion-20261030.md)
