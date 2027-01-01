# 平台与 Media 同机交付手册

全新的环境不用看这份手册：安装和发布都是 `pnpm release`，见[说明](README.md#发布)。这里只讲自动发布管不到的三件事：已有的 Media 数据怎么接进来（第 3 节）、切流前要验什么（第 6 节）、内容工作台怎么安装（第 7 节）。

## 1. 部署决策

**只有一套身份：平台。** 平台和 Media 共用一套中央 Supabase，不为 Media 创建第二个登录服务。Media Web/Admin 使用独立的 public OAuth 客户端，业务 API 只监听本机，公网入口由平台仓库的部署程序统一管理。

| 组件                 | 发布与持久化边界                                                                |
| -------------------- | ------------------------------------------------------------------------------- |
| 公共服务             | 数据库等单独部署，可以在别的机器上；不随任何一个应用发布                        |
| 平台登录、换票和网关 | 平台仓库负责；只有平台持有服务端身份 Key                                        |
| Media                | 独立的版本目录及 Compose 项目；浏览器运行配置可公开，后台专用数据库连接文件私有 |
| 持久任务             | 独立于版本目录，只有一个 Media 业务实例持有写权限                               |

旧的 `self-hosted` 和 Cloudflare 部署方式保持原样，互不影响。

## 2. 变量从哪里来

服务器上的部署程序按环境配置生成全部变量，写在 `private/media.env`，不用手工准备。手动执行第 6、7 节的命令时，先载入它：

```bash
cd /srv/aiao                       # 部署根目录，环境配置里的 server.root
set -a; . private/media.env; set +a
export MEDIA_RELEASE_DIR="$(readlink -f media/current)" PRIVATE_DIR="$PWD/private"
export MEDIA_PLATFORM_APP_ID=aiao-media
```

`MEDIA_WORKBENCH_PORT`、`MEDIA_WORKBENCH_DATABASE_FILE`、`IDENTITY_PUBLIC_ORIGIN` 和 `SUPABASE_PUBLISHABLE_KEY` 给内容工作台用，部署机上执行 `docker compose` 时都要设好。还没装工作台时也要给：少一个，业务模式的每条 `docker compose` 命令都会报错。那时连接文件可以还不存在。

`MEDIA_MAX_CONCURRENT_TASKS` 可以不给，这时整台服务器同时接 2 个生成任务。平台的部署程序还不写这一项，要改就手工改：在 `private/media.env` 里加一行 `MEDIA_MAX_CONCURRENT_TASKS=<数量>`，重新执行上面几条 `export`，再重建 API：

```bash
docker compose --env-file private/media.env -f "$MEDIA_RELEASE_DIR/compose.business.yaml" up -d --wait media
```

平台的 `setup`、`restore` 和更换密钥会重写 `private/media.env`，这一行会丢，之后要再加一次。两个上限的关系，以及调大之前要看的内存和磁盘，见[同时接几个生成任务](../self-hosted/README.md#同时接几个生成任务)；那里的 `.env` 和 `api` 服务名只用于独立部署。

组织 ID 和 OAuth 客户端 ID 在 `private/registration.json`。数据库属主的连接不在 `media.env` 里，它只给一次性的命令用，自己写一个只有 root 能读的文件，用 `MEDIA_SSO_ADMIN_DATABASE_FILE` 指过去，用完删掉。

## 3. 决定身份主档与数据库准备方式

必须先审核唯一的账号主档，不按邮箱自动合并旧账号，不继承旧刷新令牌。

- **全新联合环境**：自动发布会处理。它强制先发布 Media（执行 `database/bootstrap-empty.sql`），再发布平台（执行平台的迁移），顺序反了会直接拒绝。
- **已有 Media 数据的环境**：先在备份恢复出来的副本里做。低于 Media schema 30 的，用各版本自己的升级文件升到 30；然后准备中央平台迁移，登记应用和组织；最后执行发布包的 `database/upgrade.sql`，它把 schema 30 以后的版本一次升完，见第 6 节。全程保留 `auth.users.id`、工作区与原图路径。只有审核确认该身份源为主档后，才能将它用于平台。
- **已有平台数据的环境**：不得执行 Media 空库 bootstrap。先针对现有平台 schema 和旧 Media 数据设计独立的合并/导入迁移，核对 UUID 与外键；本版本不提供通用双库自动合并。

将以下数据库准备操作纳入上传后、启动前的审核清单，不在本地构建时执行。数据库变更使用目标环境专用 DBA 会话执行 `psql -X -v ON_ERROR_STOP=1 -f <approved-sql-file>`。平台 migration ledger 不允许无账本的历史数据库直接套用或篡改已执行迁移。两套身份源未完成主档审核时停在本步骤。

灵感页的首批模板在 `database/seed-templates.sql`，自动发布第一次启用时会写入。手动准备数据库的，在启动新版 Web 之前用同一个会话执行它；库里已有的模板不会改动，工作台已启用时它会拒绝执行，见[首批提示词模板](../supabase/platform-services.md#首批提示词模板)。

已有数据的库准备好以后，仍然用 `pnpm release` 发布：部署程序看到库里已经有 Media 的表，就不再做空库初始化，只执行升级。

## 4. 登记和上传

都由自动发布完成：平台第一次发布时登记 Media 应用、组织、OAuth 客户端和两个角色（`aiao-media:workspace:use`、`aiao-media:workspace:admin`），回调是 `${MEDIA_PUBLIC_ORIGIN}/auth/callback` 和 `${MEDIA_PUBLIC_ORIGIN}/admin/auth/callback`。换了域名，重新执行平台仓库的 `setup` 会一起更新。

Media 的管理角色不会自动成为平台管理员，成员的角色在平台的管理后台授予。

## 5. 身份验收

`pnpm release <环境> verify` 用真实账号走一遍登录、换票、积分、原图上传下载、实时频道和续期。它代替不了浏览器，第一次上线还要用真实平台账号完成 Web/Admin 登录、跨应用免输密码、刷新、退出和错误回调检查。普通成员不能进入 Admin。确认旧安装和密码入口返回拒绝结果。

## 6. 业务准备、验收与切流

动手之前，不管装不装内容工作台，都要拿到平台侧的书面确认：没有别的应用在用 `public` 里的同步表（`rx_change`、`rx_branch`、`rx_backend`、`rx_branch_owner`、`rx_change_history`、`rx_sync_entity`、`rx_change_pending`、`rx_change_before_rebuild`、`rx_push_receipt`、`rx_push_client`）、同步函数（`rx_*`），以及名字是 `rx:changes` 或以 `rx:changes:` 开头的实时频道。这些只给媒体的账号用，别的应用的用户读不到变更，也收不到通知。`database/upgrade.sql` 和工作台的安装会先查一遍，有人在用就停下，列出登记了同步的表和相关的策略、触发器、函数、视图；单独执行 `media-sso.sql` 不查。别的应用从浏览器订阅频道、直接调用函数，或者由另外的服务往频道里发消息，数据库里都看不出来，只能靠平台侧确认。

从 schema 40 或更早升到 41 会重做变更日志，从执行到提交，中央库 `public` 里的表读写都等着，**别的应用的表也在内**，登录和上传也可能等着。已经在用的环境要先发布一版 schema 40，再升到 41，不能跳，见[说明](README.md#发布)。先在恢复出来的副本上跑一遍、记下时长，和平台侧约好时间再发布。要看哪几行输出、停下来怎么办，见[平台同步 SQL 0.1.0](../supabase/platform-services.md#平台同步-sql-010schema-41)。以后每次发版都会再执行一遍：只核对日志，每十万条几秒钟，但同样先锁住 `public` 里全部的表，有人占着满一分钟就停下来，这次发版要重来。

自动发布已经包含下面这些步骤。只有在恢复出来的副本上手动演练时，才在 Media 发布目录以 DBA 连接逐条执行：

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

角色准备命令需要 DBA 文件与专用连接文件变量，业务容器只读取后者。完成后不再给业务服务注入 DBA 凭据。对账通过前不开放正式写入。

按 [发布门禁与回滚](rollback.md) 进行正式数据副本恢复和写入后的回滚演练。测试应用越权、跨用户、撤权、双设备续接和原图恢复；验证工作区身份接管不会重建或清除本地数据。旧库与新库只能有一侧接受写入。

## 7. 内容工作台

内容工作台让几个人一起改提示词模板、图片模型和音视频能力：先在分支上改，审核、合并以后才公开。它由两部分组成：装在中央数据库里的表和函数，和一个只监听本机端口的命令服务。不启用它，登录、生成、同步和旧后台都照常。

**自动发布现在不管它**：安装、启用和以后每次升级都要照本节手动做，命令按 `/srv/aiao` 的目录写，还没有在真实服务器上走过。没启用时，后台的这几页会说明「协作工作台还没有启用」，其他页面照常。

启用以后，谁能进后台由工作台的「成员与权限」决定，平台的 `workspace:admin` 只是前提：两样都有才进得来。

### 7.1 动手之前

1. **拿到平台侧的书面确认**：中央数据库里没有别的应用在用 `rx_team` 这个 schema 和 `rx_caller_grants()` 这个函数，包括从浏览器直接调用。有人在用，或者确认不了，就停在这里，不在中央数据库安装。安装脚本自己也会查，但它只看得到数据库里的使用，看不到别的应用的浏览器代码。

   同步表、同步函数和 `rx:changes` 频道的确认见[第 6 节](#6-业务准备验收与切流)，还没有拿到的，在这里一起补上。

2. **在恢复出来的副本上完整走一遍**，包括[回退](rollback.md#回滚)，记下 7.3 第 3 步的升级用了多久。升级是一个事务，结束之前中央数据库上的登录、文件和实时消息都可能要等它，**所有应用**都受影响。按记下的用时安排维护窗口，通知其他应用。
3. **先启用，再授权。** 工作台启用之前，平台上有 `workspace:admin` 的人都是媒体的完整管理员。准备让他当编辑、审核者或查看者的人，等 7.3 做完再授予 `workspace:admin`。
4. **通知现在的后台用户。** 从 7.3 第 6 步到第 7 步之间，后台保存不了内容；除了首名管理员和旧管理员表里仍有平台权限的人，其他人会进不了后台，要等首名管理员添加。

### 7.2 准备变量和连接文件

先照[第 2 节](#2-变量从哪里来)载入变量，下面还要用到：

| 变量            | 内容                                                                 |
| --------------- | -------------------------------------------------------------------- |
| `DATABASE_HOST` | 数据库地址，环境配置里 `services` 的那一项；装在本机时是 `127.0.0.1` |
| `DATABASE_PORT` | 数据库端口，直接连 PostgreSQL，不经过连接池                          |

第一次安装时，给命令服务准备一个只有它用的数据库口令和连接文件：

```bash
umask 077
openssl rand -hex 24 > "$PRIVATE_DIR/workbench-password"
printf 'postgresql://admin_collaboration:%s@%s:%s/postgres\n' \
  "$(cat "$PRIVATE_DIR/workbench-password")" "$DATABASE_HOST" "$DATABASE_PORT" > "$MEDIA_WORKBENCH_DATABASE_FILE"
chown "$MEDIA_API_UID:$MEDIA_API_GID" "$MEDIA_WORKBENCH_DATABASE_FILE"
```

容器里的命令服务用 `MEDIA_API_UID` 读这个文件，权限只能是 0600 或 0400，否则它不启动。7.3 的部署命令也要读它，所以用 root 或这个账户执行。

入口的转发规则随 Media 发布已经装好，不用另外准备。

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

5. **确认线上就是这个版本**：`MEDIA_RELEASE_DIR` 要和 `pnpm release <环境> status` 显示的 Media 版本一致。到这里工作台还没启用，后台照常。

6. **指定首名管理员并启用。** 他要有 `workspace:admin`，邮箱已验证。标识在 `auth.users` 里查。打包的 11 条模板同时导入，已经有的不会改。

   ```bash
   ADMIN_TEAM_ID=aiao-media ADMIN_INITIAL_USER_ID=<账号的 UUID> MEDIA_WORKBENCH_ENVIRONMENT=production \
     node workbench-install/workbench.mjs init
   ```

   `MEDIA_WORKBENCH_ENVIRONMENT` 只有 `local`、`test`、`production` 三种，启用以后改不了。前两种能被清空，正式数据一律填 `production`，在副本上演练时填 `test`。旧管理员表里的人一起加为成员，平台上没有管理权限的会跳过，并在输出里列出来。

7. **启动命令服务。** 和上一步连着做。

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

先用 `pnpm release` 发布，数据库升级已经包含在里面。发布完马上照 7.3 做一遍，在这之前管理员以外的成员进不了后台。只有三处不同：跳过第 3 步；第 4 步不用再设口令；第 6 步换成登记数据模式，先演练再登记，`ADMIN_RELEASE_ID` 填发布编号；没有变化时它只回答「数据模式已经是」哪一版：

```bash
ADMIN_RELEASE_ID=<发布编号> node workbench-install/workbench.mjs register-schema --dry-run
ADMIN_RELEASE_ID=<发布编号> node workbench-install/workbench.mjs register-schema
```

第 9、10 步是第一次启用才做的。启用工作台之前的那个版本目录要留着，回退时还要用它的页面。

**升级之前先查工作台是不是旧协作包装的**，查法见[内容工作台](../supabase/workbench.md#先查是不是旧协作包装的)。是的话先停下，在恢复出来的副本里走通再动中央数据库。第一次换到 0.1.0 的协作包，**停命令服务要提到 `pnpm release` 之前**，升级前后核对什么、怎么回退，见[从 0.0.33 的协作包升上来](../supabase/workbench.md#从-0033-的协作包升上来)。

**升级之前还要核对存着的供应商地址**，有一条不合格，新版 API 就读不出整份目录。查法见[平台服务配置与运维](../supabase/platform-services.md#平台模型与任务配置)，三处都要查，不合格的先换掉再发布。

**升级以后一定要执行 `install`**：在这之前，管理员以外的成员都进不了后台，命令服务也拒绝启动，并写明缺哪个函数。

### 7.5 其他命令

`node workbench-install/workbench.mjs` 不带命令时列出全部命令。图片模型和音视频能力改由工作台发布、重新导入模板、只核对不改动，做法和自托管相同，见[内容工作台](../supabase/workbench.md#模型和音视频能力改由合并发布)。那份手册里的 `docker compose run --rm workbench-install <命令>`，在这里写成 `node workbench-install/workbench.mjs <命令>`，`-e` 后面的变量写在命令前面。

停用工作台、管理员都进不来时怎么办，见[发布门禁与回滚](rollback.md#回滚)。

### 7.6 升级和安装时的报错

| 报错                                                                  | 原因和做法                                                                                                                                                                                                                                                                   |
| --------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Refusing production upgrade: schema version does not match`          | 数据库不在 schema 30 到 41 之间，`DETAIL` 里是现在的版本。低于 30 的按第 3 节先升到 30。                                                                                                                                                                                     |
| `Refusing production upgrade: required product tables are missing`    | 连到了别的数据库，或者还没有执行平台迁移。                                                                                                                                                                                                                                   |
| `数据库里已经有别的应用在用工作台的名字，不安装`                      | 下面列出了是哪些。停下来，和平台侧一起确认，不要删别人的东西。                                                                                                                                                                                                               |
| `数据库里已经有别的应用在用媒体的同步表或变更频道，不安装`            | 同上。那个应用的同步要换到自己的数据库，或者媒体不装在这个库里。列出来的都是 `rx_` 开头的函数时，多半是在升过级的库上执行了旧版的 `install`：改用新版发布包里的，准备退回旧版时也一样，见[只退应用之前补上新版的安装](../supabase/workbench.md#只退应用之前补上新版的安装)。 |
| `产品的数据库还没升级到 schema 41，先执行编号迁移`                    | 先执行第 3 步的 `database/upgrade.sql`，再重跑 `install`。确实升过的，看是不是连到了别的数据库。                                                                                                                                                                             |
| `数据库没有通过核对，命令服务不启动`                                  | 下面列出了是哪几条。多半是升级以后新版的 `install` 还没通过，程序退回了旧版也一样：执行新版的 `install`，再启动命令服务。                                                                                                                                                    |
| `Policy media_sso_session on … was not created by this file`          | 只是提醒，升级照常完成。处理办法见下面。                                                                                                                                                                                                                                     |
| `violates foreign key constraint "sso_binding_…"`                     | `app_id` 或 `tenant_id` 写错了，或者平台还没有登记这个应用、这个组织。                                                                                                                                                                                                       |
| `Media SSO requires schema 41 and the same registered app and tenant` | `app_id` 或 `tenant_id` 和上次绑定的不同；或者应用没有按共享登录登记、没有 OAuth 客户端，组织已停用。                                                                                                                                                                        |
| `Media SSO requires a platform release with public user accounts`     | 登录平台的版本太旧，还没有普通用户。先升级平台，再执行同一份，见[普通用户](README.md#普通用户)。                                                                                                                                                                             |
| `rx: check these before the change log is rebuilt`                    | 重做日志之前有要人先看过的，逐条列在下面。做法见[平台同步 SQL 0.1.0](../supabase/platform-services.md#平台同步-sql-010schema-41)。                                                                                                                                           |
| `rx: other sessions kept using the tables for a whole minute`         | 一直有人占着表：没结束的事务、长查询、正在备份。结束那个会话再执行同一份。                                                                                                                                                                                                   |
| `canceling statement due to lock timeout`                             | 有别的事务占着表，等了 5 秒没等到。换个空闲的时间再执行同一份。                                                                                                                                                                                                              |

旧版的 `media-sso.sql` 按名字的前缀加登录限制，中央数据库里别的应用叫 `media_*`、`rx_*` 的表也会被加上，它们的用户就读不到、写不了。重跑现在的版本会自动去掉，只删和旧版写法完全一样的 `media_sso_session`。同名而写法不同的会留着，并给出上面那条提醒：请和那张表所属的应用一起看清是谁建的，确认是媒体误加的，再由数据库管理员执行 `DROP POLICY media_sso_session ON public.<表名>;`。

升级因为有别的应用在用同步表而停下时，误加的限制也还在。数据库已经是 schema 41 的，可以先用同样的 `app_id` 和 `tenant_id` 单独执行 `media-sso.sql`，把别人的表放开，再处理同步的事。

## 8. 交付状态与放行证据

- 本地可重复构建、浏览器预发、真实 GoTrue 换票、Media API/RLS/Storage/Realtime、专用角色、数据库恢复、原图卷恢复、持久任务冷恢复已验证于一次性环境。
- 内容工作台的升级、安装、启用、回退和四种越权令牌已在一次性环境里验证，平台的权限函数和令牌是替身，见 `aiao-media-workbench:stack-test`。第 7 节的命令在本机逐条执行过，容器用的是 `node:26-slim`，不是部署用的 `node:26.12.0-alpine`，也不在 Linux 的主机网络里。平台侧的书面确认、中央数据库副本上的演练、真的平台令牌和私有网关都还没有，拿到之前不在中央数据库安装。
- 正式邮件服务、账号主档、正式数据恢复和写后回滚仍由运维提供并验收。
- 用户端从密码登录换成统一登录以后，旧平台账号留下的本机副本怎么接入、怎么导出，见[工作区接管](workspace-adoption.md)。这要求设置 `MEDIA_PREVIOUS_DATA_ORIGIN`；没有设置时，页面不会列出旧副本。
- 在以上证据完成前不切流；即使新服务健康，也不能把它当成正式发布通过。
