# Media `self-sso-hosted`

此部署模式只作为平台子应用，不运行独立身份服务，不覆盖现有 `self-hosted` 或 Cloudflare 发布。Web/Admin 复用平台 SDK。有两个显式入口：`compose.yaml` 只提供登录预发，`compose.business.yaml` 则运行 Media 业务 API，必须先应用业务授权迁移。两者都没有中央 Auth 管理权限或数据库底表直读权限。同样的模式放到 Cloudflare 上，见[联合部署（Cloudflare）](../cloudflare/joint.md)。

## 发布

在 `main` 上打一个版本号 tag，GitHub 就把它部署到正式环境：

```bash
pnpm release production patch            # 算好下一个版本号，打 tag 并推送
git tag v1.2.3 && git push origin v1.2.3 # 手工打，效果一样
```

其他命令：

```bash
pnpm release production patch --local    # 打 tag 并推送，由这台电脑打包、部署
pnpm release production status           # 线上版本、服务状态和最近的备份
pnpm release production rollback         # 退回上一个启用过的版本，数据库不退
```

正式环境叫 `production`，tag 就是 `v1.2.3`；别的环境写 `self-hosted/<环境>/v1.2.3`，命令里换成它的名字。合并以后要等 `main` 上的 `gate` 通过再打，手工打早了工作流会失败，等 `gate` 通过后重跑它就行。只能发布已经合进 `main`、`gate` 检查通过的提交，而且要包含这个环境上次发布的提交：本地停在更早的代码上会直接拒绝，退回旧版本用 `rollback`。打 tag 之前会显示要发布哪个提交，以及 `main` 上还有几个没包含进来。版本号还可以写 `minor`、`major` 或 `v1.2.3`。

服务器由平台仓库 `aiao-enterprise` 安装和管理：数据库等公共服务、登录服务、公网入口和部署程序都在那边，环境配置也写在那边的 `deploy/self-hosted/environments/<环境>.yml`。本仓库只负责把 Media 发上去。**全新的环境要先发布一次 Media，再发布平台**，顺序反了会直接拒绝。

- **本机发布**：把 [`environments/example.yml`](environments/example.yml) 复制成 `<环境>.yml` 并填好，内容和平台那份的 `server` 一段相同。本仓库是公开的，这个文件不进 Git。
- **GitHub 发布**：需要仓库 Secret `DEPLOY_TARGET_<环境大写>` 和 `DEPLOY_KEY_<环境大写>`，在平台仓库执行 `pnpm release <环境> github` 会一起写好。这把密钥只能发布和退回 Media、查看状态。

