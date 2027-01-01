# 内容工作台：安装、升级与回退

提示词模板在后台的编辑、审核和发布由内容工作台负责；图片模型和音视频能力也可以改由它发布，[单独启用](#模型和音视频能力改由合并发布)。它有两部分：

- **数据库里的工作台**：成员、历史、合并请求和发布函数。由部署命令 `workbench` 安装，不在编号升级包里。
- **命令服务**：一个 Node 进程，执行推送、审核和合并。它只有公开 key 和受限角色 `admin_collaboration` 的连接串，没有签名密钥，也没有服务角色密钥。

用户端不依赖它：命令服务停了，已发布的模板、登录和云同步都照常，只是后台暂时改不了内容。

## 验证到哪一步

下面的步骤目前**只在一次性环境里走通过，还没有在正式服务器上执行过**：

| 内容                                                             | 在哪里验证                                                                                                                                                                                     |
| ---------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 安装、角色、发布、回退、清空、登记数据模式                       | `pnpm nx run aiao-media-workbench:stack-test`，一次性 Supabase，CI 里也跑                                                                                                                      |
| 模型和音视频能力的启用、密钥、发布、停用                         | 同一条命令的 `capabilities.test.mjs`，供应商是假的                                                                                                                                             |
| 自托管按本文的命令安装、启动、升级、启停能力发布、回退、重新启用 | `pnpm nx run aiao-media:self-hosted-install-test`，从空环境装整套部署，镜像与部署时相同，CI 里跑                                                                                               |
| Caddy 的转发范围、请求体上限、缓存和 404                         | `pnpm nx run aiao-media:self-hosted-caddy-test`，真的 Caddy 镜像加替身服务，CI 里跑                                                                                                            |
| 正式服务器上的安装、证书、浏览器登录和性能                       | 还没有                                                                                                                                                                                         |
| 联合部署（统一登录）                                             | `pnpm nx run aiao-media-workbench:stack-test` 的 `joint.test.mjs`，平台是替身。中央数据库上还没有装过，步骤见[同机交付手册](../self-sso-hosted/cohosted-release.md#7-内容工作台)，不要照本文做 |

## 第一次启用（自托管）

先备份数据库，并按[平台服务配置与运维](platform-services.md)升到 schema 41。以下命令都在部署目录（`tmp/self-hosted`）里执行。

1. **准备文件**。在仓库根重跑 `AIAO_DEPLOY_ORIGIN=https://<canonical-host> pnpm nx run aiao-media:prepare-self-hosted`，域名和首次安装时相同，别名不用再写，会沿用。它在 `.env` 里补上随机生成的 `MEDIA_WORKBENCH_DB_PASSWORD`，生成 `workbench/`（命令服务）和 `workbench-install/`（一次性安装包），其余的值不变。

   目录里已有的 `compose.yaml` 和 `Caddyfile` 与新版不同时不会被覆盖，新版写成旁边的 `compose.yaml.new` 和 `Caddyfile.new`，命令的输出里会说明。没有在服务器上改过这两个文件的，直接用 `.new` 换掉；换掉前先看镜像版本有没有变，变了按下面[升级](#升级)第 2 步的提醒先试一遍。改过的，把 `.new` 里的 `workbench`、`workbench-install` 两个服务、`workbench` 网络、Caddy 的 `MEDIA_WORKBENCH_ADDRESS`，以及 Caddyfile 里 `/admin/*` 和 `/collaboration-api/*` 两段合进去。合并完再往下走，下次准备文件时 `.new` 会更新或清掉。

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

命令服务装好之前会反复重启，日志里写着缺什么，这是正常的。`docker compose up -d` 不指定服务时也会拉起它。Caddy 用主机网络，经固定地址 `172.31.251.2` 找到命令服务；和主机已有的网段冲突时，在 `.env` 里一起改 `MEDIA_WORKBENCH_SUBNET` 和 `MEDIA_WORKBENCH_ADDRESS`。

入口允许 5 MiB 的请求体，命令服务自己的上限是 4 MiB，所以实际能推送的一次改动不超过 4 MiB。

## 模型和音视频能力改由合并发布

默认不启用：图片模型和音视频能力仍在旧的「媒体平台」页里改。启用以后在工作台里建供应商连接、模型和能力，合并后公开；地址和密钥单独在后台的「供应商密钥」页设置，不进修改记录，也不经过命令服务。提示词模板不受影响。

**先准备好内容再启用**，旧页面的配置不会自动导入，启用后线上显示的只有工作台里的：

1. 工作台要登记到数据模式 2，按下面[升级](#升级)的第 4 步执行 `register-schema`。新装的已经是 2。
2. 管理员或编辑者在后台建好连接、图片模型（含画幅组合）和音视频能力（含音色），设为公开并合并。在新连接里直接建模型或能力时，要先保存连接，再打开它们加画幅组合和音色。这时用户端看到的还是旧配置。
3. 管理员在「供应商密钥」页给每个连接填地址和密钥。地址要是 https 的公网域名，不能是 IP、内网名，也不能带端口。没有密钥的连接，它的条目不会出现，不影响其他的。
4. 演练，不改数据。它写明现在公开多少、启用后多少，逐条列出因为缺密钥不会出现的，以及发布不了的，包括地址不合格的连接：

   ```bash
   docker compose run --rm workbench-install enable-capabilities --dry-run
   ```

5. 备份数据库，再正式启用：

   ```bash
   docker compose run --rm workbench-install enable-capabilities
   docker compose run --rm workbench-install verify
   ```

启用和从主干发布在同一个事务里，用户端没有空档，命令服务和 API 都不用重启。工作台里一个能发布的都没有、线上却有时，命令会拒绝；确实要清空就加 `--allow-empty`。已经启用时再执行一次什么都不做。

启用以后：

- 旧的「媒体平台」页和旧函数改不了模型和能力，`service_role` 直接写表也会被数据库拒绝。
- 以前存下的供应商地址不合格、又有公开的模型或能力在用它时，合并会被拒，并写明是哪个连接。管理员在「供应商密钥」页换掉以后再合并。
- 换密钥、清密钥立刻生效，不用合并。换密钥以后，音视频能力的修订号会加一。
- 在工作台里删掉连接并合并，它的地址和密钥一起删掉，找不回来。要先把还在用它的公开模型和能力改走，否则合并会被拒绝。
- 公开的图片模型最多 20 个，音视频能力最多 200 个，没有密钥的也算。连接和图片模型的标识各自不能重复，内部的也算。超过或重复时合并被拒。

**备份**。启用前的整份配置存在 `media_private.platform_configuration_backup`，里面有旧的供应商密钥；`media_private.provider_credentials` 存着现在用的。两张表只有数据库属主读得到，数据库备份因此含有明文密钥，要按密钥保管。

**回去**：

```bash
docker compose run --rm workbench-install disable-capabilities
```

模型和能力恢复成启用前的配置，旧页面可以改了，模板照常合并发布。工作台里的记录和密钥都留着，再启用时接着用；停用期间在旧页面做的修改会成为新的备份。回退整个工作台（`rollback`）时也会先做这一步。

启用以后供应商轮换过密钥的，停用会带回旧密钥，要在旧页面重新填。备份里的供应商地址不合格时也照样恢复，但换掉之前用户端读不到任何模型和能力：命令会逐条列出来，马上在旧页面改掉。回退整个工作台时一样。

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

1. 备份数据库，[查一下工作台是用哪一版协作包装的](#先查是不是旧协作包装的)。第一次换到 0.1.0 的协作包，再看[那一节](#从-0033-的协作包升上来)。再[核对存着的供应商地址](platform-services.md#平台模型与任务配置)，三处都要查，不合格的先换掉。然后 `docker compose stop workbench`，执行这一版的编号升级包。
2. 在仓库根重跑 `AIAO_DEPLOY_ORIGIN=https://<canonical-host> pnpm nx run aiao-media:prepare-self-hosted`，换成新的安装包、命令服务和 API。出现 `compose.yaml.new` 或 `Caddyfile.new` 时，按第一次启用的第 1 步合并。

   `compose.yaml.new` 里的镜像版本和现在不同时，下一步会连数据库、登录、文件存储和实时服务一起换成新版，并在现有数据上执行它们自己的升级。CI 只测过全新安装，换之前先用这份备份在另一台机器上试一遍，能登录、能同步、能取回文件再动正式环境。

3. 重新安装。编号升级会重放平台 SQL，把工作台改过的授权换回默认，所以每次升级之后都要跑。核对列出供应商地址不合格的连接时，在「供应商密钥」页换掉，再执行一次。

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

### 先查是不是旧协作包装的

协作包从 `@rx-admin-template/collaboration` 换成 `@aiao/rx-collaboration` 时，27 份迁移的文件名没变，其中 13 份的内容变了。安装没有版本记录，每次都把全部迁移从头执行一遍，所以光看文件名分不出库是用哪一版装的。升级前用数据库所有者的连接查一次，只读，不改任何东西：

```sql
SELECT to_regnamespace('admin_private') IS NOT NULL AS installed,
  to_regprocedure('admin_private.installed_in_host_mode()') IS NOT NULL AS current_package;
```

| `installed` | `current_package` | 说明                                       |
| ----------- | ----------------- | ------------------------------------------ |
| `f`         | `f`               | 没装过工作台，照常安装                     |
| `t`         | `t`               | 用新包装过，照常升级                       |
| `t`         | `f`               | 用旧包装的。**先停下**，不要直接升级正式库 |

查到旧包装的库，先在备份恢复出来的副本里按上面的步骤升级一遍：`install` 的最后一行是「安装完成，核对全部通过」，成员、历史和公开的模板都还在，再升级正式库。

这个查法是对比新旧两个包的 SQL 得出的：旧包没有 `admin_private.installed_in_host_mode()`，新包一定会建。在内存数据库里试过，旧包装的库再装新包，核对通过，原有数据不变；**还没有在真实的库上查过，也没有在真实的库上升级过**。

### 从 0.0.33 的协作包升上来

工作台用 0.0.33 的 `@aiao/rx-collaboration` 装过的部署，换到 0.1.0 的协作包时看这一节。用更早版本装的没有试过，先在副本里走通。

和以前的升级有这几处不同：

- **先升数据库，再装工作台，反过来装不上。** 0.1.0 的协作包要求数据库至少在 schema 41。还没升到时，`install` 在改动数据库之前就停下，写着「产品的数据库还没升级到 schema 41，先执行编号迁移」。
- **不用给商城的应用目录。** 上游 0.1.0 的说明里有一步 `ADMIN_INSTALL_APPLICATION`，只用于装过示例商城的独占库。Media 的工作台和产品的表在同一个库里，从来没装过商城。
- **留着 `admin_private.catalog_item_ids`。** 旧包建的空表，新包不再用，核对也不看它，不要手工删。
- 日志里有 `deadlock with other sessions` 时不用管：和正在进行的同步撞上了，那个文件会自动重跑。

次序照[升级](#升级)的五步，联合部署照[同机交付手册 7.4](../self-sso-hosted/cohosted-release.md#74-以后每次发版)，要注意的是：

1. **升级之前**记下现在的情况，联合部署要在 `pnpm release` 之前做。查询用数据库所有者的连接，只读：

   ```sql
   SELECT obj_description('media_private'::regnamespace, 'pg_namespace') AS schema,
     (SELECT count(*) FROM rx_team.members) AS members,
     (SELECT count(*) FROM rx_team.commits) AS commits,
     (SELECT count(*) FROM rx_team.records) AS records,
     (SELECT count(*) FROM public.media_public_content) AS published;
   ```

2. **停写**。命令服务从编号升级之前停到 `install` 通过之后，这段时间后台保存不了内容，管理员以外的成员进不了后台。用户端不用停，但[编号升级](platform-services.md#平台同步-sql-010schema-41)执行期间，`public` 里的表读写都等着，登录和上传也可能等着。

   联合部署的编号升级包含在 `pnpm release` 里，所以先停命令服务再发布。照[手册第 2 节](../self-sso-hosted/cohosted-release.md#2-变量从哪里来)载入变量以后，在服务器上执行下面的命令；发布完照 7.3 做时，第 1 步已经做过。升级失败、数据库没变的，直接把它启动回来。

   ```bash
   cd "$MEDIA_RELEASE_DIR"
   docker compose -f compose.business.yaml --profile workbench stop workbench
   ```

   Cloudflare 上没有单独停命令服务的命令，请后台用户在这段时间不要保存内容。

3. **升级之后**再执行上面的查询：`schema` 是 `aiao-media schema 41`，其余四个数不变。再运行 `verify`，结果是「核对全部通过」。数据模式没有变化，`register-schema` 只回答「数据模式已经是 2」。

要回退时：

- **只退应用，数据库留在 41。** 新版的 `install` 在升过的库上通过以后，才能换回旧的程序，那时旧版的命令服务和页面照常工作。编号升级做了、`install` 还没通过的，旧版的命令服务也起不来，日志里是「数据库没有通过核对，命令服务不启动」，要[先补上新版的安装](#只退应用之前补上新版的安装)。以后再换回新版时，重跑新版的 `install`。
- **连数据库一起退回 40**，只在推送本身不对、还没有发布用 0.1.0 客户端的版本时才做，步骤见[退回 0.0.33 的平台 SQL](platform-services.md#退回-0033-的平台-sql)。最后一步是旧版的 `install`；新版的会停下。成员、历史和公开的模板都不变，以后能照常再升上来。

#### 只退应用之前补上新版的安装

编号升级把工作台用的授权函数换回了平台默认，要由新版的 `install` 换回来。新版的安装程序这样取：

- **自托管**：用新版的检出照[升级](#升级)的第 2 步准备文件，执行 `docker compose run --rm workbench-install install`。通过以后再用旧版的检出准备一次文件，启动命令服务和 API。
- **联合部署**：新版起不来、线上留在旧版时，`MEDIA_RELEASE_DIR` 指的是旧版，不能用它里面的。在新版的检出里执行 `pnpm nx run aiao-media:package-self-sso-hosted`，把 `tmp/media-self-sso-hosted/workbench-install/` 整个目录传到服务器上单独的位置，照[手册 7.3](../self-sso-hosted/cohosted-release.md#73-安装和启用) 设好数据库属主的连接文件，再执行 `node <那个目录>/workbench.mjs install`。通过以后照 7.3 第 7 步启动旧版的命令服务。新版已经换上、准备用 `pnpm release <环境> rollback` 退回的，退回之前就在 `MEDIA_RELEASE_DIR` 里执行。
- **Cloudflare**：用升级数据库时的那份发布包，同样设好连接文件，在里面执行 `node workbench-install/workbench.mjs install`，通过以后再回退 Worker。

**联合部署里不要用旧版的 `install` 代替**：它不认得 0.1.0 新加的平台函数，会报「数据库里已经有别的应用在用媒体的同步表或变更频道」，停在改动之前。新版的装不上时，命令服务先停着，用户端不受影响，按它列出的问题处理。独立部署不查这一项，新版的实在装不上时，可以执行旧版的 `install` 让旧版先用起来。

#### 这些步骤在哪里走过

都在内存数据库里走过，从用 0.0.33 的协作包装好、启用、合并过内容的 schema 40 的库开始，独立部署和联合部署各一遍：

- 升到 41、换新包，再按上面两种办法回退，核对都通过，成员、历史和公开的模板没有变。
- 升到 41、没有换新包时，旧版的命令服务起不来；执行新版的 `install` 以后起得来。

内存数据库只有一个连接，看不出停顿多久、会不会撞锁；**还没有在真实的 PostgreSQL 上走过**，动正式库之前先在恢复出来的副本里走一遍。

### 能怎样改实体

改实体时能新增实体、给已经登记的实体加**可以为空、不必填**的字段，或者收紧约束。打开过旧版的浏览器会自己补上新列，已有记录的新字段是空的。加的字段不能带默认值，以后也不能改成不可为空；要求必填时写 `required: true`，并保留 `nullable: true`。删字段和改取值类型都不支持。`scripts/schema-manifest.mjs` 会拒绝不支持的改法。

已有字段的约束不要放宽，例如给枚举加选项：打开过旧版的浏览器仍按原来的约束拒绝新值，要重新载入本机副本才恢复，生成清单时查不出来。第一次改实体之前，先请大家刷新或关掉升级到 `@aiao/*` 0.0.33 之前打开的后台页面。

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

模型和音视频能力改由合并发布过的，也恢复成启用前的配置。重新启用工作台以后它们仍是停用的，要再执行一次 `enable-capabilities`。

重新启用时再跑一次 `install` 和 `init`，`ADMIN_TEAM_ID` 和 `MEDIA_WORKBENCH_ENVIRONMENT` 用原来的，再启动命令服务。公开目录会回到工作台主干上的内容，回退期间在旧页面做的修改会被盖掉。回退期间升过级的，`init` 会一起登记新的数据模式，不用再执行 `register-schema`；它提示主干上有不满足的记录时，工作台已经启用，但新的后台暂时只能浏览，按提示处理后再登记。

`ADMIN_TEAM_ID` 填成别的，会另建一个空的工作台并启用，不会报错。发现填错了就再 `rollback`，用原来的标识重新 `install` 和 `init`，原来的内容、成员和供应商密钥都还在。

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

逐条列出权限、函数、触发器和公开目录的问题，以及供应商地址不合格的连接；模型和能力启用以后，还核对平台配置、密钥表的权限和备份。公开目录或平台配置和主干对不上时，重跑 `install` 会对齐。

## 清空（只限本地和测试环境）

```bash
docker compose stop workbench
docker compose run --rm -e ADMIN_TEAM_ID=<团队标识> workbench-install wipe
```

删掉协作数据、成员和供应商密钥，已公开的模板和管理员保留；模型和能力恢复成启用前的配置。重建时 `ADMIN_TEAM_ID` 要换一个新的，浏览器里留下的旧副本才不会混进来。

## 本地开发

`pnpm nx dev aiao-media` 会自动完成上面的安装和初始化，并预置管理员、编辑者和审核者三个账号，账号和密码在开发导航上。主干保护还没改过时自动设为「需要审核」，之后在界面上改过的不会被改回去。

新的本地库第一次启动时自动启用模型和音视频能力的合并发布。旧页面已经配过模型或能力的、以及后来停用过的不会动，启动时只写出要执行的命令：先在工作台里建好、设好密钥，再照下面的方法执行 `enable-capabilities --dry-run` 和 `enable-capabilities`。

要在本机手工执行这些命令，先构建，再用本地库的属主连接：

```bash
pnpm nx run aiao-media-workbench:build
ADMIN_OWNER_DATABASE_URL='postgresql://supabase_admin:<本地数据库密码>@127.0.0.1:54322/postgres' \
  node apps/workbench/dist/workbench.mjs verify
```

口令和连接串也可以放进只有自己能读的文件，用 `ADMIN_OWNER_DATABASE_URL_FILE`、`ADMIN_DATABASE_URL_FILE`、`ADMIN_SERVICE_PASSWORD_FILE` 指过去。它们不能写在命令行参数里，参数在进程列表里谁都看得到。
