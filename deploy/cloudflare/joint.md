# 联合部署（Cloudflare）

Media 作为平台子应用跑在 Cloudflare 上：登录用平台的统一登录，数据在平台的 Supabase 项目里，管理端和内容工作台都能用。和[现在的 Cloudflare 站点](local-first-pages.md)是两个 Worker，名字、存储桶、任务对象都分开，发布其中一个不影响另一个。

代码和演练配置已经有了，**还没有在 Cloudflare 上部署过**，见[还没有验证的](#还没有验证的)。需求和验收见 [MEDIA-US-010](../../requirements/stories/platform/MEDIA-US-010-cloudflare-joint.md)。

## 组成

```text
浏览器 ── https://<Media 域名>
  ├── 页面、脚本 ──────────────── Static Assets（用户端和真的管理端）
  ├── /api/* ──────────────────── Worker（src/joint-worker.ts）── Hyperdrive ── 平台数据库
  │                                  └── RelayTask 持久对象 ── R2 加密结果
  └── /collaboration-api/{config,teams,workspaces}
                                   └── WorkbenchContainer 持久对象 ── 容器里的命令服务 ── 平台数据库
浏览器、Worker、命令服务 ── https://<平台身份域名>（账号、数据接口、文件、实时消息）
```

| 部分       | 说明                                                                                                                            |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------- |
| 配置       | `apps/api/wrangler.json` 的 `joint` 环境，名字 `aiao-media-joint`。里面的域名、客户端和 Hyperdrive 编号都是示例，发布时从变量填 |
| 数据库连接 | 每次调用新建一个连接，用完就关。Worker 和持久对象各自连接，都用 `media_sso_login`，不拿属主口令，也没有服务角色密钥             |
| 命令服务   | 全站一个容器，第一条命令来时启动，空闲 10 分钟以后退出。Worker 出了新版本，下一条命令会把旧容器换掉                             |
| 安全响应头 | 和自托管入口用同一份（`deploy/self-sso-hosted/config.mjs`），发布时写进 `_headers`                                              |
| 关掉的功能 | 单独安装、邮箱密码登录、测试计费、桌面版来源，和 Node 的联合部署一样                                                            |

设置不全、缺 Hyperdrive，或者环境里出现服务角色密钥时，所有地址都回 503，不会退回自己的账号服务；原因在 Worker 日志里，只写变量名。

## 要准备的

- Cloudflare 账号开通 Workers 付费计划（容器需要）和 R2，域名已经在这个账号里，并打开「始终使用 HTTPS」。
- 平台的 Supabase 项目。平台迁移、登录域和换票接口由平台仓库 `aiao-enterprise` 部署。
- 平台身份域名放行 Media 用到的地址，清单在 [`identity-paths.mjs`](../self-sso-hosted/identity-paths.mjs)。
- 执行发布的电脑上有 Docker：Wrangler 要在本机构建命令服务的镜像。
- 发布包：`pnpm nx run aiao-media:package-self-sso-hosted`，数据库文件在 `tmp/media-self-sso-hosted/`。

## 步骤

### 1. 数据库

顺序不能换。都用数据库属主执行，直接连数据库，不经过连接池；文件和命令在发布包目录里。

1. **Media 的空库结构**：`database/bootstrap-empty.sql`。只能在全新的项目里执行，而且要在平台迁移之前。
2. **平台迁移**：在平台仓库执行。
3. **登记应用**：在平台登记 Media，公开来源、两个回调和 OAuth 客户端要和下面的变量一致，并建好 `<应用 ID>:workspace:use` 和 `<应用 ID>:workspace:admin` 两个权限。
4. **联合部署的授权**：

   ```bash
   psql "$OWNER_URL" -X -v ON_ERROR_STOP=1 -v app_id="$MEDIA_PLATFORM_APP_ID" -v tenant_id="$MEDIA_TENANT_ID" -f media-sso.sql
   ```

5. **Media 运行时登录**：`MEDIA_SSO_ADMIN_DATABASE_FILE` 是属主连接文件，`MEDIA_SSO_DATABASE_FILE` 是要生成的文件，权限都是 0600；还要设好 `MEDIA_PLATFORM_APP_ID` 和 `MEDIA_OAUTH_CLIENT_ID`。

   ```bash
   node api/dist-node/sso-role.mjs
   ```

   Hyperdrive 没有写明能传 `statement_timeout`，单条语句的上限设在这个登录上：

   ```sql
   ALTER ROLE media_sso_login SET statement_timeout = '5s';
   ```

6. **内容工作台**：照[同机交付手册第 7 节](../self-sso-hosted/cohosted-release.md#7-内容工作台)执行 `install`、`service-password`、`init` 和 `verify`。那一节里停启容器的命令不用执行。

### 2. Hyperdrive 和存储桶

```bash
cd apps/web
pnpm exec wrangler hyperdrive create aiao-media-joint --caching-disabled --sslmode require --connection-string "$(cat "$MEDIA_SSO_DATABASE_FILE")"
pnpm exec wrangler r2 bucket create aiao-media-joint-relay-results
pnpm exec wrangler r2 bucket lifecycle add aiao-media-joint-relay-results relay-results-1d --expire-days 1
pnpm exec wrangler r2 bucket create aiao-media-joint-relay-inputs
pnpm exec wrangler r2 bucket lifecycle add aiao-media-joint-relay-inputs relay-inputs-1d --expire-days 1
```

- **`--caching-disabled` 不能省。** Hyperdrive 默认把读到的结果留 60 秒，改了模型、图片上限或供应商密钥以后还会读到旧的。
- 连接串必须是 `media_sso_login`。用属主或别的账号时，`/api/health` 回 503，业务请求也不处理。

### 3. 发布

| 变量                                             | 内容                      |
| ------------------------------------------------ | ------------------------- |
| `MEDIA_PUBLIC_ORIGIN`                            | Media 的公开来源          |
| `AUTH_PUBLIC_ORIGIN`                             | 平台统一登录来源          |
| `PLATFORM_API_PUBLIC_ORIGIN`                     | 平台换票接口来源          |
| `IDENTITY_PUBLIC_ORIGIN`                         | 平台身份域名              |
| `MEDIA_PLATFORM_APP_ID`、`MEDIA_OAUTH_CLIENT_ID` | 第 1 步登记的应用和客户端 |
| `SUPABASE_PUBLISHABLE_KEY`                       | 平台项目的公开 Key        |
| `MEDIA_HYPERDRIVE_ID`                            | 第 2 步输出的编号         |
| `CLOUDFLARE_API_TOKEN`、`CLOUDFLARE_ACCOUNT_ID`  | 发布凭据，演练不需要      |

前七个和自托管联合部署的同名变量含义相同。构建时不要设 `AIAO_SUPABASE_URL` 和 `AIAO_SUPABASE_ANON_KEY`，带了旧账号配置的产物会被拒绝。

```bash
pnpm nx run aiao-media:joint-deploy-check   # 只演练：检查产物、构建镜像，不发布
pnpm nx run aiao-media:joint-deploy         # 发布
pnpm --dir apps/web exec wrangler secret put MEDIA_WORKBENCH_DATABASE_URL --name aiao-media-joint
```

- 演练不给变量时用仓库里的示例值。真的发布缺任何一个都会拒绝。
- `MEDIA_WORKBENCH_DATABASE_URL` 是工作台专用角色 `admin_collaboration` 的连接串，第一次发布以后设置，之后换口令时再设。没设时命令服务回 502，其他功能照常。
- `MEDIA_PUBLIC_ORIGIN` 填的是现有站点的域名时拒绝发布，要加 `--replace-live-domain`。换过去以后，旧站点的账号、作品和没取回的任务不会自动过来，先看[工作区身份迁移](../self-sso-hosted/workspace-adoption.md)。

### 4. 核对

1. `GET /api/health` 回 `{"ok":true}`：Hyperdrive 连得上，登录账号、应用和客户端都对。
2. 用户端和 `/admin/` 都能用统一登录进去，没有权限的账号进不去。
3. 管理端打开工作台，推送一次改动。第一条命令要等容器启动。
4. `GET /collaboration-api/health` 回 404：它只给容器自己用。
5. 生成一张图片，扣费、取回和删除都正常。

## 更新、回退和排查

- **更新**：先升级数据库，再执行 `joint-deploy`，步骤见[下面](#更新)。
- **回退**：`wrangler rollback --name aiao-media-joint`，数据库不退，旧版在新库上照常工作。装过工作台的，升级数据库以后要等新版的 `install` 通过再回退，不然旧版的命令服务也起不来，见[只退应用之前补上新版的安装](../supabase/workbench.md#只退应用之前补上新版的安装)。加了新的持久对象类以后，不能退到加之前的版本。
- **`/api/health` 回 503**：看 Worker 日志。写着 `misconfigured` 是设置问题，后面有变量名；没有就是数据库连不上，或者登录账号、应用绑定不对。
- **命令回 502**：Worker 日志里 `Workbench service unavailable` 后面是原因。`exited before it was ready` 说明服务自己拒绝启动，多半是连接串不是 `admin_collaboration`，或者工作台没装好；用同一个连接串在本机跑 `workbench.mjs verify` 能看到具体是哪一条。
- 没取回的生成任务在设置有问题时不会丢，每 30 秒再试一次。

### 更新

`joint-deploy` 不碰数据库，也不替你备份：和自托管的 `pnpm release` 不一样，升级要自己执行。

1. 用要发布的提交打发布包，备份数据库。
2. 升级数据库。用属主的账号，直连或者会话模式的连接串，不经过 Hyperdrive。它和自托管的联合部署是同一份文件，升完剩下的全部版本，最后重放 `media-sso.sql`；整份是一个事务，可以重复执行：

   ```bash
   psql "$OWNER_URL" -X -v ON_ERROR_STOP=1 -v app_id="$MEDIA_PLATFORM_APP_ID" -v tenant_id="$MEDIA_TENANT_ID" -f database/upgrade.sql
   ```

3. 核对升上去了：版本是这一版的（现在是 `aiao-media schema 41`），`changeWriter` 和 `pushLog` 都是 1。库停在 38 到 40 时，后面没有一步会发现：`joint-deploy` 不查数据库，Worker 的就绪检查只看记账函数的授权，`/api/health` 照样回 `{"ok":true}`。

   ```bash
   psql "$OWNER_URL" -X -At -c "SELECT obj_description('media_private'::regnamespace, 'pg_namespace'), public.rx_server_protocol()"
   ```

4. 执行 `joint-deploy`。命令服务的新镜像随 Worker 一起生效。
5. 装过工作台的，马上照[同机交付手册 7.4](../self-sso-hosted/cohosted-release.md#74-以后每次发版)重跑 `install`、登记数据模式，停启容器的命令不用执行。做完之前，管理员以外的成员进不了后台，新的命令服务也起不来，命令回 502。

升到 schema 41 的那一次会重做变更日志，动手之前先看[平台同步 SQL 0.1.0](../supabase/platform-services.md#平台同步-sql-010schema-41)：在副本上跑一遍，和平台侧约好时间，要看哪几行输出，停下来或者要退回怎么办。已经在用的同样不能从更早的版本直接跳到 41：先用 schema 40 的最后一版更新一次（那一次第 3 步只核对版本是 40），再升。和那里写的有两处不同：

- 这里没有 `$MEDIA_RELEASE_DIR`。那里第 1 步的第二条命令，要在上次发布用的那个提交的检出里查：`grep -c rx_change_read_own_void infra/supabase/workbench/name-guard.sql`。
- 不用停 Worker。提交之前业务请求会等到超时、回 503，生成任务要退的积分和要让出的名额每 30 秒重试一次；提交以后，还没换掉的旧版 Worker 照常处理。

## 还没有验证的

本机用 Wrangler 的本地运行环境接演练数据库走过：数据库就绪检查、积分和目录读取、持久对象里的连接、静态文件规则、命令服务启动和转发。下面几项要在真的环境里做：

- Hyperdrive 本身，包括关掉缓存以后的读取，和它到 Supabase 的连接。
- 托管项目上的 `database/upgrade.sql`。在同一版本的 PostgreSQL 容器里用不是超级用户的属主升级、退回、再升级过，没有在真的托管项目上跑过。
- 容器连 Supabase 数据库。直连地址可能只有 IPv6，连不上时改用会话模式的连接池，用户名是 `admin_collaboration.<项目编号>`。命令服务的代码接受这种写法，没有实测。
- 第一次发布以后容器多久能用。超过 20 秒没就绪会先回 502，过一会儿再试。
- 真的平台登录、文件续传、实时消息和工作台协作，以及带真实供应商的生成。
- 从现有站点换域名、回退和 Workers 付费计划的实际费用。
