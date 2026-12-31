---
id: MEDIA-US-009
product: aiao-media
title: 工作台命令服务、数据库安装和部署
status: In Progress
priority: High
epic: MEDIA-EPIC-005
created: 2026-12-22
updated: 2026-12-24
dependsOn: [MEDIA-US-006]
tags: [admin, workbench, deployment, database, self-hosted, sso]
capabilities:
  - ref: rx:US-321
    integration: pending
  - ref: rx:US-322
    integration: pending
---

# 用户故事：工作台命令服务、数据库安装和部署

## 作为/我想要/以便

**作为** 部署维护者  
**我想要** 把工作台的数据库对象和命令服务装进现有部署，能重复安装，出问题能回退  
**以便** 管理员可以协作改内容，用户端和云同步不受影响

换用工作台之前的症状：每个管理员改的是自己工作区里的一份草稿，互相看不见，也没有地方送审。独立部署和联合部署里没有共享数据区，也没有经手推送、审核和合并的服务。

## 范围边界

### In Scope

- 全部 `@aiao/*` 包升到同一个版本（单独发版的 `@aiao/platform-auth` 除外），协作包以文件安装（[D-22](../../decisions.md#d-22管理端改用共享工作台)）；管理端换成协作模板的外壳，仍在 `/admin/` 下，首屏不超限。
- 工作台数据库的安装命令：团队 SQL、协作包迁移、媒体工作台 SQL 和断言按顺序执行，能重复执行；本地开发脚本与它兼容。
- 命令服务：用 `admin_collaboration` 角色直连数据库，不持有签名密钥，按令牌无效、没有后台资格、后端连不上分别返回错误。
- 运维子命令：安装（含断言）、设置命令服务口令、核对、回退、初始化、导入模板、设置主干保护、重新指定管理员、登记数据模式（先演练再登记）、清空。
- 本地一条命令带起全部服务和三个预置账号。
- 独立部署和联合部署的安装、发版顺序、入口转发、静态缓存和回退，以及安装文档。
- 构建产物不含服务端密钥。

### Out of Scope

- 成员、角色和登录（[MEDIA-US-210](../account/MEDIA-US-210-admin-members-sign-in.md)）；管理端页面（[MEDIA-US-209](../account/MEDIA-US-209-admin-shell-operations.md)）。
- 提示词模板和能力目录的发布、停写与导入规则（[MEDIA-US-309](../local-first/MEDIA-US-309-template-workbench.md)、[MEDIA-US-310](../local-first/MEDIA-US-310-capability-workbench.md)）。
- Cloudflare 部署的命令服务和管理端。联合部署的归 [MEDIA-US-010](MEDIA-US-010-cloudflare-joint.md)。用自己账号服务的现有站点是候选后续阶段，需要先接上 Edge Function 入口的令牌校验和检查规则、升级那边的数据库，并解除以前在账号服务里设过的登录限制；不参与本故事关闭。

## 验收标准

| #   | 前置条件                                       | 操作                                                                       | 预期结果                                                                                                                                                | 状态 |
| --- | ---------------------------------------------- | -------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- | ---- |
| 1   | 上游包已发布到 npm，协作包文件已在 `vendor/`   | 升级依赖，检查依赖树，跑全仓 lint、typecheck、test、build                  | 依赖树里只有一份 `@aiao/rx`，全部 `@aiao/*` 同一版本（单独发版的 `@aiao/platform-auth` 除外）且版本检查覆盖协作包；四项全部通过，含用户端、桌面端和 API | ✅   |
| 2   | 管理端已换成协作模板的外壳                     | 分别用正式构建和开发服务器打开 `/admin/`                                   | 两种方式都能打开；首屏包不超过 3 MB                                                                                                                     | ✅   |
| 3   | 同一个本地库                                   | 依次安装、再安装、回退、再安装                                             | 四步全部成功，每次安装后断言全过                                                                                                                        | ✅   |
| 4   | 已安装工作台                                   | 把媒体改过的权限函数换回默认，或给 `admin_collaboration` 多授一项权限      | 断言失败并指出原因，命令服务不启动                                                                                                                      | ✅   |
| 5   | 本地库里已有工作台                             | 再跑一次本地迁移脚本                                                       | 不重放会给整个 `public` 授权的上游同步 SQL，同一条命令最后执行工作台安装；媒体版本的权限函数保持不变                                                    | ✅   |
| 6   | 普通账号不是成员                               | 读工作台数据、调团队函数，再推送自己的作品记录                             | 前两项读不到或被拒；推送照常成功；用户端同步用例全过                                                                                                    | ✅   |
| 7   | 命令服务运行中                                 | 分别用无效令牌、有效但没有后台资格的令牌请求，再断开 PostgREST 请求        | 依次返回 401、403、503；没有后台资格的账号看到原因，不会被当成登录失效                                                                                  | ✅   |
| 8   | 命令服务已部署                                 | 从外部访问 `/collaboration-api/*` 下的各类路径，检查服务配置和端口         | 只转发 `config`、`teams`、`workspaces` 三类路径，健康检查外部访问不到；服务端口不直接对外开放；配置里没有签名密钥                                       | ✅   |
| 9   | 数据模式已改：新增实体，或已有字段的约束有变化 | 不登记新编号时让成员编辑；先演练、再登记后重试                             | 登记前不能编辑；演练不改数据；登记后可以编辑。给已登记的实体加必填或不可空的字段时，生成清单这一步就拒绝                                                | ✅   |
| 10  | 一个本地或测试环境、一个其他环境               | 分别执行清空                                                               | 本地和测试环境清空成功；其他环境拒绝执行，数据不变                                                                                                      | ✅   |
| 11  | 全新本地环境                                   | 执行 `pnpm nx dev aiao-media`                                              | 一条命令带起全部服务，预置管理员、编辑者、审核者三个账号；不占 8088 端口                                                                                | ✅   |
| 12  | 独立部署数据库的副本                           | 完整演练安装，再停命令服务、执行回退 SQL、静态文件换回上一版               | 安装和回退都成功；协作表保留；用户端云同步照常                                                                                                          | ⚠️   |
| 13  | 独立部署，仓库配置与服务器已对齐               | 按备份、媒体升级、工作台安装和断言、初始化、启动服务、导入、换静态文件上线 | 初始化把主干保护设为「无需审核」；管理端能打开，用户和积分页可用；用户端同步用例通过，控制台没有 CSP 报错                                               | ⚠️   |
| 14  | 独立部署已上线过工作台                         | 再发一版                                                                   | 初始化这一步换成登记数据模式；不重复导入模板，已有的主干内容保留                                                                                        | ⚠️   |
| 15  | 独立部署已上线                                 | 经入口发送接近 4 MiB 和超过 5 MiB 的请求体，检查命令服务的资源限额         | 接近 4 MiB 的请求通过；超过 5 MiB 的在入口被拒；命令服务内存限额 256 MB，和数据库在同一内部网络                                                         | ⚠️   |
| 16  | 独立部署已上线                                 | 两次进后台；请求一个不存在的带哈希脚本                                     | 带哈希的脚本长期缓存，第二次不重新下载；不存在的脚本返回 404，不返回首页 HTML                                                                           | ⚠️   |
| 17  | 空环境                                         | 按更新后的安装文档全新部署                                                 | 文档含工作台安装、初始化和命令服务三步，照做能进后台；[MEDIA-US-007](MEDIA-US-007-installation.md) 在同一 PR 里更新                                     | ✅   |
| 18  | 命令服务和管理端已构建                         | 对两份产物做密钥扫描                                                       | 都不含服务端密钥、数据库连接串和角色口令                                                                                                                | ✅   |
| 19  | 联合部署打包产物                               | 执行升级 SQL；再注入一个中途失败                                           | 升级和 `media-sso.sql` 在一个文件、一个事务里，`media-sso.sql` 排在最后；中途失败整体回滚                                                               | ✅   |
| 20  | 联合部署安装前                                 | 和平台侧确认中央数据库里工作台的名字、同步表和变更频道有没有人在用         | 有确认记录；有别的应用在用或确认不了时不在中央库安装，改给协作数据单独建库并重做发布方式                                                                | ⬜   |
| 21  | 联合部署已确认可安装                           | 执行升级、安装和断言，指定首名管理员初始化，启动服务，导入，换静态文件     | 入口能访问命令服务和工作台所需的视图、函数；从统一登录进后台可用；灵感页的模板数与上线前一致；用户端同步用例通过；数据库连接串用只读文件                | ⚠️   |
| 22  | 联合部署数据库的副本                           | 停命令服务，执行回退 SQL，静态文件换回上一版                               | 管理员判断回到只看平台权限，不用重跑 `media-sso.sql`；协作表保留                                                                                        | ⚠️   |

验收证据：第 12～16 条的前提是独立部署，目前只在一次性环境里按同样的配置验过，还没有真实部署的记录；第 20 条要平台侧确认；第 21、22 条在一次性环境里验过，平台是替身，登录、入口、网关和中央库的副本要在真实的联合部署上验。其余各条由下面的自动用例和演练覆盖。

| 验收标准            | 用例                                                                                                                                                                                                 | 复验命令                                                                                           |
| ------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| AC 1                | `scripts/ci/rx-version.spec.mjs`：锁文件里只有一份 `@aiao/rx`，版本一致；lint、typecheck、test、build 在 CI 的 `main` 和 `desktop-native`                                                            | `pnpm nx run @aiao-media/product:test`                                                             |
| AC 2、7、13、14、16 | `apps/web-e2e/src/workbench-shell.spec.mts`：正式构建、真实 Supabase 和命令服务，内容安全策略取自 `deploy/self-hosted/Caddyfile`                                                                     | `pnpm nx run aiao-media-e2e:workbench-e2e`                                                         |
| AC 3–10、12         | `apps/workbench/test/stack/install.mjs`、`lifecycle.mjs`：安装、核对、回退、登记、清空，第 12 条只含数据库部分                                                                                       | `pnpm nx run aiao-media-workbench:stack-test`                                                      |
| AC 6                | 用户端同步用例，库里先装好工作台                                                                                                                                                                     | `pnpm nx run aiao-media-e2e:sync-management-supabase-e2e`                                          |
| AC 7、9、11、15     | `apps/workbench/src/service.test.ts`、`commands.test.ts`：错误码、请求体上限、新实体登记前后                                                                                                         | `pnpm nx run aiao-media-workbench:test`                                                            |
| AC 8、15、16        | `scripts/release/self-hosted-caddy.test.mjs`：用真的 Caddy 跑部署用的配置                                                                                                                            | `pnpm nx run aiao-media:self-hosted-caddy-test`                                                    |
| AC 8、15            | `scripts/release/self-hosted-config.test.mjs`：命令服务的网络、端口、内存限额和它拿得到的密钥                                                                                                        | `pnpm nx run aiao-media:script-test`                                                               |
| AC 2、11            | 从空环境执行 `pnpm nx dev aiao-media`：三个账号的角色、主干保护、命令服务、11 条模板和 8088 端口都核对过；2026-12-24 在本机做的，不在 CI 里                                                          | `pnpm nx dev aiao-media`                                                                           |
| AC 12–17            | `scripts/release/self-hosted-install.test.mjs`：在空的 Linux 机器上照安装文档从头装到能进后台，再升级、启用和停用能力发布、回退、重新启用                                                            | CI 的 `self-hosted`；本机用 `pnpm nx run aiao-media:self-hosted-install-test`，只能在 Linux 上跑   |
| AC 18               | `scripts/release/bundle-secrets.mjs`                                                                                                                                                                 | `pnpm nx run-many -t bundle-security -p aiao-media-workbench aiao-media-admin`                     |
| AC 19               | `scripts/supabase/build-production-supabase-bundle.test.mjs`：停在 30、32、33、36、37 的库都一次升完，重跑结果相同；中途或最后失败时整个退回。发布包里的那一份另由 `joint.test.mjs` 用真的 psql 执行 | `pnpm nx run aiao-media:production-bundle-test`、`pnpm nx run aiao-media-workbench:stack-test`     |
| AC 20               | `scripts/supabase/workbench-name-guard.test.mjs`：数据库里看得到的占用会逐条列出并停下；看不到别的应用的浏览器代码，所以还要平台侧确认                                                               | `pnpm nx run aiao-media-workbench:test`                                                            |
| AC 21、22           | `apps/workbench/test/stack/joint.test.mjs`、`scripts/supabase/workbench-joint.test.mjs`：升级、安装、初始化、启动服务和回退；`deploy/self-sso-hosted/caddy.test.mjs`：入口放行和拒绝的路径           | `pnpm nx run aiao-media-workbench:stack-test`、`pnpm nx run aiao-media:self-sso-hosted-caddy-test` |

命令服务自己的上限是 4 MiB，超过时推送回 413，其余命令回 409。

## 交付阶段

阶段编号沿用[实施计划](../../plans/admin-workbench-20261222.md#6-阶段)。

| 阶段             | AC    | 做完能看到什么               | 开工前需要               |
| ---------------- | ----- | ---------------------------- | ------------------------ |
| 1 新版包和协作包 | 1–2   | 换成协作模板外壳的管理端     | 上游发布                 |
| 2 工作台后端     | 3–11  | 本地装好工作台，命令服务可用 | 阶段 1                   |
| 4 上独立测试环境 | 12–18 | 独立部署上可日常使用         | 管理端换壳               |
| 6 上联合部署     | 19–22 | 统一登录下可用               | 阶段 4、联合部署测试环境 |

阶段 1 编译或首屏体积过不了时停下来，和上游一起解决，不进入后面的阶段。独立部署准备停用时，跳过阶段 4 的上线，打包、导入和文档并入阶段 6。

## 技术笔记

- 数据库安装顺序：团队 SQL 01～07（`@aiao/rx-plugin-team`）、协作包的 21 个通用迁移、`infra/supabase/workbench/` 下的媒体 SQL、断言。它排在现有升级链之后执行，用现有对象的属主 `supabase_admin`。
- 不装 6 个示例业务迁移。`public` 里的媒体函数不直接写 `rx_team.`，逻辑放进 `media_private`。
- 断言至少包括：权限函数是协作包宿主模式的版本，准入函数是媒体版本；非成员读不到工作台数据，视图和协作包的读取函数用的不是同一个判定，要分别试；普通账号能照常推送作品记录；`admin_collaboration` 没有多余权限；停写的函数和表写不进去。
- 请求体有两道上限：命令服务自己是 4 MiB，写死在协作包里，入口是 5 MiB。中间这一段由命令服务拒绝。
- 已登记的实体只能加可空、非必填、不带默认值的字段：打开过旧版的浏览器由协作包 0.0.33 补上新列，已有记录的新字段为空。0.0.31 时一律不能加。
- 协作包需要上游放开的接口和绕法见[实施计划](../../plans/admin-workbench-20261222.md)附录 A；升级步骤见[附录 B](../../plans/admin-workbench-20261222.md#附录-b-升级到新版包的步骤)。
- 接真平台的数据库验收 `deploy/self-sso-hosted/verify-database.mjs` 不在 CI 里，每次改 `media-sso.sql` 或工作台 SQL 都要手动跑一次并记录结果。
- `stack-test`、`self-hosted-caddy-test` 和 `workbench-e2e` 都在 CI 的 `isolated-stacks` 里跑，全新安装单独一个 job `self-hosted`。

## 实现文件

各阶段的位置如下。

| 阶段 | 位置                                                                                | 内容                                         |
| ---- | ----------------------------------------------------------------------------------- | -------------------------------------------- |
| 1    | 根 `package.json`、`vendor/`                                                        | `@aiao/*` 统一版本和协作包文件               |
| 1    | `apps/admin`                                                                        | 协作模板的外壳                               |
| 2    | `apps/workbench`                                                                    | 命令服务和运维命令                           |
| 2    | `infra/supabase/workbench/`                                                         | 工作台的数据库对象、断言、启用和回退         |
| 2    | `infra/supabase/migrations/034-workbench-foundation.sql`                            | 后台资格判断，装不装工作台都有               |
| 2    | `scripts/supabase/supabase-local.mjs`                                               | 本地迁移，最后安装工作台                     |
| 2    | `schema/`、`scripts/schema-manifest.mjs`                                            | 数据模式清单和生成检查                       |
| 2    | `scripts/dev/prepare-workbench.mjs`                                                 | 本地启动时安装、初始化和预置账号             |
| 2    | `apps/workbench/test/stack/`                                                        | 一次性环境里的验收                           |
| 4    | `deploy/self-hosted/compose.yaml`、`Caddyfile`                                      | 命令服务、资源限额、入口转发和静态缓存       |
| 4    | `scripts/release/self-hosted-caddy.test.mjs`、`self-hosted-config.test.mjs`         | 入口规则和服务配置的验收                     |
| 4    | `scripts/release/self-hosted-install.test.mjs`                                      | 在空机器上按安装文档走一遍，再升级和回退     |
| 4    | `scripts/release/bundle-secrets.mjs`                                                | 产物密钥扫描                                 |
| 4    | `deploy/installation.md`、`deploy/supabase/workbench.md`                            | 安装、升级和回退文档                         |
| 6    | `deploy/self-sso-hosted/media-sso.sql`                                              | 联合部署的后台资格和账号范围                 |
| 6    | `scripts/supabase/build-production-supabase-bundle.mjs`                             | 把升级合成一个文件、一个事务                 |
| 6    | `infra/supabase/workbench/name-guard.sql`                                           | 安装和升级前查别的应用有没有占用工作台的名字 |
| 6    | `deploy/self-sso-hosted/package.mjs`、`compose.business.yaml`、`identity-paths.mjs` | 发布包、命令服务和入口放行的路径             |
| 6    | `apps/workbench/test/stack/joint.test.mjs`、`scripts/supabase/platform-standin.mjs` | 用替身平台验收                               |
| 6    | `deploy/self-sso-hosted/cohosted-release.md`、`rollback.md`                         | 安装、升级和回退文档                         |

## References

- [D-22 管理端改用共享工作台](../../decisions.md#d-22管理端改用共享工作台)
- [实施计划](../../plans/admin-workbench-20261222.md)
- [需求约定](../../CONVENTIONS.md)
