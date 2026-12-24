# Media `self-sso-hosted`

此部署模式只作为平台子应用，不运行独立身份服务，不覆盖现有 `self-hosted` 或 Cloudflare 发布。Web/Admin 复用平台 SDK。有两个显式入口：`compose.yaml` 只提供登录预发，`compose.business.yaml` 则运行 Media 业务 API，必须先应用业务授权迁移。两者都没有中央 Auth 管理权限或数据库底表直读权限。

完整的配置清单、数据库准备顺序和上传、启动步骤见[同机交付手册](cohosted-release.md)。

## 同机部署顺序

平台、中央 Supabase 私有网关和 Media 部署到同一台 Linux 主机，使用现有反向代理。平台和 Media 各用自己的发布目录与运行账户；Media 持久任务目录在发布目录之外，只有一个实例可写。发布配置私下提供 SSH 连接、两个发布目录、持久卷和各公开来源。不要从浏览器来源推断 SSH 目标，也不要把私有配置混入发布包。

先按平台仓库的 `deploy/self-hosted/README.md`准备中央网关、平台服务和邮件，再注册 Media 子应用并启动登录预发。平台和 Media 的平台登录、换票和身份网关来源必须一致；同机回环监听端口互不重叠。预发通过后才在隔离副本准备 Media 业务模式，不在旧站点上覆盖发布。

## 生成部署包和环境配置

| 变量                             | 用途                                        |
| -------------------------------- | ------------------------------------------- |
| `MEDIA_PUBLIC_ORIGIN`            | Media Web 与 Admin 的公开来源               |
| `AUTH_PUBLIC_ORIGIN`             | 平台统一登录来源                            |
| `PLATFORM_API_PUBLIC_ORIGIN`     | 平台换票 API 来源                           |
| `IDENTITY_PUBLIC_ORIGIN`         | 中央 Supabase 的公开网关来源                |
| `MEDIA_PLATFORM_APP_ID`          | 平台登记的子应用 ID                         |
| `MEDIA_OAUTH_CLIENT_ID`          | 已创建的 public OAuth 客户端 ID，不是密钥   |
| `SUPABASE_PUBLISHABLE_KEY`       | 中央身份服务公开 Key，不接受服务端密钥      |
| `MEDIA_STATIC_ROOT`              | 发布目标上供反向代理读取的 Web 文件绝对路径 |
| `MEDIA_API_PORT`                 | Media API 的宿主机回环端口                  |
| `MEDIA_API_UID`、`MEDIA_API_GID` | 运行时非 root 账户                          |
| `COMPOSE_PROJECT_NAME`           | 独立的 Compose 项目标识                     |

四个公开来源均填规范 HTTPS origin，不带末尾 `/`。真实 SSH 目标、部署目录、域名和秘密由发布环境维护，不写入提交。构建时不注入 `AIAO_SUPABASE_URL` 或 `AIAO_SUPABASE_ANON_KEY`；旧模式的构建时账号配置会让本打包任务拒绝产物。

```bash
pnpm nx run aiao-media:self-sso-hosted-config-test
pnpm nx run aiao-media:self-sso-hosted-auth-test
pnpm nx run aiao-media-e2e:self-sso-hosted-e2e
pnpm nx run aiao-media:package-self-sso-hosted
pnpm nx run aiao-media:prepare-self-sso-hosted
```

1. `tmp/media-self-sso-hosted/` 是与环境无关的 Web/Admin、预发 API、业务 API 与数据库 SQL 发布包。`database/bootstrap-empty.sql` 只允许在全新的联合 Supabase 中先于平台迁移执行；已有平台或 Media 数据库禁止使用该空库脚本。`tmp/self-sso-hosted/` 是目标环境专用的 `sso.json`、`Caddyfile` 片段和 `deployment.json`。后者的 `registration` 给平台运维核对 OAuth 客户端、应用来源和两个精确回调。重复部署复用已经审查的客户端。为试点组织在平台注册 `${MEDIA_PLATFORM_APP_ID}:workspace:use` 和 `${MEDIA_PLATFORM_APP_ID}:workspace:admin`，分别授予普通成员和管理员；如管理员也需要用户端功能，同时授予 `use`。
2. 用私有发布配置选择目标和独立目录。将发布包与此环境的 `sso.json` 放在同一目录；保证运行账户能读取配置与产物，并校验回环监听端口没有冲突。先 `docker compose config --quiet`，再启动独立预发项目。Compose 不启动或修改反向代理。
3. 验证生成的入口片段，交由现有反向代理管理。先用隔离预发域和**一次性身份/业务数据环境**；不要向旧生产 Media 数据库指向此预发包。统一登录回调和工作台脱敏地址由前置代理关闭请求日志；回调不保存查询参数。本地配置接口不缓存。

