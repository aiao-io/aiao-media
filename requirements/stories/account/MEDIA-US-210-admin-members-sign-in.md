---
id: MEDIA-US-210
product: aiao-media
title: 管理端成员、角色和登录
status: In Progress
priority: High
epic: MEDIA-EPIC-005
created: 2026-12-22
updated: 2026-12-24
dependsOn: [MEDIA-US-009]
tags: [admin, auth, roles, members, sso]
capabilities:
  - ref: rx:US-237
    integration: pending
  - ref: rx:US-239
    integration: pending
---

# 用户故事：管理端成员、角色和登录

## 作为/我想要/以便

**作为** 管理端成员  
**我想要** 按分到的角色登录和使用管理端  
**以便** 改内容、审核内容的人不必拿到用户和积分权限

换用工作台之前的症状：后台只有管理员一种身份。想让一个人只改提示词模板，也得给他用户和积分的全部权限；添加管理员要由部署者在数据库里操作。联合部署的管理端一刷新页面就要重新登录。

## 范围边界

### In Scope

- 能不能进后台由 `media_private.console_access()` 判断，能做什么由成员角色决定；读工作台、命令服务、直接调团队函数、运营函数四条路都接上这两层判断。
- 首名管理员初始化、直接添加成员、撤权、最后管理员保护、应急重新指定管理员。
- 成员角色只存 `rx_team.members`，「启用且有 manage」同步到 `media_admin_memberships`。
- 登录页、首次安装页、登录回调、`/preview` 页、登录守卫和无权限页。
- 成员与权限、添加成员、主干保护、用量配额页面。
- 联合部署用平台统一登录，管理端单独存一份登录状态。

### Out of Scope

- 新增角色或权限项；五种角色和六项权限由上游固定。
- 邀请链接和邮箱验证码登录。
- 在账号服务里限制或解除登录；停用账号只停媒体访问。
- 给被添加的成员发通知。
- 运营页本身（[MEDIA-US-209](MEDIA-US-209-admin-shell-operations.md)）。

## 验收标准

