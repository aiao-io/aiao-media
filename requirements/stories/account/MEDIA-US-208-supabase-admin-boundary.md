---
id: MEDIA-US-208
product: aiao-media
title: Supabase 后台直连与特权操作边界
status: Done
priority: High
epic: MEDIA-EPIC-003
created: 2026-11-15
updated: 2026-12-22
dependsOn: [MEDIA-US-201, MEDIA-US-203]
tags: [supabase, auth, admin, database-function, rls]
---

# 用户故事：Supabase 后台直连与特权操作边界

## 作为/我想要/以便

**作为** 平台管理员

**我想要** 后台直接调用 Supabase；读账号库、封禁用户、调整他人积分这类特权操作，只在核对过管理员身份的数据库函数里完成

**以便** 每套部署的后台都能打开，不依赖额外的服务，同时浏览器拿不到平台级特权

## 范围边界

### In Scope

- Admin 使用 Supabase Auth 登录、刷新、退出和会话恢复。每次请求用续期后的令牌；另一个标签页退出或换账号后，不沿用旧身份。
- 模板、策略、任务、用量、积分等普通业务查询通过 PostgREST、受保护 view 或普通 RPC 直连 Supabase。
- 普通 RPC 从 `auth.uid()` 和管理员 membership 判断操作者，不信任浏览器传入的 `userId`、`p_actor` 或角色字段。
- 用户列表、封禁/解禁、任意账号的积分、操作记录和当前账号的注册信息，由数据库函数 `media_console_*` 提供。函数以定义者身份执行，先核对调用者是有效管理员，再读写允许的字段；不修改 `auth.users`。
- 封禁只停媒体访问，不在账号服务里限制登录，页面照实说明。以前设过的登录限制仍然显示。
- 联合部署的账号库由多个应用共用，不开放这组函数，用 `media_sso_admin_*`，只限本组织。
- 变更历史和变更通知按工作区所有者开放，与业务表的 RLS 同一口径。
- 「媒体平台」支持按条新增、修改和确认删除。修改积分沿用目标凭据，其余能力及图片配置保持可用。每次只发送目标变更，服务端分配内部标识和修订。批量 JSON 导入保留变更预览。
- 管理员写操作保留 `request_id` 幂等、revision/CAS 和审计记录。
- 旧 `/api/admin/*` 和 Edge Function `admin-api` 保留给旧版 Admin，直到线上没有它们的请求。

### Out of Scope

- 浏览器持有 secret/service role。
- 在账号服务里限制或解除登录。
- 重新设计积分账本、图片 Storage 或生成任务业务规则。
- 让普通 RPC 直接修改 `auth.users`。

## 验收标准

| #   | 前置条件                                                   | 操作                                                      | 预期结果                                                                                                          | 状态 |
| --- | ---------------------------------------------------------- | --------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- | ---- |
| 1   | Admin 使用有效 Supabase 账号                               | 登录、刷新页面、退出并重新登录                            | 全流程由 Supabase Auth 完成；不再调用 `/api/admin/login` 交换密码                                                 | ✅   |
| 2   | 管理员已登录                                               | 查询模板、策略、任务、用量或积分                          | 请求直接访问 PostgREST/RPC；响应受 RLS 和管理员授权约束                                                           | ✅   |
| 3   | 普通用户或匿名用户调用管理员 RPC                           | 伪造 `p_actor`、`userId` 或管理员字段                     | RPC 使用 `auth.uid()` 和数据库权限判断，伪造字段不能提升权限                                                      | ✅   |
| 4   | 有效管理员已登录                                           | 列出和查找账号、封禁/解禁、查看和调整他人积分、读操作记录 | 数据库函数核对管理员身份后执行，只返回允许的字段；浏览器只带用户 JWT，不接触 Auth Admin API                       | ✅   |
| 5   | 匿名、普通用户、已撤权管理员或 service role 调用同一组函数 | 请求用户列表、封禁、积分或操作记录                        | 全部拒绝；不执行任何写入                                                                                          | ✅   |
| 6   | 管理员重复提交同一写操作                                   | 使用相同 `request_id` 重放请求                            | 业务结果只生效一次，审计记录不重复                                                                                | ✅   |
| 7   | 构建 Admin 生产包                                          | 搜索浏览器 bundle 和网络请求                              | 不包含 secret/service role；浏览器只使用 publishable/anon 兼容 key 和用户 JWT；不再引用旧登录代理和 Edge Function | ✅   |
| 8   | 迁移切换期间旧 Admin 仍在线                                | 同时使用旧路径和新直连路径                                | 旧路径可按兼容策略工作；新路径结果与旧路径一致，切换完成后旧路径可删除                                            | ✅   |
| 9   | 登录时的令牌已过期；或另一个标签页退出、换了账号           | 继续操作                                                  | 前者用续期后的令牌，不用重新登录或刷新；后者停止操作并提示重新登录，不沿用旧身份                                  | ✅   |
| 10  | 管理员封禁一个账号                                         | 该账号使用媒体功能；查看用户列表                          | 媒体访问被拒，页面写明此账号仍可登录；以前设过的登录限制照样显示                                                  | ✅   |
| 11  | 两个账号各有工作区，或管理员已撤权、账号已停用             | 读变更历史、接收变更通知                                  | 只有工作区所有者读得到和收得到；撤权和停用后不再开放                                                              | ✅   |
| 12  | 从上一版升级的库、新装的库和联合部署                       | 执行升级包；数据库未升级时打开新版 Admin                  | 升级库与新装库结构一致，可重复执行；联合部署不开放 `media_console_*`；数据库版本过低时后台提示先升级              | ✅   |

