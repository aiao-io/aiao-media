# 平台服务配置与运维

2026-11-13 起按 [D-19](../../requirements/decisions.md#d-19登录用户经平台积分生图移除用户自配供应商) 提供登录账号与积分生图。模型和上游凭据只由服务端托管，积分由后台发放；充值、退款与价格体系继续按 [D-17](../../requirements/decisions.md#d-17充值退款与价格体系暂缓平台生图已按-d-19-恢复为积分制) 暂缓。历史 `/api/platform/`、无状态 `/api/relay`、供应商配置与公开探针均不再作为当前入口。

当前生成由 `/api/relay/tasks/:id`、`RelayTask` 与 `RELAY_RESULTS` 执行。海外 Cloudflare 与国内 Node 使用同一平台模型和积分契约；本地通过的证据见[平台接线记录](../../requirements/plans/platform-relay-credits-20261113.md)，正式双部署尚待分别验收。

## 账号与账本配置

1. 独立空 Supabase 产品项目使用 `pnpm nx run aiao-media:production-bundle` 生成的 SQL 包，经审查后初始化；已有产品项目只执行审查过的前向升级，禁止重跑空库包。当前账本需要 `012-credits.sql` 与 `013-relay-credit-abandonment.sql`；`aiao-media:package-admin` 将两项生成在 `/admin/upgrade-credits.sql` 的一个事务中。先备份已有项目，并核对升级产物的源摘要。
2. Worker secrets 为 `MEDIA_SUPABASE_URL`、`MEDIA_SUPABASE_ANON_KEY`、`MEDIA_SUPABASE_SERVICE_ROLE_KEY`。国内 Node 在受保护环境文件中配置同名变量。公开构建的 `AIAO_SUPABASE_URL` 和 `AIAO_SUPABASE_ANON_KEY` 必须属于同一项目；浏览器不接收 service role 或模型凭据。
3. Supabase Auth 配置正式站点与精确返回地址、注册策略和邮件服务。用户只注册或登录平台账号；启用邮箱确认时，注册响应没有 session 就不能提前生成或同步。国内目前关闭公众注册，可信运维创建确认账号，不能沿用海外注册结论。
4. 由可信管理员授权入口建立产品管理员，再通过后台用户页调整积分并填写原因。余额、预占与不可变流水共用同一账本；生成先原子预占，本机校验结果并确认后只扣一次，拒绝、失败或待核对释放预占。

## 平台模型与任务配置

- 在 Admin「媒体平台」列表新增、编辑或删除一项 ASR、TTS、音乐或视频能力。编辑时只在更换供应商密钥时输入 Key。图片模型或整组能力可通过 JSON 导入，提交前核对预览的移除项。
- 既有 schema 28 使用安装页的 `upgrade-platform-capability.sql` 升到 29。新旧 Admin 都可使用 `media_admin_platform_configuration_self_write`，三参数版本通过 `p_change` 标识单条操作。数据库在同一把目录锁内比对修订、合并目标并写入审计。遇到版本冲突，重新读取后再修改。
- `media_platform_configuration` 仅授予服务端 `service_role` 读取权限；普通管理员只能通过受保护 RPC 保存配置并读取去除私密字段的摘要。API Key、供应商地址、上游型号和请求路径不会进入 AiaoRX 同步表、浏览器产物或公开 `/api/models`、`/api/media/capabilities` 响应。
- 供应商地址只收 https 的公网域名，用默认端口。带别的端口、IP、只有一段的主机名，以及 `localhost`、`local`、`internal` 结尾的域名，保存时拒绝，已经存着的读目录时也拒绝；有一条不合格，整份目录都读不出来。升级 API 之前用数据库属主列出存着的地址，不合格的先换掉：

  ```sql
  SELECT DISTINCT entry->>'baseUrl' AS base_url
  FROM public.media_platform_configuration, jsonb_array_elements(models || capabilities) AS entry;
  ```

  schema 37 起还有两处，都要查：工作台的供应商密钥，合并公开时会写进目录；启用能力发布之前的备份，停用或回退时会写回目录。没装过工作台的，两处都是空的。

  ```sql
  SELECT '供应商密钥' AS source, base_url FROM media_private.provider_credentials
  UNION
  SELECT '启用前的备份', entry->>'baseUrl'
  FROM media_private.platform_configuration_backup, jsonb_array_elements(models || capabilities) AS entry;
  ```

  正在公开的，没启用能力发布时在「媒体平台」页换，启用了在「供应商密钥」页换；供应商密钥里的都在「供应商密钥」页换。备份没有页面能改，记下来，停用或回退以后马上在「媒体平台」页换，命令也会写明是哪几条。

- 图片模型的 `sizes/aspectRatios/qualities/complexities/counts`、Gemini 的 `imageOptions/thinkingLevels`，以及 ASR、TTS、音乐、视频的输入输出限制都由后台目录声明。未配置或停用能力时，接口明确返回不可用。
- Cloudflare 配置 `RELAY_TASKS` Durable Object 与私有 `RELAY_RESULTS`、`MEDIA_INPUTS` 两个 R2 bucket。都不开公开访问，各配置 1 天生命周期规则；应用 24 小时清理前先确认账本终态，账本故障保留任务与密文并重试释放；上传后没有建任务的临时输入只靠生命周期规则回收。国内 Node 使用持久 SQLite 与加密文件目录，启动时恢复 alarm。
- 浏览器接单带平台会话、公开模型 ID、提示词、单张模型参数、可选的短暂参考图片和设备任务令牌；后续查询、结果、确认与删除只用设备令牌。数量拆成独立单图任务顺序接单和结算。结果以 AES-GCM 密文暂存，成功保存本机后删除；保存失败保留原结果供续接。正式部署步骤见 [Cloudflare 发布](../cloudflare/local-first-pages.md#正式发布)与[国内部署](../../requirements/plans/dual-region-deployment.md)。

## 平台对象改名（schema 30）

AiaoRX 0.0.30 把平台的日志表、同步函数、触发器、策略与 Realtime 频道从旧名 `rxdb_*` 改成了 `rx_*`，服务端不留旧名别名（总说明见 AiaoRX 文档的[落盘与跨进程标识符改名](https://rx.aiao.io/docs/migration/persisted-identifiers)）。新版 Web、桌面与 Admin 只认新名：连到还没改名的库时，同步在连接阶段就报「服务端仍是 0.0.29 或更早的参考 SQL」。所以**先升级数据库，再发布新版应用**。

1. 备份正式项目，在安装页核对当前数据库版本（`media_private` 的 schema 注释）。
2. 停在 schema 16 且仍是旧同步布局的库，先运行一次性脚本 [`upgrade-schema16-image-sync.sql`](upgrade-schema16-image-sync.sql)，再用 [`verify-schema16-image-sync.sql`](verify-schema16-image-sync.sql) 核对。这两份脚本作用于改名前的库，按旧名 `rxdb_*` 断言，刻意不改。
3. 按安装页的顺序逐个执行升级包，直到 schema 29。schema 30 之前的升级包都按旧名生成，对还没改名的库执行。
4. 执行安装页的 `upgrade-rx-rename.sql`（29 → 30）。它在一个事务里把旧名对象原地改名（保留数据、序列当前值、权限与 RLS），接着重放平台 SQL 与产品权限迁移 003，提交前核对整批完整；任何一步失败整批回滚，库停在 29。取不到日志表的锁会在 5 秒后放弃，稍后重试即可。输出里的警告 `rx: the change log written before this upgrade has not been rebuilt yet` 是正常的，重做在 40 → 41。已在 30 的库重复执行是空操作。
5. 接着按顺序升到 [41](#平台同步-sql-010schema-41)，再发布新版 Worker、Web、Admin 与桌面。从改名开始到 41 要连着做完再让用户进来：这一步换上的已经是最新的平台函数，旧日志却要到 41 才重做，中间重推的修改服务端认不出来，会盖掉后来的。旧版应用在改名之后无法同步，需要刷新或更新。

## 后台函数（schema 32）

后台的用户、积分、操作记录和账户信息由数据库函数 `media_console_*` 提供，浏览器带管理员自己的登录令牌直接调用，不再经过 Edge Function `admin-api`。所以**先升级数据库，再发布新版 Admin**；顺序反了，这几页以及模板和策略页的提交状态都会提示先升级数据库。

1. 备份正式项目，确认数据库在 schema 30。
2. 执行 `upgrade-change-owner-scope.sql`（30 → 31），再执行 `upgrade-console-functions.sql`（31 → 32）。两份文件随待发布的版本生成，在 `aiao-media:package-admin` 的产物 `apps/web/dist/browser/admin/` 里。它们只替换函数，不改表也不动数据，重复执行没有副作用；Web 和旧版 Admin 不受影响。
3. 发布新版 Admin。

封禁账号从此只停媒体访问，不再在账号服务里限制登录。以前由 `admin-api` 设过的登录限制仍然有效，用户列表的「登录限制」一列显示「限制登录中」，要在 Supabase 的账号管理里解除。

## 升级到管理端工作台这一版

这一版的管理端换成共享工作台，背景和各阶段见[实施计划](../../requirements/plans/admin-workbench-20261222.md)。三种部署都按这个顺序：

1. 核对供应商运行策略，见下一节。
2. 升级数据库：[33](#平台同步-sql-0031schema-33)，再 [34 到 37](#工作台基础运营页任务台账与供应商密钥schema-3437)，再 [38](#图片并发上限schema-38) 、[39](#平台同步-sql-0033schema-39) 和 [40](#普通用户schema-40)，最后 [41](#平台同步-sql-010schema-41)。版本守卫不允许跳过或调换。联合部署不逐份执行，用发布包里的 `database/upgrade.sql`，它从 schema 30 起一次升完，见[同机交付手册](../self-sso-hosted/cohosted-release.md#6-业务准备验收与切流)；已经在用的要先用 schema 40 的发布包升到 40、发布，再升到 41，见[联合部署的发布说明](../self-sso-hosted/README.md#发布)。
3. 写入模板。要启用工作台的部署由命令服务的初始化导入；没有工作台的部署执行[种子 SQL](#首批提示词模板)，包括 Cloudflare，以及先换用户端、以后再启用工作台的独立部署和联合部署。
4. [核对存着的供应商地址](#平台模型与任务配置)，再发布 API，核对 `/api/templates`。它现在读不到目录时回 503，不再回空列表：503 是数据库地址没配或读取失败，`{"templates":[]}` 才是一条都没有公开。
5. 发布 Web 和 Admin，最后发布桌面版。Cloudflare 发版时 `/admin/` 会换成一页说明，见 [Cloudflare 部署](../cloudflare/local-first-pages.md#管理端)。

以后给工作台加内容类型时注意：已经登记过的实体只能加可以为空、不必填的字段，其余要加的信息就新建实体，规则见[内容工作台](workbench.md)。`scripts/schema-manifest.mjs` 会拒绝不支持的改动。

### 供应商运行策略不再起作用

以前可以在后台发布一份供应商策略，停用某个图片供应商，或只放行部分图片模型和尺寸。新版 API 不再读它，**只靠策略停用的图片模型升级后会重新出现，并且可以生成和扣费**。ASR、TTS、音乐和视频一直不受它限制。升级前先查有没有这份策略：

```sql
SELECT payload FROM public.media_public_content WHERE kind = 'provider-policy' AND key = 'runtime';
```

没有结果就不用处理。有结果时，在「媒体平台」里删掉不该开放的模型，并去掉不该开放的尺寸，再发布新版 API。以下几种以前都不开放：

- 供应商不在策略里，或者 `enabled`、`proxy` 是 `false`；
- 模型不在这个供应商的 `models` 里；
- 尺寸不在这个供应商的 `sizes` 里。

原来的数据留在库里不动。旧版 Admin 的策略页还能打开，但保存和发布都没有效果；走旧接口的会收到 410 和说明。

## 平台同步 SQL 0.0.31（schema 33）

`@aiao/*` 升到 0.0.31，同步函数随之更新：待拉数把同一次事务里的多行变更算成一条，变更日志和通知带上事务编号。表结构不变，也不动已有数据。

1. 备份正式项目，确认数据库在 schema 32。
2. 执行 `upgrade-rx-record-count.sql`（32 → 33）。它给变更通知补上事务编号，重复执行没有副作用。平台自己的函数由 [40 → 41](#平台同步-sql-010schema-41) 一次换到最新，在那之前待拉数仍按行计，同步本身不受影响。
3. 接着往后升，到 41 再发布新版应用。

## 工作台基础、运营页、任务台账与供应商密钥（schema 34–37）

四份升级包都只加函数、表和可空的列，不改已有数据，旧版 API 与旧版 Admin 在新库上照常工作。反过来不行：新版 API 预占积分时要写任务类型和模型，新版 Admin 要用新的分页参数，所以**先升级数据库，再发布 API，最后发布 Admin**。

1. 备份正式项目，确认数据库在 schema 33。
2. 执行 `upgrade-workbench-foundation.sql`（33 → 34）：后台资格判断、命令服务用的身份函数、当前工作台与发布记录两张私有表。工作台本身由单独的安装命令负责，不在这份升级里，见[内容工作台](workbench.md)。已经装过工作台的库，每次执行完编号升级都要重跑它的安装。
3. 执行 `upgrade-console-operations.sql`（34 → 35）：用户、积分流水和操作记录的服务端分页、筛选与余额；停用账号要填原因，管理员账号不能停用。
4. 执行 `upgrade-task-ledger.sql`（35 → 36）：积分预占记下能力类型、模型和结束时间，后台的任务列表与用量从这里读。升级前的任务没有这些信息，页面显示「未记录」。
5. 执行 `upgrade-provider-credentials.sql`（36 → 37）：存供应商地址与密钥、启用能力发布时备份原配置的两张私有表。表是空的，在工作台里启用能力发布之前什么都不变，见[内容工作台](workbench.md)。
6. 依次发布 API 与 Admin。

联合部署不执行上面这几份，用发布包里的 `database/upgrade.sql`，它已经包含这些升级和 `media-sso.sql`。

## 图片并发上限（schema 38）

每个账号最多同时生成几张图片，默认 3，整个部署一个数，可以设成 1 到 10。生成好、还没取回的不算，配音、转写、音乐和视频不算。超过的在调用模型之前拒绝，不扣积分。背景见 [MEDIA-US-212](../../requirements/stories/account/MEDIA-US-212-image-concurrency-limit.md)。

升级包 `upgrade-generation-limit.sql`（37 → 38）加一张设置表、一个可空的列和几个函数，不改已有数据，重复执行不会改掉已经设过的上限。新版 API 预占积分时调用这里的函数，旧版 API 在新库上照常工作，只是不受限制。所以**先升级数据库，再发布 API，最后发布 Admin**。

1. 备份正式项目，确认数据库在 schema 37。
2. 执行 `upgrade-generation-limit.sql`。联合部署用发布包里的 `database/upgrade.sql`，它已经包含这份升级和 `media-sso.sql` 里新增的授权。
3. 发布 API，再发布 Admin。

管理员在后台的「运营 → 生成设置」里改，保存后下一次提交就按新值判断。没有管理端的部署，由数据库属主在 SQL 编辑器里执行：

```sql
SELECT media_private.set_image_limit(2);
-- 核对：操作者是全零标识，带改之前和改之后
SELECT created_at, actor_id, before_data, after_data
FROM public.media_admin_audit WHERE action = 'generation-settings' ORDER BY id DESC;
```

## 平台同步 SQL 0.0.33（schema 39）

`@aiao/*` 升到 0.0.33，数据库里的推送函数和读取权限随之更新：一次推送里先改名或删除、再用原来的名字新建时，不再整批报唯一冲突；变更日志和变更频道的读取权限每条语句只判断一次。表结构不变，也不动已有数据。

1. 备份正式项目，确认数据库在 schema 38。
2. 执行 `upgrade-rx-unique-handoff.sql`（38 → 39）。它只登记版本，函数和权限由 [40 → 41](#平台同步-sql-010schema-41) 一次换到最新：换函数和重做旧日志要在同一个事务里。
3. 接着升到 41。

## 普通用户（schema 40）

为联合部署接受普通用户做准备，背景见 [MEDIA-US-213](../../requirements/stories/account/MEDIA-US-213-public-users.md)。独立部署没有普通用户，升级以后网页、桌面版和后台照常使用。

升级包 `upgrade-public-users.sql`（39 → 40）做四件事，不动已有数据，重复执行没有副作用：

- 换掉两个触发器函数：配置提交的投影表以前把「不是 `authenticated` 或 `anon`」的数据库角色都当成服务端，现在只认 `postgres`、`supabase_admin` 和 `service_role`。
- 积分流水的账号和操作人、积分预占的账号允许为空：账号注销以后，账务记录去掉身份继续保留。
- 后台的用户列表函数多了账号种类，标明是员工还是普通用户。独立部署不分这两种，返回的内容不变。
- 变更日志 `rx_change` 加两个触发器，核对客户端推送的日志：只收主分支；实体要登记过，那一行要归推送的人。数据库属主和 `service_role` 不受限制。独立部署和员工也受约束，客户端本来就只推主分支，不用改。自己写程序往别的分支推送的，升级后会收到 `42501`。

以后加同步实体时，实体的表要同时写进 `media_private.guard_change_entity` 和 `rx_caller_can_edit`，漏写的实体推不上来。

1. 备份正式项目，确认数据库在 schema 39。
2. 执行 `upgrade-public-users.sql`。联合部署用发布包里的 `database/upgrade.sql`，它已经包含这份升级和 `media-sso.sql`。
3. 接着升到 41。已经在用的联合部署要先把这一版发布到线上，见[联合部署的发布说明](../self-sso-hosted/README.md#发布)。

## 平台同步 SQL 0.1.0（schema 41）

`@aiao/*` 升到 0.1.0，变更日志改由服务端照真正落库的行写，别的设备拉到什么，库里就是什么。已经在用的库要照业务表把旧日志重做一次，和换函数在同一个事务里做完，失败就整个退回。业务数据、变更历史和远端身份都不变。背景和全部细节见 AiaoRX 文档的[升级 Supabase 服务端到 0.1.0](https://rx.aiao.io/docs/migration/supabase-server-change-log)。

**先升级数据库，再发布新版应用。** 0.0.31 到 0.0.33 的客户端在新库上照常推送和拉取，离线时没推的修改升级之后照样收；升级前推过、没等到答复的，再推一次也认得出来，不会盖掉别人后来的修改。

1. 备份正式项目，恢复一份副本，在副本上先跑一遍，记下用了多久。确认数据库在 schema 40。

   已经在用的联合部署，不管装没装工作台，还要确认**线上正在用的就是 schema 40 的最后一版**：它认得退回时留下的策略。数据库不是 40，或者第二条输出 0，就先照[联合部署的发布说明](../self-sso-hosted/README.md#发布)发布那一版，再回到这里；跳过去也升得上来，但数据库[退不回去](#退回-0033-的平台-sql)。

   ```bash
   psql "$DATABASE_URL" -X -At -c "SELECT obj_description('media_private'::regnamespace, 'pg_namespace')"
   grep -c rx_change_read_own_void "$MEDIA_RELEASE_DIR/workbench-install/sql/workbench/name-guard.sql"
   ```

2. 挑人少的时候，先停掉后台任务。从执行到提交，`public` 里的表读写都等着，登录和上传也可能等着：一万条旧日志在本机的容器里 5 到 9 秒，以副本上量到的为准。留出和变更日志一样大的空间。
3. 用建表的账号（托管项目是 `postgres`）和直连或会话模式的连接串执行，不要用事务模式的连接池（6543 端口）。文件有四百多 KB，用 `psql`，不要贴进 SQL 编辑器：

   ```bash
   psql "$DATABASE_URL" -X -v ON_ERROR_STOP=1 -f upgrade-rx-change-log.sql
   ```

   联合部署用发布包里的 `database/upgrade.sql`，它已经包含这份升级和 `media-sso.sql`。

4. 看输出。`rx: confirmed before the change log is rebuilt` 下面应当正好四行：`media_platform_models`、`media_prompt_templates`、`media_provider_policies`、`media_sync_records`，每行都写着 `its read policies do not open every row to every signed-in user`。这几张表只有所有者读得到，变更日志上有同样的限制，升级只替你确认这四行，多一行别的都会停下来。另有一行 `this command had no script of entityTablesSql()`，也是正常的：同步的几张表不缺列，用不上那份脚本。
5. 核对：

   ```sql
   -- changeWriter 与 pushLog 都是 1
   SELECT public.rx_server_protocol();
   -- 换下来的旧日志。不要删：以后再跑升级、退回旧版都要用它
   SELECT count(*) FROM public.rx_change_before_rebuild;
   ```

6. 装过工作台的库重跑它的安装：04 会把工作台用的授权函数换回平台默认。工作台要用这一版的安装包，它要求数据库至少在 schema 41，次序见[从 0.0.33 的协作包升上来](workbench.md#从-0033-的协作包升上来)。
7. 发布新版 API、Web、Admin 与桌面。

联合部署接受普通用户的，升级以后普通用户的授权和 schema 41 的清单一样，退回 40 又是另外一份。登录平台要先登记好这两份再升级，见[普通用户](../self-sso-hosted/README.md#普通用户)。

重复执行没有副作用：它会把日志和业务表从头核对一遍，对得上就什么都不改。升级之后停着触发器改过数据的，再跑一遍就补上。

升级之后每台设备第一次同步会把云端的记录整份重新下载一次，不用重新登录，也不用清空本机数据。旧日志里有读不出引用了哪张图的历史时，那件作品的图片以前不能从云端删，升级之后仍然不能，删除前的核对里从「未知历史」改列在旧版本引用里。

停下来的几种情况，这时库里什么都没改：

| 报错                                                          | 原因和做法                                                                                                                           |
| ------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| `rx: check these before the change log is rebuilt`            | 要人先看过的都列在下面，上面说的四行不用管，看多出来的，做法见表后                                                                   |
| `变更日志上缺少限制读取范围的策略`                            | `rx_change` 上媒体的策略被删了，或者不再是只限读取的 `AS RESTRICTIVE`。照迁移 023 里的写法只把这条策略补回来再升级，不要重放整份 023 |
| `rx: other sessions kept using the tables for a whole minute` | 一直有人占着表：没结束的事务、长查询、正在备份。结束那个会话再执行同一份                                                             |

`rx: check these before the change log is rebuilt` 下面多出来的行，常见的有三种，别的见 AiaoRX 文档同名一节：

- `the table is empty or at the default in … rows where devices last wrote something else`：这一列是后来才加的，设备写过的值只留在日志里，表里是空的。照现在的表重做，这个值就从所有设备上消失，只剩 `rx_change_before_rebuild` 里那一份。要留设备写的，照提示里的 `SET rx.change_log_fill = '…'` 原样抄。
- `the change log has values for it, the table has no such column`、`no table is registered for it`：日志里有，表里没有这一列，或者没有登记这个实体。先弄清是不是少跑了哪份迁移。
- 不是媒体的表，写着 `its read policies do not open every row`：有人给别的表登记了同步。重做会把它的每一行写进登录用户读得到的日志，先在 `rx_change` 上给它加同样的 `AS RESTRICTIVE` 策略。

逐行看过、确定照数据库现在的样子就行的，再确认：`SET rx.change_log_confirmed = 'on'`。**这一句会放行列出来的每一行**，值只留在日志里的也算。两句 `SET` 都写在 `-f` 前面，和升级在同一个会话里：

```bash
psql "$DATABASE_URL" -X -v ON_ERROR_STOP=1 -c "SET rx.change_log_fill = '…'" -f upgrade-rx-change-log.sql
```

联合部署的自动发布停在这里时，线上还是原来的版本。用同一份发布包手动执行一次 `database/upgrade.sql`，`SET` 同样写在前面，再重新发布。

### 退回 0.0.33 的平台 SQL

应用出了问题只退应用，数据库留在 41：旧版应用在新库上照常工作。装过工作台的，要等新版的安装（上面第 6 步）通过，旧版的命令服务才起得来，见[只退应用之前补上新版的安装](workbench.md#只退应用之前补上新版的安装)；不用重跑旧版的安装。只有推送本身不对，而且还没有发布用 0.1.0 客户端的版本，才退数据库。先备份，再用升级之前那个版本的仓库检出（`OLD`）和现在的检出（`NEW`）拼出一份脚本，用建表的账号执行：

```bash
{
  echo 'BEGIN; SET LOCAL statement_timeout = 0;'
  sed -E '/^[[:space:]]*(BEGIN|COMMIT);[[:space:]]*$/d' \
    "$OLD/docker/sql/02-rx-sync-functions.sql" \
    "$OLD/docker/sql/04-rx-utils-functions.sql" \
    "$OLD/infra/supabase/migrations/003-rx-product-permissions.sql" \
    "$OLD/infra/supabase/migrations/031-change-owner-scope.sql" \
    "$OLD/infra/supabase/migrations/033-rx-record-count.sql" \
    "$NEW/docker/sql/production/rx-change-log-downgrade.sql" \
    "$OLD/docker/sql/production/rx-change-grants.sql" \
    "$OLD/infra/supabase/migrations/003-rx-product-permissions.sql"
  echo "COMMENT ON SCHEMA media_private IS 'aiao-media schema 40'; COMMIT;"
} > rollback-rx-change-log.sql
```

日志一条不删，设备接着原来的进度拉。装过工作台的库重跑旧版的安装。以后照常再执行一次升级，日志会重新做一遍。

联合部署先执行旧版的 `media-sso.sql`，再用数据库属主执行下面这一份：

```bash
{
  echo 'BEGIN;'
  echo 'ALTER POLICY rx_change_read_own_void ON public.rx_change TO authenticated, platform_customer;'
  sed -n '/^CREATE OR REPLACE FUNCTION media_private.erase_account(/,/^\$\$;$/p' "$NEW/deploy/self-sso-hosted/media-sso.sql"
  echo 'COMMIT;'
} > rollback-public-users.sql
```

- 第一句让普通用户也读得到自己那份退回记号：设备没等到答复的推送再推一次，旧版才认得出来。少了它，那台设备会一直报修订冲突，推不上去。
- 第二段把注销清理换成新版的：换下来的旧日志、推送回执和设备编号里也有这个人的内容，旧版不认识。旧版的 `media-sso.sql` 和 `database/upgrade.sql` 都会把它换回去，退回期间每次重跑以后都要再执行这一份。

这时普通用户的授权和升级之前也不完全一样，多了第一句放行的规则。登录平台按单独的退回清单核对，不是 schema 40 那份；退回之前先确认它已经登记，见[普通用户](../self-sso-hosted/README.md#普通用户)。

数据库是手工退回的，自动发布的部署程序不知道：再发布数据库脚本没有变的 schema 41 时，它会当成已经升过而跳过，数据库停在 40。退回以后马上照平台侧的部署说明改掉服务器上的升级记录，下次发布才会再升级。

退回会在 `rx_change` 上留一条策略 `rx_change_read_own_void`，旧版靠它认出重复的推送，不要删。

联合部署的 `OLD` 只能是升级之前在线上、第 1 步确认过的那一版，装没装工作台都一样。退回以后数据库是 schema 40，再早的版本接不上：

- 不是 schema 40 的版本，`media-sso.sql` 报 `Media SSO requires schema …`，`database/upgrade.sql` 报 `schema version does not match`。
- 不认得这条策略的版本，`database/upgrade.sql` 和工作台的安装都报「数据库里已经有别的应用在用媒体的同步表或变更频道」。

没有先发布过那一版就升到 41 的，数据库留在 41，只退应用。

## 首批提示词模板

用户端不再内置模板，灵感页只显示 `/api/templates` 返回的内容。以前打包在产物里的 11 个模板改由种子 SQL 写进数据库；带参数的咖啡海报不在其中，旧草稿仍能打开和生成。**先写入模板，再发布新版 Web 与桌面**，顺序反了灵感页会是空的。

种子 SQL 从 `packages/api-contracts/src/starter-templates.ts` 生成，三个地方拿到的内容相同：

- `apps/web/dist/browser/admin/seed-templates.sql`：随 `aiao-media:package-admin` 生成，发布检查要求它存在；
- `tmp/media-self-sso-hosted/database/seed-templates.sql`：随 `aiao-media:package-self-sso-hosted` 生成；
- `tmp/template-seed.sql`：单独执行 `pnpm nx run aiao-media:template-seed`。

步骤：

1. 备份正式项目，确认数据库在 schema 34 或更高。
2. 用能写 `media_private` 的数据库管理连接执行 `seed-templates.sql`（`psql -X -v ON_ERROR_STOP=1 -f seed-templates.sql`，或粘贴到 SQL 编辑器）。最后一条查询列出现在公开的模板。
3. 打开 `https://<站点>/api/templates`，核对 11 个标识都在。
4. 发布新版 Web，再发布桌面版。

执行时的规则：

- 只写入库里没有的标识，并且只公开这一次写入的那些。后台已经有的草稿、改过的内容、撤下的模板都不动，重复执行没有副作用。
- 公开模板最多 200 个，超过就整批放弃。
- 工作台启用后拒绝执行：那时模板以工作台为准。
- **启用工作台之后又回退的，不要再执行。** 回退后种子不再拒绝，会把在工作台里撤下的首批模板重新公开。直接沿用库里已有的公开模板。
- 旧版 Admin 的「模板」页会多出这 11 个草稿，可以照常编辑和撤下。

## 账号与跨设备同步

首次启用同步仍需确认本机数据范围，原图上传另行确认。草稿、作品信息与旧版公开配置继续兼容；账号会话、设备任务令牌、本机路径和文件句柄不进入同步或备份。

结构化数据继续使用 `rx-adapter-supabase`、history 与 sync 插件；原图通过统一平台项目的私有 `aiao-media-images` Storage 上传、下载并校验 SHA-256。每个账号的工作区由 `media_ensure_workspace` 建立，表与私有 Storage 的 RLS 使用 `auth.uid()` 和工作区归属隔离用户。上线前验证两个普通账号之间无法读取、修改或下载对方数据；管理员权限不替代用户数据授权。

正式验收分别记录迁移、公开配置、模型目录、后台发放、真实账号三画幅、积分流水、刷新续接与精确下载，再验证公众邮件和 Web/Tauri 跨设备原图。本地 fixture、dry-run 和账号字段齐全不替代正式证据。