| #   | 前置条件                                                          | 操作                                                                                                          | 预期结果                                                                                                               | 状态 |
| --- | ----------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- | ---- |
| 1   | 工作台未初始化                                                    | 运行初始化命令，分别指定邮箱已验证和未验证的账号                                                              | 已验证账号成为首名管理员，未验证账号被拒；命令不需要账号服务的最高权限密钥                                             | ✅   |
| 2   | 旧管理员表里有已启用的管理员                                      | 初始化；之后撤掉其中一人的 manage                                                                             | 初始化时都加为成员；撤掉后 `media_admin_memberships` 随之停用，按这张表判断的积分、停用账号、媒体平台页和首次安装照常  | ✅   |
| 3   | 一个从没加过、邮箱已验证且未停用的账号                            | 添加为成员，移出，再添加一次                                                                                  | 两次添加都成功；另用邮箱未验证或已停用的账号添加被拒                                                                   | ✅   |
| 4   | 非管理员账号                                                      | 直接调 `media_console_add_member`、`rx_team_*` 写函数（`rx_team_leave` 除外，成员可以自己退出），直接写邀请表 | 全部被拒；管理员从浏览器写邀请表也被拒                                                                                 | ✅   |
| 5   | 除目标外的其他管理员账号都已停用                                  | 撤掉或降级目标管理员                                                                                          | 被拒，目标保留管理员角色                                                                                               | ✅   |
| 6   | 新添加的管理员能读工作台并调整积分                                | 撤掉其角色后，读工作台、订阅团队频道、发命令、直接调 `rx_team_*`                                              | 四条路都被拒；撤权前调积分成功，撤权后被拒                                                                             | ✅   |
| 7   | 一个成员账号已被停用                                              | 进后台、读工作台、发命令、调运营函数；再登录账号服务                                                          | 后台四项都被拒；账号服务登录不受限                                                                                     | ✅   |
| 8   | 编辑者或审核者账号                                                | 调 `media_console_identity`、`media_console_account` 和其他运营函数                                           | 前两个返回本人身份和角色；要求管理员的函数被拒                                                                         | ✅   |
| 9   | 联合部署里最后一名管理员在平台侧失去 `workspace:admin`            | 分别用数据库属主和普通角色执行重新指定管理员的命令                                                            | 属主执行成功，新管理员能进后台；普通角色执行失败                                                                       | ⚠️   |
| 10  | 独立部署或本地环境                                                | 分别在未初始化、有资格账号、无资格账号三种情况下打开管理端                                                    | 依次进入首次安装页、用邮箱密码登录后进后台、显示无权限页并退出                                                         | ✅   |
| 11  | 未登录                                                            | 打开登录页、首次安装页、登录回调和 `/preview`                                                                 | 页面在登录守卫之外，能打开且不套后台外壳                                                                               | ✅   |
| 12  | 命令服务已停                                                      | 打开管理端并登录                                                                                              | 公开配置从 `/api/installation` 读，仍能登录                                                                            | ✅   |
| 13  | 合并者、审核者、只读三个账号                                      | 经命令接口分别尝试编辑、审核、合并，再打开成员页                                                              | 合并者能改、审、合；审核者能审核和评论，不能编辑或合并；只读只能看内容和协作记录，不能评论；三者都打不开管理员的设置页 | ✅   |
| 14  | 主干保护为「需要审核」                                            | 管理员审核自己提交的变更请求                                                                                  | 被拒；另一名有审核权限的成员能审核                                                                                     | ✅   |
| 15  | 只有一名管理员                                                    | 从主干保护页的提示进入下一步；浏览设置菜单                                                                    | 能走到「添加成员」并添加成功；菜单和各处提示里没有邀请入口                                                             | ✅   |
| 16  | 联合部署                                                          | 从统一登录进后台，刷新页面                                                                                    | 回调是 `/admin/auth/callback`；刷新后仍在登录状态                                                                      | ⚠️   |
| 17  | 联合部署，两个标签页分别开用户端和管理端                          | 任一端退出、续期、换账号                                                                                      | 另一端的登录状态不变                                                                                                   | ⚠️   |
| 18  | 联合部署，第一次进后台                                            | 分别在平台登录还有效和已过期时从用户端进后台                                                                  | 有效时跳转后不用再输密码；过期时要求重新登录一次                                                                       | ⬜   |
| 19  | 联合部署                                                          | 用中央登录、别的子应用、已撤权用户、切到别的组织四种令牌访问                                                  | 读取接口、团队频道、命令服务、`rx_team_*` 函数全部拒绝                                                                 | ⚠️   |
| 20  | 联合部署，账号有平台管理权限但没在 `media_admin_memberships` 启用 | 初始化工作台前后分别做管理员操作                                                                              | 初始化前按平台权限放行；初始化后被拒                                                                                   | ✅   |
| 21  | 联合部署，管理员打开「添加成员」                                  | 查看候选人                                                                                                    | 只列出组织里有 `workspace:admin` 的账号                                                                                | ✅   |
| 22  | 联合部署，列表有 1000 行                                          | 以成员身份读取                                                                                                | 读取不超过 200 ms                                                                                                      | ⬜   |
| 23  | 联合部署登录状态单独保存的改动                                    | 提交 PR 并运行需求门禁                                                                                        | 同一 PR 把 [MEDIA-US-008](../platform/MEDIA-US-008-self-sso-hosted.md)「Admin 会话不持久化」改成当前要求；门禁通过     | ✅   |

验收证据：第 9、16、17、19 条用平台替身验过，真实平台上的登录、续期、撤权和令牌要在联合部署上验；第 18 条是平台自己的登录页，还没有验。第 22 条没有达到：替身平台上成员读 1000 行协作审计用了 1.1～2.8 秒（本机负载很高，`joint.test.mjs`「210 AC22」每次都量），等协作包改成每条语句只判断一次权限。其余各条由下面的自动用例覆盖。