## 业务模式（先在隔离数据库验收）

- 使用已完成平台迁移且已有 Media schema 37 的隔离库，专用 DBA 连接应用发布包中的 `media-sso.sql`。通过 `psql -v app_id=… -v tenant_id=…` 注入注册的应用和组织；同一套 Media 数据只绑定一个组织，不接受串绑。中央账号、权限和 OAuth 客户端由平台运维管理。
- 先在隔离副本应用 `media-sso.sql`，再由只可访问该副本的 DBA 会话设置 `MEDIA_SSO_ADMIN_DATABASE_FILE` 并运行 `node api/dist-node/sso-role.mjs`。脚本生成独立后台登录角色与 `MEDIA_SSO_DATABASE_FILE` 0600 连接文件，重复运行前核对已有状态；泄露时先撤销该角色再重建。DBA 凭据只给一次性准备命令，不能挂载或注入业务容器；业务容器只读挂载专用登录连接文件。连接文件由 `MEDIA_API_UID` 对应的运行用户持有，保持 `0600`；该用户也必须能读 `sso.json` 并写入独立任务目录。
- 提供 `MEDIA_SSO_GATEWAY_URL`（平台本机私有网关的规范 `http://127.0.0.1:<port>`）及 `MEDIA_SSO_DATABASE_FILE`（只含 Media 专用 PostgreSQL 登录连接地址，文件私有）及 `MEDIA_TASK_DIRECTORY`（独立持久任务目录），再启动 `docker compose -f compose.business.yaml up -d --wait`。服务启动验证绑定、OAuth 客户端和连接角色，不读取中央私钥或旧安装状态。
- 以 `MEDIA_SSO_BUSINESS=1` 和 `IDENTITY_GATEWAY_PORT` 生成 `media-identity.caddy`，平台按 `MEDIA_IDENTITY_ROUTES` 导入该文件；只暴露明确的 Media 资源，ACL 不绕开 RLS。中央网关仍须支持 publishable key、用户 JWT、精确 CORS、私有 Storage/TUS 与 Realtime。
- 积分结算与供应商私密配置只经专用后台数据库角色；旧安装和密码入口仍关闭。历史任务续接要同时提交设备令牌和当前账号会话，服务端验证任务所有者；普通管理员只管理部署组织里的 Media 成员。

**没有的部分**：联合部署还没有内容工作台，图片模型和音视频能力仍在旧的「媒体平台」页里改。schema 37 只带来两张空的私有表，后台账号的 `capabilities` 固定为 `false`；密钥页用的 `media_console_credentials`、`media_console_set_credential`、`media_console_clear_credential` 由工作台的安装命令建立，这里不存在，所以没有授权，也没有列进 `identity-paths.mjs`。要支持它，先要做这几件事：

- 中央数据库上装协作包和工作台，`media_private.console_access()` 换成按平台会话和组织判断的版本。现在装了 SSO 以后它一律返回 `false`，工作台的函数全部拒绝。
- 在 `identity-paths.mjs` 里放行工作台的表、函数和上面三个密钥函数，在前置代理里转发 `/collaboration-api/*`。

业务进程的角色 `media_sso_runtime` 没有表权限，只能读平台配置，停写的名单不用为它改。

```bash
AIAO_PLATFORM_CHECKOUT=/path/to/platform pnpm nx run aiao-media:self-sso-hosted-database-test
```

以上测试只连接一次性 Docker 栈：验证 PostgreSQL 备份恢复、原图卷独立恢复，以及关闭 Media 后复制任务目录并用第二个 OAuth 会话读取同一任务。第二个会话仍需原设备保留的任务令牌，平台登录不会传递该令牌。这些不替代正式环境的数据恢复、实际生成和写后回滚演练。

## 切流门禁

1. 在两个环境用同一发布包跑真实浏览器和真实网关，验证 Web 与 Admin 的登录、回调、续期、退出及错误处理。本地浏览器夹具已覆盖接线，不能代替真实网关验收。SSO 模式不能回退到 Media 密码登录。
2. Media API 和直连 RLS 必须拒绝其他 app、中央原始会话和已撤权会话；不能只依赖前端按钮。用平台的共享应用权限谓词接入 API、媒体表、私有 Storage 和 Realtime，同时保留业务所有权检查。重做积分、任务等特权路径的最小权限凭据；不使用中央 `service_role`，不开放旧安装、密码管理或 Auth 管理 API。
3. 既有站点保留 Media 公开来源。在隔离恢复副本演练保留账号 UUID、工作区、积分、原图和持久任务，明确账号主档和写入后的回滚方案。预发包通过不代表可以开放生产写入。

操作前阅读[工作区身份迁移](workspace-adoption.md)和[发布门禁与回滚](rollback.md)。
