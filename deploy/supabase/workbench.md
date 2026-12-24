# 内容工作台：安装、升级与回退

提示词模板在后台的编辑、审核和发布由内容工作台负责。它有两部分：

- **数据库里的工作台**：成员、历史、合并请求和发布函数。由部署命令 `workbench` 安装，不在编号升级包里。
- **命令服务**：一个 Node 进程，执行推送、审核和合并。它只有公开 key 和受限角色 `admin_collaboration` 的连接串，没有签名密钥，也没有服务角色密钥。

用户端不依赖它：命令服务停了，已发布的模板、登录和云同步都照常，只是后台暂时改不了内容。

## 验证到哪一步

下面的步骤目前**只在一次性环境里走通过，还没有在正式服务器上执行过**：

| 内容                                         | 在哪里验证                                                                               |
| -------------------------------------------- | ---------------------------------------------------------------------------------------- |
| 安装、角色、发布、回退、清空、登记数据模式   | `pnpm nx run aiao-media-workbench:stack-test`，一次性 Supabase，CI 里也跑                |
| 自托管的两个容器按本文的命令安装、启动、回退 | 本机手工演练，一次性 Supabase。用的是 `node:26-slim`，不是部署用的 `node:26.12.0-alpine` |
| Caddy 的转发范围、请求体上限、缓存和 404     | `pnpm nx run aiao-media:self-hosted-caddy-test`，真的 Caddy 镜像加替身服务，CI 里跑      |
| 正式服务器上的安装、证书、浏览器登录和性能   | 还没有                                                                                   |
| 联合部署（统一登录）                         | 还没有，不要照本文在中央数据库上安装                                                     |

## 第一次启用（自托管）

先备份数据库，并按[平台服务配置与运维](platform-services.md)升到 schema 36。以下命令都在部署目录（`tmp/self-hosted`）里执行。

1. **准备文件**。重跑 `aiao-media:prepare-self-hosted`。它在 `.env` 里补上随机生成的 `MEDIA_WORKBENCH_DB_PASSWORD`，生成 `workbench/`（命令服务）和 `workbench-install/`（一次性安装包），其余的值不变。

   目录里已有的 `compose.yaml` 和 `Caddyfile` 与新版不同时不会被覆盖，新版写成旁边的 `compose.yaml.new` 和 `Caddyfile.new`，命令的输出里会说明。没有在服务器上改过这两个文件的，直接用 `.new` 换掉；改过的，把 `.new` 里的 `workbench`、`workbench-install` 两个服务、`workbench` 网络、Caddy 的 `MEDIA_WORKBENCH_ADDRESS`，以及 Caddyfile 里 `/admin/*` 和 `/collaboration-api/*` 两段合进去。合并完再往下走，下次准备文件时 `.new` 会更新或清掉。

2. **安装工作台**。最后一行必须是「安装完成，核对全部通过」；不是就停下，按列出的问题处理，不要往下走。

   ```bash
   docker compose run --rm workbench-install install
   docker compose run --rm workbench-install service-password
   ```

3. **初始化**。首名管理员要是邮箱已验证、没有停用的账号，标识在 `auth.users` 里查。已有的管理员会一起加为成员，打包的 11 条模板在这一步导入。

   ```bash
   docker compose run --rm \
     -e ADMIN_TEAM_ID=aiao-media \
     -e ADMIN_INITIAL_USER_ID=<账号的 UUID> \
     -e MEDIA_WORKBENCH_ENVIRONMENT=production \
     workbench-install init
   ```

   `MEDIA_WORKBENCH_ENVIRONMENT` 只有 `local`、`test`、`production` 三种，第一次启用以后改不了，回退再启用也一样。只有前两种能清空，正式数据一律填 `production`。

4. **启动命令服务，再让 API 和 Caddy 换上新版**。这两个容器启动时才读程序和配置，文件换了要重建才生效。

   ```bash
   docker compose up -d --wait workbench
   docker compose up -d --force-recreate --wait api
   docker compose up -d --force-recreate caddy
   ```

5. **核对入口**。`https://<站点>/collaboration-api/config` 返回公开配置；`https://<站点>/collaboration-api/health` 必须是 404，健康检查只在服务器内部可见。
6. **换上新版静态文件**，用首名管理员登录后台，在「成员」里添加编辑者和审核者。
7. **打开审核**。初始化时主干保护是「无需审核」，方便先整理数据。准备好以后在后台改成「需要审核」，或者执行 `docker compose run --rm workbench-install set-policy review`。

工作台启用后，旧的模板页面和旧接口都不能再改模板，数据库会直接拒绝。加减管理员也只认「成员」页面和下面的应急命令，`aiao-media:admin-membership` 会被拒绝。

命令服务装好之前会反复重启，日志里写着缺什么，这是正常的。Caddy 用主机网络，经固定地址 `172.31.251.2` 找到命令服务；和主机已有的网段冲突时，在 `.env` 里一起改 `MEDIA_WORKBENCH_SUBNET` 和 `MEDIA_WORKBENCH_ADDRESS`。

入口允许 5 MiB 的请求体，命令服务自己的上限是 4 MiB，所以实际能推送的一次改动不超过 4 MiB。

## 导入模板

`init` 已经导入过。中途失败时单独补导，导入过的不会重复。线上的模板没有全部导入之前，工作台里的合并会被拒绝，免得没导入的被撤下：

```bash
docker compose run --rm workbench-install import-templates
```