| 验收标准       | 用例                                                                                                                                                            | 复验命令                                         |
| -------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------ |
| AC 1–9、13、14 | `apps/workbench/test/stack/install.mjs`、`members.mjs`：一次性环境里的真实数据库、账号服务和命令服务；第 9 条只含独立部署                                       | `pnpm nx run aiao-media-workbench:stack-test`    |
| AC 1–7、9      | `scripts/supabase/workbench-members.test.mjs`：成员同步、前置触发器、最后管理员保护；团队的写函数逐个试                                                         | `pnpm nx run aiao-media-workbench:test`          |
| AC 8           | `scripts/supabase/build-production-supabase-bundle.test.mjs`：编辑者调不了要求管理员的函数                                                                      | `pnpm nx run aiao-media:production-bundle-test`  |
| AC 10–15       | `apps/web-e2e/src/workbench-members.spec.mts`：在管理端里登录、加成员、审核                                                                                     | `pnpm nx run aiao-media-e2e:workbench-e2e`       |
| AC 11          | `apps/admin/src/app/app.routes.spec.ts`、`shell/auth-gate.spec.ts`                                                                                              | `pnpm nx run aiao-media-admin:test`              |
| AC 9、19～21   | `scripts/supabase/workbench-joint.test.mjs`：平台权限收回以后不算管理员，应急指定只能由属主执行；外来令牌和不是成员的账号都被拒；启用前后的管理员判断；候选成员 | `pnpm nx run aiao-media-workbench:test`          |
| AC 19          | `apps/workbench/test/stack/joint.test.mjs`：同样的令牌访问读取接口、团队频道、命令服务和团队函数                                                                | `pnpm nx run aiao-media-workbench:stack-test`    |
| AC 16、17      | `apps/web-e2e/src/sso-preview.spec.ts`：回调、刷新恢复，两端各自退出、续期和换账号                                                                              | `pnpm nx run aiao-media-e2e:self-sso-hosted-e2e` |
| AC 21          | `apps/admin/src/app/console/add-member.spec.ts`、`pages/add-member-page.spec.ts`：只列候选账号，没有平台权限时说明原因                                          | `pnpm nx run aiao-media-admin:test`              |
| AC 23          | [MEDIA-US-008](../platform/MEDIA-US-008-self-sso-hosted.md) 的范围；需求门禁                                                                                    | `pnpm nx run aiao-media:requirements-check`      |

已装好的站点上，打开首次安装页、`/preview` 或不带授权码的登录回调，会再转到登录页。

## 交付阶段

阶段编号沿用[实施计划](../../plans/admin-workbench-20261222.md#6-阶段)。

| 阶段         | AC    | 做完能看到什么             | 开工前需要          |
| ------------ | ----- | -------------------------- | ------------------- |
| 2 工作台后端 | 1–9   | 成员、角色和进后台判断可用 | 阶段 1              |
| 3 管理端换壳 | 10–15 | 按角色登录和使用本地管理端 | 阶段 2 的数据库部分 |
| 6 上联合部署 | 16–23 | 统一登录下可用             | 阶段 4              |

## 技术笔记

- 独立部署的 `console_access()` 要求账号存在且未停用；联合部署还要求当前令牌属于本应用且有 `workspace:admin`。
- 邀请函数的执行权不能收回（安装器每次核对这份授权），用成员表和邀请表的前置触发器拦截浏览器写入。
- `media_admin_authorized()` 的两个重载不改，积分、停用账号、平台配置和安装向导继续用；联合部署的版本在工作台启用以后还要求他是工作台的管理员。
- 添加成员先插入停用的成员行（带邮箱），再调上游 `rx_team_set_permissions`；退出过的账号按已有的行处理。
- 联合部署的管理端用 `<应用标识>-admin` 作登录状态的存储键和标签页广播键；向平台登录和换会话仍用登记的应用标识。
- 会话层用协作包提供的 `createClient`、`signIn(action)` 和 `registerAuthSession()`，由 `apps/admin/src/app/console/console-session.ts` 接上。
- 1000 行读取超过 200 ms 时，把判权改成每条语句只算一次。

## 实现文件

各阶段的位置如下。

| 阶段 | 位置                                                                                       | 内容                                           |
| ---- | ------------------------------------------------------------------------------------------ | ---------------------------------------------- |
| 2    | `infra/supabase/migrations/034-workbench-foundation.sql`                                   | `console_access()`、`media_console_identity()` |
| 2    | `infra/supabase/workbench/10-host-admission.sql`、`20-member-guards.sql`、`30-members.sql` | 进后台判断、前置触发器、成员同步与添加成员     |
| 2    | `infra/supabase/workbench/60-lifecycle.sql`                                                | 启用、重新指定管理员与回退                     |
| 2    | `apps/workbench/src/commands.ts`、`workspace.ts`                                           | `init` 和 `reappoint-admin` 子命令             |
| 3    | `apps/admin/src/app/pages/`、`console/`、`shell/auth-gate.ts`                              | 登录页、会话、守卫和成员页面                   |
| 6    | `deploy/self-sso-hosted/media-sso.sql`                                                     | 联合部署的进后台、候选成员和管理员判断         |
| 6    | `apps/admin/src/app/console/console-session.ts`                                            | 联合部署的登录状态，和用户端分开存             |

## References

- [D-22 管理端改用共享工作台](../../decisions.md#d-22管理端改用共享工作台)
- [实施计划](../../plans/admin-workbench-20261222.md)
- [需求约定](../../CONVENTIONS.md)
