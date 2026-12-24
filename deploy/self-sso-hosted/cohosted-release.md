# 平台与 Media 同机交付手册

## 1. 部署决策

**只有一套身份：平台。** 新部署共用一套中央 Supabase，不为 Media 创建第二个 Auth 服务。平台统一登录和换票独立运行；Media Web/Admin 使用独立的 public OAuth 客户端，业务 Node API 只监听回环地址，所有公网入口复用宿主现有的反向代理。

| 组件           | 发布与持久化边界                                                              |
| -------------- | ----------------------------------------------------------------------------- |
| 平台登录与换票 | 独立发布目录、平台服务账号和私有环境文件；仅平台持有服务端身份 Key            |
| 中央 Supabase  | 独立数据库、原图卷、签发密钥、SMTP；不随应用发布包重建                        |
| Media          | 独立发布目录及 Compose 项目；浏览器运行配置可公开，后台专用数据库连接文件私有 |
| 持久任务       | 独立于版本目录，仅一个 Media 业务实例持有写权限                               |

旧 `self-hosted` 和 Cloudflare 部署保持原样。迁移既有数据时使用原 Media 公网来源，预发使用另一套隔离环境。上线操作不自动修改 DNS、不替换旧目录、不清除旧浏览器存储、不删除数据卷。

## 2. 动态配置清单

以下名称仅是环境变量约定，值由部署维护者保存在 Git 之外。两个项目使用同一个 `DEPLOY_SSH_TARGET`，不能从域名猜测目标机器。分开部署机连接配置、公共拓扑、平台私密环境和 Media 私密环境，不把平台的全量环境导入 Media 容器。

| 配置             | 必须确定的变量                                                                                                                           |
| ---------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| SSH 与版本目录   | `DEPLOY_SSH_TARGET`、`PLATFORM_RELEASE_DIR`、`MEDIA_RELEASE_DIR`                                                                         |
| 公开来源         | `AUTH_PUBLIC_ORIGIN`、`PLATFORM_API_PUBLIC_ORIGIN`、`IDENTITY_PUBLIC_ORIGIN`、`MEDIA_PUBLIC_ORIGIN`；均为规范 HTTPS origin，四者互不相同 |
| 回环监听         | `AUTH_PORT`、`PLATFORM_API_PORT`、`IDENTITY_GATEWAY_PORT`、`MEDIA_API_PORT`；四者互不相同、未被占用                                      |
| 私有网关         | `SUPABASE_UPSTREAM`、`MEDIA_SSO_GATEWAY_URL`；指向同一个中央网关                                                                         |
| 子应用           | `MEDIA_PLATFORM_APP_ID`、`MEDIA_OAUTH_CLIENT_ID`、`MEDIA_TENANT_ID`（迁移参数）、`SUPABASE_PUBLISHABLE_KEY`                              |
| 入口文件         | `MEDIA_STATIC_ROOT`、业务模式下的 `MEDIA_IDENTITY_ROUTES`、`AUTH_FORM_ACTION_ORIGINS`                                                    |
| 运行账户及卷     | `MEDIA_API_UID`、`MEDIA_API_GID`、`COMPOSE_PROJECT_NAME`、`MEDIA_TASK_DIRECTORY`、`MEDIA_SSO_DATABASE_FILE`                              |
| 平台私密配置     | `SUPABASE_SECRET_KEY`、`MAGIC_LINK_KEY`、`AUTH_EXCHANGE_KEY`；中央 SMTP 与签发端配置由身份服务单独保管                                   |
| 一次性数据库操作 | DBA 的 `PGSERVICE` 或等效连接配置；`MEDIA_SSO_ADMIN_DATABASE_FILE` 只提供给角色准备命令                                                  |

版本目录必须是新目录，绝不指向旧生产发布目录。运行账户只读应用产物；只读挂载的连接文件保持 `0600`，并由 Media 运行 UID 持有。任务与数据库、Storage 卷均设独立持久化与恢复点。

## 3. 决定身份主档与数据库准备方式

必须先审核唯一的账号主档，不按邮箱自动合并旧账号，不继承旧刷新令牌。

