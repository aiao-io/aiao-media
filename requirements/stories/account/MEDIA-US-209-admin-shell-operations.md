---
id: MEDIA-US-209
product: aiao-media
title: 管理端新外壳与运营页
status: In Progress
priority: High
epic: MEDIA-EPIC-005
created: 2026-12-22
updated: 2026-12-24
dependsOn: [MEDIA-US-009, MEDIA-US-210]
tags: [admin, operations, credits, offline, workbench]
---

# 用户故事：管理端新外壳与运营页

## 作为/我想要/以便

**作为** Aiao Media 管理员  
**我想要** 在任何一套带管理端的部署上查账号、调积分、看任务和操作记录，并在换成工作台的管理端里继续做这些事  
**以便** 处理用户问题时不用直接操作数据库

换壳之前的症状：用户列表和积分流水显示原始时间戳和一串标识，积分增减要自己填正负号，改之前看不到结果；停用账号不用填原因；操作记录只有最近 100 条，不能翻页；请求失败时，已经读到的内容会被清掉。

## 范围边界

### In Scope

- 管理端换成模板的 Angular 外壳：品牌、菜单分组、主题、只留中文、`/admin/` 子路径和 CSP。
- 用户与积分、操作记录两个新页面；任务页、媒体平台页、账户页搬现有组件；测试账本拆成单独一页。
- 运营页是和工作台并列的普通路由，工作台出问题时仍能用。
- Cloudflare 部署的 `/admin/` 换成说明页。
- 联合部署统一调 `media_console_*`，账号范围限本组织。
- 离线外壳：管理端有自己的离线脚本 `/admin/offline-worker.js`，只管 `/admin/`；用户端的仍在站点根，两边的缓存和更新互不相干。

### Out of Scope

- 现有后台的取数方式和旧入口下线（[MEDIA-US-208](MEDIA-US-208-supabase-admin-boundary.md)，实施计划阶段 0）。
- 登录、成员和角色（[MEDIA-US-210](MEDIA-US-210-admin-members-sign-in.md)）。
- 提示词模板（[MEDIA-US-309](../local-first/MEDIA-US-309-template-workbench.md)）；能力目录、密钥页和新的任务列表（[MEDIA-US-310](../local-first/MEDIA-US-310-capability-workbench.md)）。
- 运营概览首页。候选后续工作，不参与本故事关闭。
- 模板的订单、用户端、邀请页、旧地址跳转和英文词条。
- 在账号服务里限制或解除登录；停用账号只停媒体访问。

## 验收标准

| #   | 前置条件                               | 操作                                                                           | 预期结果                                                                                                                                                                       | 状态 |
| --- | -------------------------------------- | ------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---- |
| 1   | 带 `/admin/` 前缀和 CSP 的正式产物     | 逐个刷新每个地址；在新标签页打开审计、变更请求、我的修改里的链接和复制出的链接 | 都停在 `/admin/` 下的对应页面，无权限页显示之前已经退出登录，刷新后回到登录页；控制台没有 CSP 报错；开发服务器也在 `/admin/` 下                                                | ✅   |
| 2   | 管理员已登录新管理端                   | 浏览菜单和各页面                                                               | 菜单按内容、能力、运营、协作、设置、开发分组；只有中文；现有 7 个主题可切换；没有订单、邀请等模板页面；「我的修改」页不放合并按钮                                              | ✅   |
| 3   | 账号、流水和操作记录超过一页           | 翻页、筛选用户，打开 `/operations`                                             | 由服务端分页，不要求本机有全部数据；时间按本机时区，状态和动作用中文；用户显示邮箱和名称，标识可复制                                                                           | ✅   |
| 4   | 在用户与积分页选中一个账号             | 增加或扣减积分、停用账号                                                       | 增和减是两个动作，提交前显示调整后的余额；停用和调整都要填原因并二次确认，不填或取消时数据不变                                                                                 | ✅   |
| 5   | 当前账号是管理员，另有一名管理员       | 停用自己，再停用另一名管理员                                                   | 两次都被拒；撤掉对方角色后才能停用                                                                                                                                             | ✅   |
| 6   | 运营页已加载数据                       | 断开后端后刷新列表，再恢复并点重试                                             | 失败时页面内容保留并出现重试按钮；重试后取到数据                                                                                                                               | ✅   |
| 7   | 命令服务已停，或工作台载入失败         | 打开用户页并停用一个账号                                                       | 页面能打开，停用生效                                                                                                                                                           | ✅   |
| 8   | 开着运营页和账户页的页签               | 退出后换另一个账号登录                                                         | 上一个账号的运营页和账户页页签已关闭，看不到其数据                                                                                                                             | ✅   |
| 9   | 编辑者账号                             | 查看菜单，直接访问 `/users`、`/tasks`、`/operations`                           | 菜单里没有这些页面；直接访问看不到数据                                                                                                                                         | ✅   |
| 10  | 现有任务、媒体平台、账户和测试账本功能 | 在新外壳里分别使用；用正式构建查看 `/dev-ledger`                               | 任务页、`/platforms`、账户页原有功能可用；测试账本只在本机测试模式显示，正式构建里没有入口                                                                                     | ✅   |
| 11  | 浏览器里装过用户端离线外壳             | 打开新管理端后让用户端断网冷启动，再联网做云同步                               | 管理端不注册站点根的 Service Worker；用户端冷启动和云同步不受影响                                                                                                              | ✅   |
| 12  | 变更请求里有别人写的脚本片段           | 打开该变更请求                                                                 | 内容按文本显示，脚本不执行                                                                                                                                                     | ✅   |
| 13  | Cloudflare 部署发版                    | 执行发版脚本，打开用户端、API 和 `/admin/`                                     | `/admin/` 是一页说明，写明暂时不能新装；用户端和 API 照常；升级 SQL 仍能下载；独立部署、联合部署和安装测试用的产物不变                                                         | ⚠️   |
| 14  | 换壳和 Cloudflare 说明页的改动         | 提交 PR 并运行需求门禁                                                         | 同一 PR 更新 MEDIA-US-203、206、207、007 中受影响的验收文字和证据，206、007 写明 Cloudflare 管理端部分由[路线图](../../roadmap.md)的哪条待办接收；门禁通过                     | ✅   |
| 15  | 联合部署，中央账号库里还有别的应用账号 | 媒体管理员列账号，并尝试停用、调整一个本组织之外的账号                         | 只列出本组织账号；对组织外账号的操作被拒                                                                                                                                       | ⚠️   |
| 16  | 联合部署已统一调用新函数               | 回退静态文件到上一版                                                           | 旧页面经 `media_sso_admin_*` 照常工作                                                                                                                                          | ⚠️   |
| 17  | 离线外壳已打开                         | 管理端和用户端各自断网冷启动                                                   | 两端都能打开，互不影响；管理端的 Service Worker 只覆盖 `/admin/`；工作台能看和改已取回本机的内容，运营页说明要联网并给重试；换版时不混用两版文件，退回或撤下管理端后不留旧页面 | ✅   |