导入走和页面相同的推送与合并，所以主干保护是「需要审核」时会拒绝，先改回「无需审核」，导完再打开。

导入时留意命令的输出，它会逐条列出这些模板：

- 在旧页面撤下过的打包模板，导入后是「内部」的，不会重新公开。
- 存过、但还没公开的修改不会导入，工作台里是线上正在用的版本。要保留的话先在旧页面发布，再启用工作台。
- 线上的模板不合格时一条都不导入。先执行 `rollback`，在旧页面改好，再执行 `install` 和 `init`。

## 升级

初始化只做一次。以后每次发版把那一步换成**登记数据模式**：

1. 备份数据库，`docker compose stop workbench`，再执行这一版的编号升级包。
2. 重跑 `aiao-media:prepare-self-hosted`，换成新的安装包、命令服务和 API。出现 `compose.yaml.new` 或 `Caddyfile.new` 时，按第一次启用的第 1 步合并。
3. 重新安装。编号升级会重放平台 SQL，把工作台改过的授权换回默认，所以每次升级之后都要跑。

   ```bash
   docker compose run --rm workbench-install install
   ```

4. 先演练，再登记。`ADMIN_RELEASE_ID` 填发布编号，会记进操作记录。

   ```bash
   docker compose run --rm -e ADMIN_RELEASE_ID=<发布编号> workbench-install register-schema --dry-run
   docker compose run --rm -e ADMIN_RELEASE_ID=<发布编号> workbench-install register-schema
   ```

5. 重建命令服务和 API，它们启动时才读新的程序。`Caddyfile` 换过的话 Caddy 也要重建。最后换静态文件。

   ```bash
   docker compose up -d --force-recreate --wait workbench api
   docker compose up -d --force-recreate caddy
   ```

已有的内容和成员都保留，模板不会再导入一次。后台开着的旧页面会继续用旧版，关掉重新打开才是新版，见[断网打开与换版](../installation.md#断网打开与换版)。

改实体时**不要给已经登记的实体加字段**，可以为空的也不行：打开过旧版的浏览器补不上新列，那台设备上这种记录会既改不了也拉不下来。能做的是新增实体，或者只改约束。`scripts/schema-manifest.mjs` 会拒绝不支持的改法。

## 回退

```bash
docker compose stop workbench
docker compose run --rm workbench-install rollback
```

然后把静态文件换回上一版。浏览器里后台的离线缓存会跟着换，不用另外清。

- 旧页面恢复可写，能撤下工作台发布的模板；工作台里标为「内部」的模板不会重新公开。旧页面自己存过的草稿都还在。
- 协作数据和成员都留在库里，用户端的云同步照常。
- **回退以后不要再执行[模板的种子 SQL](platform-services.md#首批提示词模板)**：它会把已经撤下的模板重新公开。
- 命令服务保持停止。回退之后它的启动核对通不过，`up -d` 拉起来也只会反复重启。

重新启用时再跑一次 `install` 和 `init`，`ADMIN_TEAM_ID` 和 `MEDIA_WORKBENCH_ENVIRONMENT` 用原来的，再启动命令服务。公开目录会回到工作台主干上的内容，回退期间在旧页面做的修改会被盖掉。

名称、成员和首名管理员都沿用原来的，这时 `ADMIN_INITIAL_USER_ID` 仍要填，但不起作用；当初的首名管理员停用或删掉了也不影响。回退期间加的管理员会成为成员，撤掉的不再是管理员。启用后没有管理员能登录时，用下面的应急命令指定一名。

## 应急：管理员都进不来

有数据库属主口令的人可以重新指定一名管理员，不用停服务。账号要已验证邮箱、没有停用，操作会留下记录：

```bash
docker compose run --rm \
  -e ADMIN_MEMBER_USER_ID=<账号的 UUID> \
  -e ADMIN_RELEASE_ID=<事由或工单号> \
  workbench-install reappoint-admin
```

平时加减管理员在后台的「成员」里做。

## 只核对，不改动

```bash
docker compose run --rm workbench-install verify
```

逐条列出权限、函数、触发器和公开目录的问题。公开目录和主干对不上时，重跑 `install` 会对齐。

## 清空（只限本地和测试环境）

```bash
docker compose stop workbench
docker compose run --rm -e ADMIN_TEAM_ID=<团队标识> workbench-install wipe
```

删掉协作数据和成员，已公开的模板和管理员保留。重建时 `ADMIN_TEAM_ID` 要换一个新的，浏览器里留下的旧副本才不会混进来。

## 本地开发

`pnpm nx dev aiao-media` 会自动完成上面的安装和初始化，并预置管理员、编辑者和审核者三个账号，账号和密码在开发导航上。主干保护还没改过时自动设为「需要审核」，之后在界面上改过的不会被改回去。

要在本机手工执行这些命令，先构建，再用本地库的属主连接：

```bash
pnpm nx run aiao-media-workbench:build
ADMIN_OWNER_DATABASE_URL='postgresql://supabase_admin:<本地数据库密码>@127.0.0.1:54322/postgres' \
  node apps/workbench/dist/workbench.mjs verify
```

口令和连接串也可以放进只有自己能读的文件，用 `ADMIN_OWNER_DATABASE_URL_FILE`、`ADMIN_DATABASE_URL_FILE`、`ADMIN_SERVICE_PASSWORD_FILE` 指过去。它们不能写在命令行参数里，参数在进程列表里谁都看得到。
