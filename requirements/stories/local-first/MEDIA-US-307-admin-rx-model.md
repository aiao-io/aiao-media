---
id: MEDIA-US-307
product: aiao-media
title: rx-model 驱动后台配置编辑
status: In Review
priority: High
epic: MEDIA-EPIC-004
created: 2026-11-15
updated: 2026-12-20
dependsOn: [MEDIA-US-208, MEDIA-US-306]
tags: [rx, rx-model, admin, angular, forms]
---

# 用户故事：rx-model 驱动后台配置编辑

## 作为/我想要/以便

**作为** 平台管理员

**我想要** 使用 `rx-model` 的列表、详情、表单和表格组件查看与编辑后台配置

**以便** 配置页面共享 AiaoRX 实体模型，支持离线编辑、校验、撤销和同步，不再维护一套手写远端状态机

## 范围边界

### In Scope

- 为模板、Provider Policy、平台模型和工作区配置定义共享领域实体、schema、关系和字段元数据。
- Admin 使用 `@aiao/rx-model-angular` 的 Entity List、Entity Detail、Entity Form、Entity Table 和 Query Builder。
- 页面读取和编辑本地 AiaoRX，保存后进入同步和 working-tree 捕获流程。
- 表单支持字段类型、必填、格式、权限、revision/CAS 和服务端错误显示。
- 列表、详情和编辑页面显示同步状态、冲突状态、未提交变更和最近一次提交。
- 复用 `@aiao/rx-model` 的跨框架领域接口；Angular 是本产品当前实现端，React/Vue 对称性由公共包继续保证。

### Out of Scope

- Auth 用户列表、封禁和 Auth Admin API 页面；这些操作由 MEDIA-US-208 的 Edge Function 专用动作负责。
- 完整 branch/commit projection 应用协议；该范围由 MEDIA-US-308 负责。
- 通过组件绕过 RLS 或使用 service role。
- 一次性把所有历史 Admin 页面重写；先覆盖配置领域。

## 验收标准

| #   | 前置条件                             | 操作                             | 预期结果                                                              | 状态 |
| --- | ------------------------------------ | -------------------------------- | --------------------------------------------------------------------- | ---- |
| 1   | 领域实体 schema 和 repository 已注册 | 打开配置列表、详情和编辑页       | 页面通过 AiaoRX repository 读取；不再以 Worker API 响应作为唯一状态源 | ✅   |
| 2   | 管理员打开模板或策略编辑页           | 修改字段并保存                   | 本地实体立即更新，校验错误可见，变更进入 working-tree                 | ✅   |
| 3   | 浏览器暂时断网                       | 查看和编辑已同步配置             | 已有数据可查看；允许的本地编辑不会丢失，恢复网络后进入同步队列        | ✅   |
| 4   | 配置字段为空、格式错误或超过限制     | 提交表单                         | `rx-model` 和实体 schema 提供明确错误；无效值不进入已提交状态         | ✅   |
| 5   | 另一个客户端先修改同一配置           | 当前管理员提交旧 revision        | 保存被 CAS/冲突策略拒绝或进入冲突态；页面显示可恢复信息，不静默覆盖   | ✅   |
| 6   | 当前账号无管理员权限或已撤权         | 打开或保存管理配置               | Supabase RLS/RPC 拒绝；页面不展示可操作的特权控件                     | ✅   |
| 7   | Admin 刷新或重新打开页面             | 恢复列表、筛选、详情和未提交状态 | 本地 AiaoRX 状态可恢复；不会因为页面刷新丢失已保存的本地变更          | ✅   |
| 8   | 配置变更已经提交并同步               | 查看详情和变更状态               | 页面能显示 branch、commit、同步状态和最近一次应用结果                 | ✅   |

状态符号：⬜ 未开始 / ⚠️ 进行中或有保留 / ✅ 通过。

## 当前实现证据

- 2026-12-20 在隔离浏览器从模板页重开策略页时观察到本机 SQLite 初始化提交被锁定。配置库仅在本地连接或启用工作树遇到锁占用时，销毁失败实例并重开同一个库一次。持续占用时提示重新读取，其他存储错误直接报告。关闭期间返回的实例不会再挂到当前账号。`pnpm --dir apps/admin exec vitest run --config vitest.config.mts src/app/admin-rx.spec.ts` 的 7 项测试通过，含锁冲突、磁盘错误和退出期间迟到的打开结果。未重放业务提交或更换库名。

- 2026-11-16 全部 AC 通过，进入 In Review；证据与边界见[配置同步交付记录](../../plans/config-sync-delivery-20261116.md)。
- 页面以当前账号独立的本地 AiaoRX 为显示与编辑状态，先打开本机库再同步；配置实体经 AiaoRX 变更日志按工作区双向同步（AC1、AC3、AC7）。
- 新增与编辑进入工作树，页面显示未提交修改数并提供提交入口；必填与格式错误在提交前可见，系统字段由页面固定且只读（AC2、AC4）。
- 其他设备先应用同一配置时，服务端以 PT409 拒绝，冲突在提交详情显示，本机修改与服务端记录都不被覆盖（AC5）。
- 撤权或权限未确认时 RLS/RPC 拒绝，页面不渲染列表、提交入口或特权按钮（AC6）。
- 提交详情显示分支、提交、同步状态、应用与发布结果，刷新后保持（AC8）。
- 验证：真实 AiaoRX 实体组件测试 9 项、状态组件 31 项、真实浏览器 e2e 3 项（含 WCAG 2.1 AA），既有后台 e2e 8 项回归通过。

## 交付阶段

| 阶段 | 范围                      | 关闭条件                              |
| ---- | ------------------------- | ------------------------------------- |
| A    | 共享领域实体和 repository | AC1、AC4 通过                         |
| B    | Angular Admin 配置页面    | AC2、AC3、AC6、AC7 通过               |
| C    | 同步和提交状态显示        | AC5、AC8 通过，并与 MEDIA-US-308 联调 |

## 技术笔记

模板和策略页从 [app.html](../../../apps/admin/src/app/app.html) 挂载配置编辑组件，通过 `@aiao/rx-model-angular` 的 Entity List 读取当前工作区的配置实体。媒体平台目录另有独立维护页面。

`rx-model` 只负责模型驱动的显示、编辑和交互，不改变 Supabase RLS、RPC 或 Edge Function 的权限边界。

## 实现文件

- [`aiao-io/rxdb: packages/rxdb-model/`](https://github.com/aiao-io/rxdb/tree/3e75ddd35af44a056dc4794555642fde17c15e35/packages/rxdb-model) — 跨框架实体模型和字段能力。
- [`aiao-io/rxdb: packages/rxdb-model-angular/`](https://github.com/aiao-io/rxdb/tree/3e75ddd35af44a056dc4794555642fde17c15e35/packages/rxdb-model-angular) — Angular 组件绑定。
- [配置编辑器](../../../apps/admin/src/app/admin-config-model.ts)和[本机配置库](../../../apps/admin/src/app/admin-rx.ts)。
- [共享配置实体](../../../packages/domain/src/media-config.ts)和[同步规则](../../../packages/domain/src/config-sync.ts)。

## References

- [架构评审](../../plans/supabase-first-architecture-review-20261115.md#71-使用-rx-model-做后台显示和编辑)
- [MEDIA-US-208 Supabase 后台直连与特权 Edge Function 边界](../account/MEDIA-US-208-supabase-admin-boundary.md)
- [MEDIA-US-306 后台服务 AiaoRX 双向同步](MEDIA-US-306-backend-rx-sync.md)
- [需求约定](../../CONVENTIONS.md)