状态符号：⬜ 未开始 / ⚠️ 进行中或有保留 / ✅ 通过。

全部 AC 在本地隔离环境通过。各套部署的数据库升级、新版 Admin 上线和旧入口下线仍待发布验收，见[实施计划阶段 0](../../plans/admin-workbench-20261222.md#阶段-0修现有后台)。

## 交付阶段

| 阶段 | 范围                          | 关闭条件                                    |
| ---- | ----------------------------- | ------------------------------------------- |
| A    | Admin Auth 统一和普通数据直连 | AC1–3 通过；旧登录代理无新调用方            |
| B    | 特权操作改由数据库函数提供    | AC4–5、AC7、AC9–12 通过；浏览器没有特权 key |
| C    | 幂等、审计和兼容路径下线      | AC6、AC8 通过；旧 `/api/admin/*` 无调用方   |

## 技术笔记

Admin 已通过 [console-session.ts](../../../apps/admin/src/app/console/console-session.ts) 直连 Supabase Auth；[product-client.ts](../../../apps/admin/src/app/product-client.ts) 的全部请求都是带用户 JWT 的 PostgREST/RPC。RPC 必须使用 `auth.uid()`、RLS 或等价的调用者身份检查，不接受浏览器传入的操作者。

`media_console_*` 读的是账号库里的全部账号，只适合账号库归媒体独用的部署。参数和返回与 `media_sso_admin_*` 一致，管理端按登录方式选用。

变更历史和变更通知的规则写在[迁移 031](../../../infra/supabase/migrations/031-change-owner-scope.sql)，覆盖平台参考 SQL 的默认实现。重放 `docker/sql` 的 02 或 04 之后要接着重放它。

## 当前实现证据

- **AC2、AC4、AC8、AC9**。[隔离浏览器用例](../../../apps/web-e2e/src/product-local.spec.mts)的「后台直连与兼容」一组，在一次性 Supabase 上运行生产版 Admin 和旧 Worker：两种入口读取同一管理员的 51 条积分流水，两页的内容和顺序一致；另一账号的空账本也一致；登录令牌过期后用续期的令牌继续操作，另一个标签页退出后停止。由 `pnpm nx run aiao-media-e2e:capability-supabase-e2e` 执行。
- **AC4、AC5、AC10–12**。[打包测试](../../../scripts/supabase/build-production-supabase-bundle.test.mjs)在 PGlite 里执行真实的安装包和升级包，覆盖越权、重放、并发修订、最后一名管理员、账号隔离、升级一致性，以及用平台替身执行 `media-sso.sql`。由 `pnpm nx run aiao-media:production-bundle-test` 执行。
- **AC11**。`pnpm nx run-many -t backend-rx-supabase-e2e sync-management-supabase-e2e -p aiao-media-e2e` 在真实 Realtime 上验证同一账号的其他设备照常收到通知，多设备同步、断线补拉和冲突处理不变。
- **AC7**。`pnpm nx run aiao-media-admin:bundle-security` 扫描生产静态产物，不含疑似凭据，也不再引用两条旧入口。浏览器用例同时核对所有业务请求都用公开 key 和当前管理员的 authenticated JWT，没有访问旧入口。
- **用量上限**。旧 Worker 和 Edge 的兼容入口探测是否有第 10,001 条再标记截断，单元测试覆盖两个边界。
- **发布待验**。旧 Web 客户端仍保有兼容调用。各部署切换后核实登录、业务读取与旧路径实际流量，再判断下线时间。

## 实现文件

- `apps/admin/src/app/console/console-session.ts` — 登录会话与续期。
- `apps/admin/src/app/console/console-account.ts` — 当前账号的角色和停用状态。
- `apps/admin/src/app/product-client.ts` — 业务直连与后台函数调用。
- `infra/supabase/migrations/032-console-functions.sql` — 后台函数。
- `infra/supabase/migrations/031-change-owner-scope.sql` — 变更历史与通知的范围。
- `deploy/self-sso-hosted/media-sso.sql` — 联合部署的授权。
- `apps/api/src/admin-api.ts` — 迁移期间旧 Worker 兼容入口。
- `infra/supabase/migrations/` — RLS、管理员 membership、RPC 和审计迁移。
- `infra/supabase/functions/admin-api/` — 旧版 Admin 用的 Edge Function，待下线。

## References

- 2026-12-20 核对合并记录。上述范围内的实现随[上游 PR #269](https://github.com/aiao-io/rxdb/pull/269)合入，经 `acf9944` 迁入独立仓库。[本仓 PR #13](https://github.com/aiao-io/aiao-media/pull/13) 合入后仍通过集成检查。验收依据见本故事各项记录，发布范围不扩大。

- [D-22 管理端改用共享工作台](../../decisions.md#d-22管理端改用共享工作台)：特权边界由 Edge Function 改为数据库函数。
- [架构评审](../../plans/supabase-first-architecture-review-20261115.md#4-后台直接调用-supabase但特权操作必须经过-edge-function)：最初采用 Edge Function 的理由。
- [MEDIA-US-201 Supabase 账号与资源授权](MEDIA-US-201-sessions.md)
- [MEDIA-US-203 跨用户业务后台管理](MEDIA-US-203-business-admin.md)
- [需求约定](../../CONVENTIONS.md)
