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

| 配置             | 必须确定的变量                                                                                                                               |
| ---------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| SSH 与版本目录   | `DEPLOY_SSH_TARGET`、`PLATFORM_RELEASE_DIR`、`MEDIA_RELEASE_DIR`                                                                             |
| 公开来源         | `AUTH_PUBLIC_ORIGIN`、`PLATFORM_API_PUBLIC_ORIGIN`、`IDENTITY_PUBLIC_ORIGIN`、`MEDIA_PUBLIC_ORIGIN`；均为规范 HTTPS origin，四者互不相同     |
| 回环监听         | `AUTH_PORT`、`PLATFORM_API_PORT`、`IDENTITY_GATEWAY_PORT`、`MEDIA_API_PORT`、`MEDIA_WORKBENCH_PORT`；互不相同、未被占用                      |
| 私有网关         | `SUPABASE_UPSTREAM`、`MEDIA_SSO_GATEWAY_URL`；指向同一个中央网关                                                                             |
| 子应用           | `MEDIA_PLATFORM_APP_ID`、`MEDIA_OAUTH_CLIENT_ID`、`MEDIA_TENANT_ID`（迁移参数）、`SUPABASE_PUBLISHABLE_KEY`                                  |
| 入口文件         | `MEDIA_STATIC_ROOT`、业务模式下的 `MEDIA_IDENTITY_ROUTES`、`AUTH_FORM_ACTION_ORIGINS`                                                        |
| 运行账户及卷     | `MEDIA_API_UID`、`MEDIA_API_GID`、`COMPOSE_PROJECT_NAME`、`MEDIA_TASK_DIRECTORY`、`MEDIA_SSO_DATABASE_FILE`、`MEDIA_WORKBENCH_DATABASE_FILE` |
| 平台私密配置     | `SUPABASE_SECRET_KEY`、`MAGIC_LINK_KEY`、`AUTH_EXCHANGE_KEY`；中央 SMTP 与签发端配置由身份服务单独保管                                       |
| 一次性数据库操作 | DBA 的 `PGSERVICE` 或等效连接配置；`MEDIA_SSO_ADMIN_DATABASE_FILE` 只提供给角色准备命令                                                      |

`MEDIA_WORKBENCH_PORT`、`MEDIA_WORKBENCH_DATABASE_FILE`、`IDENTITY_PUBLIC_ORIGIN` 和 `SUPABASE_PUBLISHABLE_KEY` 给内容工作台用，部署机上执行 `docker compose` 时都要设好。还没装工作台时也要给：少一个，业务模式的每条 `docker compose` 命令都会报错。那时连接文件可以还不存在。后两个是公开的值，上一版只在构建机上用到，升级时记得加到部署机上。

版本目录必须是新目录，绝不指向旧生产发布目录。运行账户只读应用产物；只读挂载的连接文件保持 `0600`，并由 Media 运行 UID 持有。任务与数据库、Storage 卷均设独立持久化与恢复点。

## 3. 决定身份主档与数据库准备方式

必须先审核唯一的账号主档，不按邮箱自动合并旧账号，不继承旧刷新令牌。

- **全新联合环境**：只在全新的 Supabase 实例（无产品数据）中先应用 Media 发布包的 `database/bootstrap-empty.sql`，再应用平台发布包的 `database/migrate.sql`。Media bootstrap 原有空库保护不变。隔离集成测试使用这一顺序；它不创建独立 Media 身份服务。
- **已有 Media 数据的环境**：先在备份恢复出来的副本里做。低于 Media schema 30 的，用各版本自己的升级文件升到 30；然后准备中央平台迁移，登记应用和组织；最后执行发布包的 `database/upgrade.sql`，它把 schema 30 以后的版本一次升完，见第 6 节。全程保留 `auth.users.id`、工作区与原图路径。只有审核确认该身份源为主档后，才能将它用于平台。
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

动手之前，不管装不装内容工作台，都要拿到平台侧的书面确认：没有别的应用在用 `public` 里的同步表（`rx_change`、`rx_branch`、`rx_backend`、`rx_branch_owner`、`rx_change_history`、`rx_sync_entity`）、同步函数（`rx_*`），以及名字是 `rx:changes` 或以 `rx:changes:` 开头的实时频道。这些只给媒体的账号用，别的应用的用户读不到变更，也收不到通知。`database/upgrade.sql` 和工作台的安装会先查一遍，有人在用就停下，列出登记了同步的表和相关的策略、触发器、函数、视图；单独执行 `media-sso.sql` 不查。别的应用从浏览器订阅频道、直接调用函数，或者由另外的服务往频道里发消息，数据库里都看不出来，只能靠平台侧确认。