验收证据：第 13 条的真实发版还没做；第 15、16 条用平台替身验过数据库部分，真实组织的账号和上一版静态文件要在联合部署上验。其余各条由下面的自动用例覆盖。

| 验收标准      | 用例                                                                                                                                                                                                | 复验命令                                                                              |
| ------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| AC 1–10       | `apps/web-e2e/src/workbench-shell.spec.mts`：正式构建、真实 Supabase 和命令服务；第 1 条的开发服务器地址另见 `scripts/dev/prepare-dev.test.mjs`                                                     | `pnpm nx run aiao-media-e2e:workbench-e2e`                                            |
| AC 2、12      | `apps/web-e2e/src/workbench-templates.spec.mts`：「我的修改」里没有合并按钮；别人写的脚本只当文字显示                                                                                               | `pnpm nx run aiao-media-e2e:workbench-e2e`                                            |
| AC 3–5、8、10 | `apps/web-e2e/src/product-local.spec.mts`                                                                                                                                                           | `pnpm nx run aiao-media-e2e:product-e2e`                                              |
| AC 3–6        | `apps/admin/src/app/ops/*.spec.ts`：翻页、停用要填原因、失败时保留内容                                                                                                                              | `pnpm nx run aiao-media-admin:test`                                                   |
| AC 3–5、9、15 | `scripts/supabase/build-production-supabase-bundle.test.mjs`：数据库函数的分页、权限和组织范围                                                                                                      | `pnpm nx run aiao-media:production-bundle-test`                                       |
| AC 10         | `apps/web-e2e/src/billing-supabase.spec.mts`：测试账本只在本机测试模式显示                                                                                                                          | `pnpm nx run aiao-media-e2e:capability-supabase-e2e`                                  |
| AC 11、17     | `apps/web-e2e/src/workbench-user.spec.mts`：两端断网冷启动，断网时改的内容联网后推送                                                                                                                | `pnpm nx run aiao-media-e2e:workbench-e2e`                                            |
| AC 13         | `scripts/release/cloudflare-assets.test.mjs`：说明页、升级 SQL 和其余产物；真实发版未做                                                                                                             | `pnpm nx run aiao-media:script-test`                                                  |
| AC 14         | [MEDIA-US-203](MEDIA-US-203-business-admin.md)、[206](MEDIA-US-206-credit-admin.md)、[207](MEDIA-US-207-admin-account-profile.md)、[007](../platform/MEDIA-US-007-installation.md) 的文字；需求门禁 | `pnpm nx run aiao-media:requirements-check`                                           |
| AC 17         | `apps/web-e2e/src/admin-offline.spec.ts`：范围、登录和退出后断网打开、开着旧页面换版、退回上一版、换成说明页                                                                                        | `pnpm nx run aiao-media-e2e:admin-offline-e2e`                                        |
| AC 17         | `apps/admin/scripts/*.test.mjs`、`scripts/release/package-admin.test.mjs`、`self-hosted-caddy.test.mjs`：离线脚本的生成、清理和响应头                                                               | `pnpm nx run aiao-media:script-test`、`pnpm nx run aiao-media:self-hosted-caddy-test` |
| AC 16         | 同一文件：上一版页面用的 `media_sso_admin_*` 参数和返回不变，升级后同名函数只有一份                                                                                                                 | `pnpm nx run aiao-media:production-bundle-test`                                       |
| AC 17         | `apps/web-e2e/src/sso-preview.spec.ts`：联合部署恢复登录后断网打开，和独立部署一样只说明要联网                                                                                                      | `pnpm nx run aiao-media-e2e:self-sso-hosted-e2e`                                      |