**已经在用的环境升到 schema 41，要分两次发布**，装没装内容工作台都一样。从更早的版本一次升到 41 也能成功，但之后数据库退不回来，原因见[退回 0.0.33 的平台 SQL](../supabase/platform-services.md#退回-0033-的平台-sql)。全新的环境装好就是 41，不用分。

1. 先发布 schema 40 的最后一版，它接受[普通用户](#普通用户)，要先升级登录平台。`main` 上已经有 `infra/supabase/migrations/041-rx-change-log.sql` 的，检出加进它之前的那个提交再打 tag。
2. 用 `status` 确认线上换成了这一版，再照[平台同步 SQL 0.1.0](../supabase/platform-services.md#平台同步-sql-010schema-41) 的第 1 步核对数据库，在副本上跑一遍升级。
3. 约好时间，再给带 schema 41 的提交打 tag：打了就会自动升级，重做变更日志期间，中央库 `public` 里所有应用的表都不能读写，见[手册第 6 节](cohosted-release.md#6-业务准备验收与切流)。

发布时先升级数据库（自动备份，一个事务，失败就全部撤销），再换 API，最后换页面。API 只能有一个实例写任务目录，所以先停旧的：等正在进行的生成任务做完才退出，这期间新任务返回 429，查询照常；之后一两秒内的请求由入口暂存，不会报错。API 没有变化时不重启。

环境名会出现在工作流日志、Secret 名字和别的环境的 tag 里，这些都是公开的，所以不要写域名、公司名或服务器名。

ICP 备案号写在平台仓库那份环境配置的 `icpFiling`，执行一次 `setup` 就显示在用户端左侧的登录按钮下面，链接到工信部备案网站，不用重新发布 Media；没写就不显示。备案号和域名都不写进本仓库。

`release/` 目录和平台仓库 `deploy/self-hosted/release/` 完全相同，改了要同步过去。

已有 Media 数据的接入、切流和内容工作台的安装见[同机交付手册](cohosted-release.md)。

## 部署包和环境配置

上线用上面的命令。这一节的变量和任务只用来在本机或预发环境单独验证：服务器上的同名变量由部署程序生成。

| 变量                             | 用途                                                                               |
| -------------------------------- | ---------------------------------------------------------------------------------- |
| `MEDIA_PUBLIC_ORIGIN`            | Media Web 与 Admin 的公开来源                                                      |
| `AUTH_PUBLIC_ORIGIN`             | 平台统一登录来源                                                                   |
| `PLATFORM_API_PUBLIC_ORIGIN`     | 平台换票 API 来源                                                                  |
| `IDENTITY_PUBLIC_ORIGIN`         | 中央 Supabase 的公开网关来源；业务模式的部署机上也要设好                           |
| `MEDIA_PLATFORM_APP_ID`          | 平台登记的子应用 ID                                                                |
| `MEDIA_OAUTH_CLIENT_ID`          | 已创建的 public OAuth 客户端 ID，不是密钥                                          |
| `SUPABASE_PUBLISHABLE_KEY`       | 中央身份服务公开 Key，不接受服务端密钥；业务模式的部署机上也要设好                 |
| `MEDIA_STATIC_ROOT`              | 发布目标上供反向代理读取的 Web 文件绝对路径                                        |
| `MEDIA_API_PORT`                 | Media API 的宿主机回环端口                                                         |
| `MEDIA_API_UID`、`MEDIA_API_GID` | 运行时非 root 账户                                                                 |
| `MEDIA_WORKBENCH_PORT`           | 内容工作台命令服务的宿主机回环端口；业务模式必填，没启用时也要给                   |
| `MEDIA_WORKBENCH_DATABASE_FILE`  | 命令服务专用的数据库连接文件；业务模式必填，没启用时文件可以还不存在               |
| `COMPOSE_PROJECT_NAME`           | 独立的 Compose 项目标识                                                            |
| `MEDIA_MAX_CONCURRENT_TASKS`     | 可选。整台服务器同时接几个生成任务，默认 2，改法见[联合发布](cohosted-release.md)  |
| `MEDIA_ICP_FILING`               | 可选。站点的 ICP 备案号，写成 `京ICP备12345678号-1` 这样，用户端显示在登录按钮下面 |

四个公开来源均填规范 HTTPS origin，不带末尾 `/`。真实 SSH 目标、部署目录、域名和秘密由发布环境维护，不写入提交。构建时不注入 `AIAO_SUPABASE_URL` 或 `AIAO_SUPABASE_ANON_KEY`；旧模式的构建时账号配置会让本打包任务拒绝产物。

```bash
pnpm nx run aiao-media:self-sso-hosted-config-test
pnpm nx run aiao-media:self-sso-hosted-auth-test
pnpm nx run aiao-media-e2e:self-sso-hosted-e2e
pnpm nx run aiao-media:package-self-sso-hosted
pnpm nx run aiao-media:prepare-self-sso-hosted
```

1. `tmp/media-self-sso-hosted/` 是与环境无关的 Web/Admin、预发 API、业务 API、内容工作台与数据库 SQL 发布包。`database/bootstrap-empty.sql` 只允许在全新的联合 Supabase 中先于平台迁移执行；已有平台或 Media 数据库禁止使用该空库脚本，改用 `database/upgrade.sql`。`tmp/self-sso-hosted/` 是目标环境专用的 `sso.json`、`Caddyfile` 片段和 `deployment.json`。后者的 `registration` 给平台运维核对 OAuth 客户端、应用来源和两个精确回调。重复部署复用已经审查的客户端。为试点组织在平台注册 `${MEDIA_PLATFORM_APP_ID}:workspace:use` 和 `${MEDIA_PLATFORM_APP_ID}:workspace:admin`，分别授予普通成员和管理员；如管理员也需要用户端功能，同时授予 `use`。
2. 用私有发布配置选择目标和独立目录。将发布包与此环境的 `sso.json` 放在同一目录；保证运行账户能读取配置与产物，并校验回环监听端口没有冲突。先 `docker compose config --quiet`，再启动独立预发项目。Compose 不启动或修改反向代理。
3. 验证生成的入口片段，交由现有反向代理管理。先用隔离预发域和**一次性身份/业务数据环境**；不要向旧生产 Media 数据库指向此预发包。统一登录回调和工作台脱敏地址由前置代理关闭请求日志；回调不保存查询参数。本地配置接口不缓存。

## 业务模式（先在隔离数据库验收）

- 使用已完成平台迁移的隔离库。刚用 `bootstrap-empty.sql` 建好的执行发布包里的 `media-sso.sql`；已有 Media 数据、在 schema 30 或更高的执行 `database/upgrade.sql`，它在一个事务里升到最新版本，最后也会执行 `media-sso.sql`。两份都用专用 DBA 连接执行，通过 `psql -v app_id=… -v tenant_id=…` 注入注册的应用和组织；同一套 Media 数据只绑定一个组织，不接受串绑。中央账号、权限和 OAuth 客户端由平台运维管理。
- 数据库准备好以后，由只可访问该副本的 DBA 会话设置 `MEDIA_SSO_ADMIN_DATABASE_FILE` 并运行 `node api/dist-node/sso-role.mjs`。脚本生成独立后台登录角色与 `MEDIA_SSO_DATABASE_FILE` 0600 连接文件，重复运行前核对已有状态；泄露时先撤销该角色再重建。DBA 凭据只给一次性准备命令，不能挂载或注入业务容器；业务容器只读挂载专用登录连接文件。连接文件由 `MEDIA_API_UID` 对应的运行用户持有，保持 `0600`；该用户也必须能读 `sso.json` 并写入独立任务目录。
- 提供 `MEDIA_SSO_GATEWAY_URL`（平台本机私有网关的规范 `http://127.0.0.1:<port>`）及 `MEDIA_SSO_DATABASE_FILE`（只含 Media 专用 PostgreSQL 登录连接地址，文件私有）及 `MEDIA_TASK_DIRECTORY`（独立持久任务目录），再启动 `docker compose -f compose.business.yaml up -d --wait`。服务启动验证绑定、OAuth 客户端和连接角色，不读取中央私钥或旧安装状态。
- 以 `MEDIA_SSO_BUSINESS=1` 和 `IDENTITY_GATEWAY_PORT` 生成 `media-identity.caddy`，平台按 `MEDIA_IDENTITY_ROUTES` 导入该文件；只暴露明确的 Media 资源，ACL 不绕开 RLS。中央网关仍须支持 publishable key、用户 JWT、精确 CORS、私有 Storage/TUS 与 Realtime。
- 积分结算与供应商私密配置只经专用后台数据库角色；旧安装和密码入口仍关闭。历史任务续接要同时提交设备令牌和当前账号会话，服务端验证任务所有者；页面等登录核对完再续接，换了账号不会去动上一个账号的任务。平台拒绝登录时（没有权限、没选组织），用户端写出原因，可以重新验证或退出；普通管理员只管理部署组织里的 Media 成员，以及用过 Media 的[普通用户](#普通用户)。撤权或停用以后，打开着的用户端页面在下一次请求被拒时断开实时连接，页面看得见但没有操作时最晚 1 分钟，后台工作台最晚 10 秒；恢复以后用户端重新核对就能连上，后台要刷新页面，见 [MEDIA-US-008](../../requirements/stories/platform/MEDIA-US-008-self-sso-hosted.md#撤权以后断开实时连接)。

- 内容工作台（多人编辑、审核提示词模板、图片模型和音视频能力）随发布包一起提供，默认不启用：数据库部分由 `workbench-install/` 里的命令安装，命令服务是 `compose.business.yaml` 里的 `workbench`，要加 `--profile workbench` 才启动。前置代理只转发它的 `/collaboration-api/config`、`teams`、`workspaces` 三类路径。它不持有签名密钥和服务角色密钥，数据库连接串从只读文件读。安装之前要有平台侧的书面确认，步骤见[同机交付手册](cohosted-release.md#7-内容工作台)。

```bash
AIAO_PLATFORM_CHECKOUT=/path/to/platform pnpm nx run aiao-media:self-sso-hosted-database-test
```

以上测试只连接一次性 Docker 栈：用平台真的发出的令牌验证媒体数据、运营函数和内容工作台的越权，验证 PostgreSQL 备份恢复、原图卷独立恢复，以及关闭 Media 后复制任务目录并用第二个 OAuth 会话读取同一任务。第二个会话仍需原设备保留的任务令牌，平台登录不会传递该令牌。这些不替代正式环境的数据恢复、实际生成和写后回滚演练。

## 普通用户

登录平台有两种账号：部署组织里的员工，和不属于任何组织的普通用户。数据库、业务 API 和页面两种都认，还没有和真实的登录平台一起验收，进度见 [MEDIA-US-213](../../requirements/stories/account/MEDIA-US-213-public-users.md)。能不能用只看登录平台：Media 没有对外开放时，普通用户什么都读不到、写不了。

- **先升级登录平台，再升级 Media。** `media-sso.sql` 要用平台的普通用户角色和函数，平台还没有时报错退回，不改任何东西。页面用的登录 SDK 也要求平台先升级，否则登录过的浏览器再次登录时会说连不上平台。
- 网关的放行清单多了 `media_sso_refusal`：普通用户被拒绝时，页面靠它说明原因。平台按新生成的 `media-identity.caddy` 重新导入，漏了只是说不清原因，不影响放不放行。
- 普通用户碰得到的每一项写在 [`public-user-access.json`](public-user-access.json)，改授权时一起改，用例逐项核对。登录平台按它登记和核对，和哪一份一样看数据库的版本：

  | 数据库                              | 普通用户的授权和哪一份一样                                                                                                                                                                                                       |
  | ----------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
  | schema 40，平台 SQL 0.0.33，先发布  | 那一版发布带的清单，和 [`public-user-access-schema-40.json`](../../scripts/supabase/fixtures/public-user-access-schema-40.json) 相同                                                                                             |
  | 升到 schema 41，平台 SQL 0.1.0 以后 | 现在这一份。只有函数不同：少 `rx_insert_changes`、`rx_server_version`、`rx_enable_sync_for_branch`，多 `rx_synced_entity`、`rx_known_changes`、`rx_unsent_groups`、`rx_branch_snapshots`、`rx_removed_in_push`、`rx_finish_push` |
  | 照手册从 schema 41 退回 40          | 单独的退回清单，不是升级之前用的那份：在 schema 40 那份上多一条规则 `platform_customer policy rx_change_read_own_void on public.rx_change`，退回以后读得到自己的退回记号                                                         |

  三份都在升级之前登记好，升级和退回时就不用再换。退回要执行两份脚本，[第二份](../supabase/platform-services.md#退回-0033-的平台-sql)做完才和退回清单一样，中间和哪份都对不上是正常的。

- 后台只看得到用过 Media 的普通用户，列表里标明是员工还是普通用户，可以停用、恢复、调整积分。他们进不了后台，也加不进内容工作台：令牌有效也会被拒绝，页面说明只给员工使用。
- 升级时迁移会把规则改回只给员工，`media-sso.sql` 在同一个事务的最后再加上普通用户。单独重放迁移以后要重跑它，漏跑时普通用户进不来。

### 注销

清理函数 `media_private.erase_account` 已经登记在登录平台上，平台删账号之前会执行它。原图要先删，不然它会拒绝。**还没有自动删原图的程序**，现在要手动做：

1. 用数据库属主的连接列出原图：`SELECT media_private.account_objects('<账号标识>')`。
2. 经存储接口从 `aiao-media-images` 删掉这些文件。不要直接删 `storage.objects` 里的行，那样文件还在磁盘上。
3. 在登录平台继续注销。中途失败会整个退回，可以重来。

积分流水、任务扣费和后台操作记录去掉身份后保留，其他数据都删掉。当过后台管理员或工作台成员的账号会被拒绝，交接办法还没有定。

## 切流门禁

1. 在两个环境用同一发布包跑真实浏览器和真实网关，验证 Web 与 Admin 的登录、回调、续期、退出及错误处理。本地浏览器夹具已覆盖接线，不能代替真实网关验收。SSO 模式不能回退到 Media 密码登录。
2. Media API 和直连 RLS 必须拒绝其他 app、中央原始会话和已撤权会话；不能只依赖前端按钮。用平台的共享应用权限谓词接入 API、媒体表、私有 Storage 和 Realtime，同时保留业务所有权检查。重做积分、任务等特权路径的最小权限凭据；不使用中央 `service_role`，不开放旧安装、密码管理或 Auth 管理 API。
3. 既有站点保留 Media 公开来源。在隔离恢复副本演练保留账号 UUID、工作区、积分、原图和持久任务，明确账号主档和写入后的回滚方案。预发包通过不代表可以开放生产写入。

操作前阅读[工作区身份迁移](workspace-adoption.md)和[发布门禁与回滚](rollback.md)。