完成隔离数据库、应用和租户绑定审核后，在 Media 发布目录，以 DBA 连接执行：

```bash
: "${MEDIA_PLATFORM_APP_ID:?}" "${MEDIA_TENANT_ID:?}"
# 数据库是刚用 database/bootstrap-empty.sql 建好的
psql -X -v ON_ERROR_STOP=1 -v app_id="$MEDIA_PLATFORM_APP_ID" -v tenant_id="$MEDIA_TENANT_ID" -f media-sso.sql
# 其他情况都执行这一份：它升级到最新版本，最后也会执行 media-sso.sql
psql -X -v ON_ERROR_STOP=1 -v app_id="$MEDIA_PLATFORM_APP_ID" -v tenant_id="$MEDIA_TENANT_ID" -f database/upgrade.sql
# 第一次部署时建业务后台的数据库账号，以后升级不用再执行
node api/dist-node/sso-role.mjs
# 连接文件归执行命令的人所有，交给容器的运行账户，否则服务读不到
chown "$MEDIA_API_UID:$MEDIA_API_GID" "$MEDIA_SSO_DATABASE_FILE"
```

角色准备命令需要 DBA 文件与专用连接文件变量，业务容器只读取后者。完成后不再给业务服务注入 DBA 凭据。预发项目先停止，再在同一隔离项目启动业务 Compose：`docker compose -f compose.business.yaml up -d --wait`（不同时占用同一个端口）。这条命令不会启动内容工作台，它要按下一节单独安装和启用；验证角色、数据库和任务目录，以及新入口的实际 CORS、TUS、WebSocket。对账通过前不开放正式写入。

按 [发布门禁与回滚](rollback.md) 进行正式数据副本恢复和写入后的回滚演练。测试应用越权、跨用户、撤权、双设备续接和原图恢复；验证工作区身份接管不会重建或清除本地数据。旧库与新库只能有一侧接受写入。

## 7. 内容工作台

内容工作台让几个人一起改提示词模板、图片模型和音视频能力：先在分支上改，审核、合并以后才公开。它由两部分组成：装在中央数据库里的表和函数，和一个只监听本机端口的命令服务。不启用它，登录、生成、同步和旧后台都照常。

启用以后，谁能进后台由工作台的「成员与权限」决定，平台的 `workspace:admin` 只是前提：两样都有才进得来。

### 7.1 动手之前