断网时沿用最近一次联网确认过的登录，最长到访问令牌到期（默认一小时）。

## 交付阶段

阶段编号沿用[实施计划](../../plans/admin-workbench-20261222.md#6-阶段)。

| 阶段         | AC    | 做完能看到什么           | 开工前需要                     |
| ------------ | ----- | ------------------------ | ------------------------------ |
| 3 管理端换壳 | 1–14  | 本地可用的新管理端       | 阶段 2                         |
| 6 上联合部署 | 15–16 | 联合部署上用同名运营函数 | 阶段 4                         |
| 7 清理       | 17    | 管理端断网也能打开       | 能力目录和联合部署两个阶段完成 |

## 技术笔记

- 运营页用 [MEDIA-US-208](MEDIA-US-208-supabase-admin-boundary.md) 的 `media_console_*`，阶段 3 给它们加余额、筛选和分页，新参数都带默认值，旧页面照样能调。账号范围由 `console_accounts()` 决定：独立部署是全部账号，联合部署在 `media-sso.sql` 里换成本组织有媒体权限的账号；漏跑这个文件时列表是空的，不会放宽。
- 运营页共用 `apps/admin/src/app/ops/remote-list.ts` 加 `rx-query-table`，服务端分页；没有用 `@aiao/rx-model` 的列表控制器，因为它翻页时先清掉已有的行。它们的路由排在工作台路由和兜底路由之前，菜单和权限按账户函数返回的角色判断；退出和换账号时由应用自己关这几页的页签。
- 子路径由协作包的 `setBasePath('/admin/')` 提供；外壳里没带前缀的链接由 `shell/base-path-links.ts` 补上。首页没有内联脚本，构建保留 `inlineCritical: false`。
- 工作台的浏览器验收自己起一个入口 `apps/web-e2e/scripts/workbench-origin.mjs`：托管正式构建，按 `deploy/self-hosted/Caddyfile` 返回响应头，并转发 `/collaboration-api/*` 和 Supabase。
- 协作包默认把离线脚本注册在站点根，会顶掉用户端的那一个，所以管理端用自己的。清单在打包时按文件内容生成；联网时页面总从服务器取，断网才用本机的；接口响应和账号资料都不存。部署上没有这个脚本了，浏览器下次联网打开后台时自己注销并清掉缓存。
- 需求文档里指向管理端源码的链接，随源码改动在同一 PR 里更新。

## 实现文件

各阶段的位置如下。

| 阶段 | 位置                                                                                           | 内容                                     |
| ---- | ---------------------------------------------------------------------------------------------- | ---------------------------------------- |
| 3    | `apps/admin/src/app/shell/`                                                                    | 外壳、菜单、权限守卫和子路径             |
| 3    | `apps/admin/src/app/console/`                                                                  | 登录会话和账户函数                       |
| 3    | `apps/admin/src/app/ops/`                                                                      | 用户与积分、操作记录、任务与用量         |
| 3    | `apps/admin/src/app/pages/`                                                                    | 登录、首次安装、媒体平台、账户和成员页面 |
| 3    | `infra/supabase/migrations/035-console-operations.sql`、`036-task-ledger.sql`                  | 余额、筛选、分页和任务列表               |
| 3    | `scripts/release/cloudflare-assets.mjs`、`deploy-local-first.mjs`                              | Cloudflare 发版前把管理端换成说明页      |
| 6    | `infra/supabase/migrations/035-console-operations.sql`、`deploy/self-sso-hosted/media-sso.sql` | 账号范围的默认版本和联合部署版本         |
| 7    | `apps/admin/scripts/offline-worker.js`、`build-offline-worker.mjs`                             | 管理端自己的离线脚本                     |
| 7    | `scripts/release/package-admin.mjs`                                                            | 打包时按文件内容生成离线清单             |

## References

- [D-22 管理端改用共享工作台](../../decisions.md#d-22管理端改用共享工作台)
- [实施计划](../../plans/admin-workbench-20261222.md)
- [需求约定](../../CONVENTIONS.md)