- **全新联合环境**：只在全新的 Supabase 实例（无产品数据）中先应用 Media 发布包的 `database/bootstrap-empty.sql`，再应用平台发布包的 `database/migrate.sql`。Media bootstrap 原有空库保护不变。隔离集成测试使用这一顺序；它不创建独立 Media 身份服务。
- **已有 Media 数据的环境**：在备份恢复副本中按原版本升级到 Media schema 37，保留 `auth.users.id`、工作区与原图路径；随后准备中央平台迁移。只有审核确认该身份源为主档后，才能将它用于平台。
- **已有平台数据的环境**：不得执行 Media 空库 bootstrap。先针对现有平台 schema 和旧 Media 数据设计独立的合并/导入迁移，核对 UUID 与外键；本版本不提供通用双库自动合并。

将以下数据库准备操作纳入上传后、启动前的审核清单，不在本地构建时执行。数据库变更使用目标环境专用 DBA 会话执行 `psql -X -v ON_ERROR_STOP=1 -f <approved-sql-file>`。平台 migration ledger 不允许无账本的历史数据库直接套用或篡改已执行迁移。两套身份源未完成主档审核时停在本步骤。

数据库准备好之后、启动新版 Web 之前，用同一个会话执行发布包的 `database/seed-templates.sql`，写入灵感页的首批模板；库里已有的模板不会改动，工作台已启用时它会拒绝执行，见[首批提示词模板](../supabase/platform-services.md#首批提示词模板)。

中央网关须实际兼容 publishable/secret key、用户 Bearer JWT、精确 CORS、私有 Storage/TUS 和 Realtime。平台发布包的 `identity-stack/` 包含新库身份栈、双回环 Key 适配器、初次登记和运维脚本。未上线且尚无公网 DNS 或 SMTP 时，使用私有 HTTPS 入口及本机测试邮件箱。根据平台 `deploy/self-hosted/README.md` 配好 GoTrue OAuth、claims hook、SMTP 与登录模板。不要将测试网关的 Key 映射作为正式网关配置。

## 4. 注册 Media、构建及上传

先在一次性身份环境用平台管理员的正式管理链路创建 public OAuth 客户端，回调精确为 `${MEDIA_PUBLIC_ORIGIN}/auth/callback` 和 `${MEDIA_PUBLIC_ORIGIN}/admin/auth/callback`；平台注册记录采用 `auth_mode=shared`，使用相同客户端 ID、回调与来源。登记时补齐应用名称、负责人和审计信息；不要用直接插入平台注册表代替管理操作。正式应用先以 disabled 状态登记，通过审批后启用。中央公开入口只允许换票，管理操作须经私有管理链路。

分别在两个仓库根目录运行：

```bash
# 平台
pnpm nx run auth-pages:self-hosted-test
pnpm nx run auth-pages:self-hosted-integration-test
pnpm nx run auth-pages:self-hosted-package

# Media
pnpm nx run aiao-media:self-sso-hosted-config-test
pnpm nx run aiao-media:self-sso-hosted-auth-test
pnpm nx run aiao-media-e2e:self-sso-hosted-e2e
pnpm nx run aiao-media:package-self-sso-hosted
```

在已提供第 2 节拓扑的本地私有发布环境中，设置 `MEDIA_STATIC_ROOT="$MEDIA_RELEASE_DIR/web"`。设置 `AUTH_FORM_ACTION_ORIGINS="$MEDIA_PUBLIC_ORIGIN"`，仅允许已登记的精确子应用 HTTPS 来源参与登录表单回调。业务模式设置 `MEDIA_SSO_BUSINESS=1`，并将平台 `MEDIA_IDENTITY_ROUTES` 指向目标 Media 版本目录中的 `media-identity.caddy`。登录预发不设置这两个业务开关。分别渲染入口与运行配置：

```bash
# 平台仓库
node tmp/platform-self-hosted/render-ingress.mjs > tmp/platform-ingress.caddy

# Media 仓库
pnpm nx run aiao-media:prepare-self-sso-hosted
```

目标机运维先确认同一个 SSH 目标、准备两个全新的绝对版本目录，并核对目录空闲、账户和权限。使用支持 `--protect-args` 的 rsync，从各仓库根目录上传。以下命令只传发布包与明确的公开配置文件，不上传 `.env`、连接文件、旧任务目录或 checkout；不使用 `--delete`。

```bash
# 平台仓库
: "${DEPLOY_SSH_TARGET:?}" "${PLATFORM_RELEASE_DIR:?}"
rsync -rt --protect-args tmp/platform-self-hosted/ "$DEPLOY_SSH_TARGET:$PLATFORM_RELEASE_DIR/"
rsync -rt --protect-args tmp/platform-ingress.caddy "$DEPLOY_SSH_TARGET:$PLATFORM_RELEASE_DIR/"

# Media 仓库
: "${DEPLOY_SSH_TARGET:?}" "${MEDIA_RELEASE_DIR:?}"
rsync -rt --protect-args tmp/media-self-sso-hosted/ "$DEPLOY_SSH_TARGET:$MEDIA_RELEASE_DIR/"
rsync -rt --protect-args tmp/self-sso-hosted/sso.json tmp/self-sso-hosted/Caddyfile tmp/self-sso-hosted/deployment.json "$DEPLOY_SSH_TARGET:$MEDIA_RELEASE_DIR/"
```

如果准备业务环境，再传对应的 `media-identity.caddy`；预发不得导入业务路由。私有连接文件由目标机运维在发布目录之外准备。上传完成时保存版本、源文件摘要与发布包摘要，校验两侧一致后才能启动。仅上传不代表已经上线。

## 5. 同机启动与身份验收

1. 中央数据库与私有网关就绪、完成平台迁移和 OAuth 注册后，用非 root 主管进程在平台版本目录运行 `node start.mjs`，按平台手册锁定 `workerd` 版本，注入平台私有环境。独立定时器运行 `node maintenance.mjs`。
2. 在 Media 版本目录，通过 Media 专用环境检查 `docker compose config --quiet`，再运行 `docker compose up -d --wait`。这是登录预发，不创建独立账户。
3. 用隔离预发域和当前反向代理的实际配置执行 Caddy 校验，确认所有回环端口、静态目录权限及导入路径正确；登录换票和回调不记录查询字符串。按现有运维流程载入预发入口，不覆盖旧生产入口。
4. 在平台试点租户中创建 `${MEDIA_PLATFORM_APP_ID}:workspace:use` 与 `${MEDIA_PLATFORM_APP_ID}:workspace:admin`，分别按需授予成员、管理角色；Media 管理角色不自动成为平台全局管理员。
5. 用真实平台账号完成 Web/Admin 登录、跨应用免输密码、刷新、退出和错误回调检查。普通成员不能进入 Admin。登录预发只验证身份接线，不开放 Media 业务数据；业务后台完整访问在下一阶段验收。确认旧安装和密码入口返回拒绝结果。

## 6. 业务准备、验收与切流

完成隔离数据库、应用和租户绑定审核后，在 Media 发布目录，以 DBA 连接执行：

```bash
: "${MEDIA_PLATFORM_APP_ID:?}" "${MEDIA_TENANT_ID:?}"
psql -X -v ON_ERROR_STOP=1 -v app_id="$MEDIA_PLATFORM_APP_ID" -v tenant_id="$MEDIA_TENANT_ID" -f media-sso.sql
node api/dist-node/sso-role.mjs
```

角色准备命令需要 DBA 文件与专用连接文件变量，业务容器只读取后者。完成后不再给业务服务注入 DBA 凭据。预发项目先停止，再在同一隔离项目启动业务 Compose（不同时占用同一个端口）；验证角色、数据库和任务目录，以及新入口的实际 CORS、TUS、WebSocket。对账通过前不开放正式写入。

按 [发布门禁与回滚](rollback.md) 进行正式数据副本恢复和写入后的回滚演练。测试应用越权、跨用户、撤权、双设备续接和原图恢复；验证工作区身份接管不会重建或清除本地数据。旧库与新库只能有一侧接受写入。

## 7. 交付状态与放行证据

- 本地可重复构建、浏览器预发、真实 GoTrue 换票、Media API/RLS/Storage/Realtime、专用角色、数据库恢复、原图卷恢复、持久任务冷恢复已验证于一次性环境。
- 目标机的 SSH 与正式拓扑、实际中央网关/SMTP、账号主档、正式数据恢复和写后回滚仍由运维提供并验收。
- 在以上证据完成前不切流；即使新服务健康，也不能把它当成正式发布通过。