1. **拿到平台侧的书面确认**：中央数据库里没有别的应用在用 `rx_team` 这个 schema 和 `rx_caller_grants()` 这个函数，包括从浏览器直接调用。有人在用，或者确认不了，就停在这里，不在中央数据库安装。安装脚本自己也会查，但它只看得到数据库里的使用，看不到别的应用的浏览器代码。

   同步表、同步函数和 `rx:changes` 频道的确认见[第 6 节](#6-业务准备验收与切流)，还没有拿到的，在这里一起补上。

2. **在恢复出来的副本上完整走一遍**，包括[回退](rollback.md#回滚)，记下 7.3 第 3 步的升级用了多久。升级是一个事务，结束之前中央数据库上的登录、文件和实时消息都可能要等它，**所有应用**都受影响。按记下的用时安排维护窗口，通知其他应用。
3. **先启用，再授权。** 工作台启用之前，平台上有 `workspace:admin` 的人都是媒体的完整管理员。准备让他当编辑、审核者或查看者的人，等 7.3 做完再授予 `workspace:admin`。
4. **通知现在的后台用户。** 从 7.3 第 6 步到第 7 步之间，旧后台保存不了内容；除了首名管理员和旧管理员表里仍有平台权限的人，其他人会进不了后台，要等首名管理员添加。
5. **入口上改过的地方先取回来。** 线上的入口文件和发布包生成的不一样时，把差别合进新生成的文件再用。

### 7.2 准备变量、连接文件和入口

除了第 2 节的变量，下面还要用到：

| 变量                   | 内容                                                    |
| ---------------------- | ------------------------------------------------------- |
| `PRIVATE_DIR`          | 放口令的私有目录，在发布目录之外                        |
| `DATABASE_PORT`        | 中央数据库在本机的端口，直接连 PostgreSQL，不经过连接池 |
| `PREVIOUS_RELEASE_DIR` | 线上正在用的 Media 版本目录                             |
| `MEDIA_RELEASE_DIR`    | 这一次上传的新版本目录，7.3 的命令都在这个目录里执行    |

第一次安装时，给命令服务准备一个只有它用的数据库口令和连接文件：

```bash
umask 077
openssl rand -hex 24 > "$PRIVATE_DIR/workbench-password"
printf 'postgresql://admin_collaboration:%s@127.0.0.1:%s/postgres\n' \
  "$(cat "$PRIVATE_DIR/workbench-password")" "$DATABASE_PORT" > "$MEDIA_WORKBENCH_DATABASE_FILE"
chown "$MEDIA_API_UID:$MEDIA_API_GID" "$MEDIA_WORKBENCH_DATABASE_FILE"
```

容器里的命令服务用 `MEDIA_API_UID` 读这个文件，权限只能是 0600 或 0400，否则它不启动。7.3 的部署命令也要读它，所以用 root 或这个账户执行。

按第 4 节设好业务模式的变量（`MEDIA_SSO_BUSINESS=1`），在构建机上生成两份入口文件：一份先只加新的转发规则，页面仍是线上的那一版；一份再换页面。

```bash
MEDIA_STATIC_ROOT="$PREVIOUS_RELEASE_DIR/web" pnpm nx run aiao-media:prepare-self-sso-hosted
mv tmp/self-sso-hosted/Caddyfile tmp/self-sso-hosted/Caddyfile.previous-pages
MEDIA_STATIC_ROOT="$MEDIA_RELEASE_DIR/web" pnpm nx run aiao-media:prepare-self-sso-hosted
```

把它们和这次生成的 `sso.json` 一起传到新版本目录。发布包里没有 `sso.json`，每个版本目录都要有自己的一份：

```bash
rsync -rt --protect-args tmp/self-sso-hosted/{sso.json,deployment.json,Caddyfile,Caddyfile.previous-pages,media-identity.caddy} \
  "$DEPLOY_SSH_TARGET:$MEDIA_RELEASE_DIR/"
```

媒体站点还没有上线过的，只要第二份，下面用到第一份的地方也用它。中央网关前面另有放行清单的，把 `media-identity.caddy` 里列出的路径也加进去。

### 7.3 安装和启用

先设好部署命令要读的两个连接文件。`MEDIA_SSO_ADMIN_DATABASE_FILE` 是第 6 节用过的数据库属主连接，要和 `psql` 用的是同一个账号；这些命令执行完就退出，命令服务自己拿不到它。

```bash
cd "$MEDIA_RELEASE_DIR"
export ADMIN_OWNER_DATABASE_URL_FILE="$MEDIA_SSO_ADMIN_DATABASE_FILE"
export ADMIN_DATABASE_URL_FILE="$MEDIA_WORKBENCH_DATABASE_FILE"
test -f sso.json && docker compose -f compose.business.yaml config --quiet &&
  docker compose -f compose.business.yaml run --rm --no-deps media \
    node -e "for (const name of ['sso.json', 'media-db-url']) fs.readFileSync('/etc/aiao/' + name)" &&
  echo 可以继续
```

最后一条 `docker compose` 用服务自己的账户和挂载，把两个配置文件各读一遍。它另起一个临时容器，读完就删，不影响线上正在跑的服务。

最后一行没有输出「可以继续」就先补齐文件和变量，再往下做。

1. **停掉命令服务**，第一次安装时没有它，跳过。

   ```bash
   docker compose -f compose.business.yaml --profile workbench stop workbench
   ```

2. **备份数据库。**
3. **升级数据库。** 整份是一个事务，失败时什么都没变，改好原因再执行同一份。已经是最新版本时重复执行也没有影响。输出里的 `NOTICE` 不用管，最后一行是 `COMMIT` 才算成功。

   ```bash
   psql -X -v ON_ERROR_STOP=1 -v app_id="$MEDIA_PLATFORM_APP_ID" -v tenant_id="$MEDIA_TENANT_ID" -f database/upgrade.sql
   ```

4. **安装工作台。** `install` 的最后一行必须是「安装完成，核对全部通过」，不是就停下，按列出的问题处理。最后一条只在第一次安装和换口令时执行。

   ```bash
   node workbench-install/workbench.mjs install
   ADMIN_SERVICE_PASSWORD_FILE="$PRIVATE_DIR/workbench-password" node workbench-install/workbench.mjs service-password
   ```

   再确认命令服务要用的两个地址，平台的私有网关都放行：

   ```bash
   curl -sS -w '\n%{http_code}\n' -H "apikey: $SUPABASE_PUBLISHABLE_KEY" "$MEDIA_SSO_GATEWAY_URL/auth/v1/health"
   curl -sS -w '\n%{http_code}\n' -H "apikey: $SUPABASE_PUBLISHABLE_KEY" -H 'content-type: application/json' \
     -d '{}' "$MEDIA_SSO_GATEWAY_URL/rest/v1/rpc/media_console_identity"
   ```

   第一条要回 200。第二条没有带登录令牌，要回 401，内容里有 `"code":"42501"`：说明请求到了数据库，被数据库拒绝。回别的状态或没有这个错误码，是网关没有放行，先在平台那边加上，不然命令服务启动了也认不出任何人。

5. **更新业务 API 和入口。** 平台的 `MEDIA_IDENTITY_ROUTES` 指向新版本目录里的 `media-identity.caddy`，媒体站点换成 `Caddyfile.previous-pages`，校验后重新加载前置代理。到这里工作台还没启用，旧后台照常。

   ```bash
   docker compose -f compose.business.yaml up -d --wait
   ```

6. **指定首名管理员并启用。** 他要有 `workspace:admin`，邮箱已验证。标识在 `auth.users` 里查。打包的 11 条模板同时导入，已经有的不会改。

   ```bash
   ADMIN_TEAM_ID=aiao-media ADMIN_INITIAL_USER_ID=<账号的 UUID> MEDIA_WORKBENCH_ENVIRONMENT=production \
     node workbench-install/workbench.mjs init
   ```

   `MEDIA_WORKBENCH_ENVIRONMENT` 只有 `local`、`test`、`production` 三种，启用以后改不了。前两种能被清空，正式数据一律填 `production`，在副本上演练时填 `test`。旧管理员表里的人一起加为成员，平台上没有管理权限的会跳过，并在输出里列出来。

7. **启动命令服务，再换页面。** 和上一步连着做。命令服务启动以后，把媒体站点换成 `Caddyfile`，重新加载前置代理。

   ```bash
   docker compose -f compose.business.yaml --profile workbench up -d --wait
   ```

8. **核对。**

   - `$MEDIA_PUBLIC_ORIGIN/collaboration-api/config` 返回公开配置；`$MEDIA_PUBLIC_ORIGIN/collaboration-api/health` 是 404，健康检查只在本机看得到。
   - 灵感页的模板都在。以前没有写入过首批模板的，会多出 11 条。
   - 首名管理员从统一登录进后台，刷新以后还在登录状态。
   - 普通成员登录用户端，新建一份作品，在另一台设备上看得到。

9. **添加成员。** 平台先给他们 `workspace:admin`，首名管理员再在后台的「添加成员」里选人、定角色。还要用媒体生成作品的，另外授予 `workspace:use`。
10. **打开审核。** 初始化时合并不需要审核，方便先整理数据。准备好以后在后台的「主干保护」里改，或者执行：

    ```bash
    node workbench-install/workbench.mjs set-policy review
    ```

启动不了时看日志：`docker compose -f compose.business.yaml --profile workbench logs workbench`，里面写着缺什么。

### 7.4 以后每次发版

先照[第 4 节](#4-注册-media构建及上传)把发布包传到新的版本目录，照 7.2 准备入口文件并一起传上去，再照 7.3 做一遍，只有两处不同：第 4 步不用再设口令；第 6 步换成登记数据模式，先演练再登记，`ADMIN_RELEASE_ID` 填发布编号；没有变化时它只回答「数据模式已经是」哪一版：

```bash
ADMIN_RELEASE_ID=<发布编号> node workbench-install/workbench.mjs register-schema --dry-run
ADMIN_RELEASE_ID=<发布编号> node workbench-install/workbench.mjs register-schema
```

第 9、10 步是第一次启用才做的。启用工作台之前的那个版本目录要留着，回退时还要用它的页面。

**升级之前先查工作台是不是旧协作包装的**，查法见[内容工作台](../supabase/workbench.md#先查是不是旧协作包装的)。是的话先停下，在恢复出来的副本里走通再动中央数据库。

**升级以后一定要执行 `install`**：在这之前，管理员以外的成员都进不了后台，命令服务也拒绝启动，并写明缺哪个函数。

### 7.5 其他命令

`node workbench-install/workbench.mjs` 不带命令时列出全部命令。图片模型和音视频能力改由工作台发布、重新导入模板、只核对不改动，做法和自托管相同，见[内容工作台](../supabase/workbench.md#模型和音视频能力改由合并发布)。那份手册里的 `docker compose run --rm workbench-install <命令>`，在这里写成 `node workbench-install/workbench.mjs <命令>`，`-e` 后面的变量写在命令前面。

停用工作台、管理员都进不来时怎么办，见[发布门禁与回滚](rollback.md#回滚)。

### 7.6 升级和安装时的报错

| 报错                                                                  | 原因和做法                                                                                            |
| --------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| `Refusing production upgrade: schema version does not match`          | 数据库不在 schema 30 到 37 之间，`DETAIL` 里是现在的版本。低于 30 的按第 3 节先升到 30。              |
| `Refusing production upgrade: required product tables are missing`    | 连到了别的数据库，或者还没有执行平台迁移。                                                            |
| `数据库里已经有别的应用在用工作台的名字，不安装`                      | 下面列出了是哪些。停下来，和平台侧一起确认，不要删别人的东西。                                        |
| `数据库里已经有别的应用在用媒体的同步表或变更频道，不安装`            | 同上。那个应用的同步要换到自己的数据库，或者媒体不装在这个库里。                                      |
| `Policy media_sso_session on … was not created by this file`          | 只是提醒，升级照常完成。处理办法见下面。                                                              |
| `violates foreign key constraint "sso_binding_…"`                     | `app_id` 或 `tenant_id` 写错了，或者平台还没有登记这个应用、这个组织。                                |
| `Media SSO requires schema 37 and the same registered app and tenant` | `app_id` 或 `tenant_id` 和上次绑定的不同；或者应用没有按共享登录登记、没有 OAuth 客户端，组织已停用。 |
| `canceling statement due to lock timeout`                             | 有别的事务占着表，等了 5 秒没等到。换个空闲的时间再执行同一份。                                       |

旧版的 `media-sso.sql` 按名字的前缀加登录限制，中央数据库里别的应用叫 `media_*`、`rx_*` 的表也会被加上，它们的用户就读不到、写不了。重跑现在的版本会自动去掉，只删和旧版写法完全一样的 `media_sso_session`。同名而写法不同的会留着，并给出上面那条提醒：请和那张表所属的应用一起看清是谁建的，确认是媒体误加的，再由数据库管理员执行 `DROP POLICY media_sso_session ON public.<表名>;`。

升级因为有别的应用在用同步表而停下时，误加的限制也还在。数据库已经是 schema 37 的，可以先用同样的 `app_id` 和 `tenant_id` 单独执行 `media-sso.sql`，把别人的表放开，再处理同步的事。

## 8. 交付状态与放行证据

- 本地可重复构建、浏览器预发、真实 GoTrue 换票、Media API/RLS/Storage/Realtime、专用角色、数据库恢复、原图卷恢复、持久任务冷恢复已验证于一次性环境。
- 内容工作台的升级、安装、启用、回退和四种越权令牌已在一次性环境里验证，平台的权限函数和令牌是替身，见 `aiao-media-workbench:stack-test`。第 7 节的命令在本机逐条执行过，容器用的是 `node:26-slim`，不是部署用的 `node:26.12.0-alpine`，也不在 Linux 的主机网络里。平台侧的书面确认、中央数据库副本上的演练、真的平台令牌和私有网关都还没有，拿到之前不在中央数据库安装。
- 目标机的 SSH 与正式拓扑、实际中央网关/SMTP、账号主档、正式数据恢复和写后回滚仍由运维提供并验收。
- 用户端从密码登录换成统一登录以后，旧平台账号留下的本机副本怎么接入、怎么导出，见[工作区接管](workspace-adoption.md)。这要求设置 `MEDIA_PREVIOUS_DATA_ORIGIN`；没有设置时，页面不会列出旧副本。
- 在以上证据完成前不切流；即使新服务健康，也不能把它当成正式发布通过。
