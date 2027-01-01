# 发布门禁与回滚

换版本和退回版本是 `pnpm release` 的事，见[说明](README.md#发布)：每次升级数据库之前自动备份，新版本起不来就留在原来的版本。这里讲的是带数据的切换，和它管不到的回退。

## 放行前

- 由发布环境确定唯一的账号主档、业务数据库和租户。默认不合并两个项目的邮箱，不自动提升旧管理员，不拷贝旧刷新令牌。
- 在待切换数据库之外恢复一份同版本 PostgreSQL、私有原图目录和持久任务目录。比较 schema marker、用户与工作区 UUID、积分总额及账本、原图数量和抽样字节、待处理任务/保留余额。备份任务目录前先停止消费者；恢复后的运行实例使用独立可写目录。再验证新会话和原设备令牌同时存在时能领取原任务，只有任一凭据或非所有者都不能领取。
- 已有 Media 数据的，先升到 Media schema 30 或更高，再应用平台迁移，然后执行 `database/upgrade.sql`。以后每次升级数据库也只执行这一份：它把剩下的版本和 `media-sso.sql` 放在同一个事务里，`media-sso.sql` 在最后。次序是登录平台、数据库、API、Admin：登录平台要先有[普通用户](README.md#普通用户)，数据库才升得上去；旧版 API 与旧版 Admin 在新库上照常工作；新版 API 启动时查记账函数的授权，库在 schema 38 之前就不启动，并说明要先升级数据库；库停在 38 到 40 它查不出来，照常启动，`/api/health` 也正常，所以升到 41 之后要[自己核对](../supabase/platform-services.md#平台同步-sql-010schema-41)。启用了内容工作台的，升级之后还要执行它的 `install`，见[同机交付手册](cohosted-release.md#74-以后每次发版)。新项目安装包不能用于非空库。增量脚本必须使用非交互 `psql -X -v ON_ERROR_STOP=1`、专用迁移连接及审核过的 `app_id`/`tenant_id` 参数。
- `media_sso_runtime` 是 NOLOGIN 权限组。创建独立 `LOGIN INHERIT NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION` 后台账号，只授予 `media_sso_runtime`。密码从运维秘密文件输入，不传命令行或发布产物。数据库端口不得对外公开。
- 测试真实前置网关的 CORS、存储 TUS、WebSocket、浏览器表单来源与转发头。验证平台账号撤权不会继续读写真数据。验证旧 JWT 不能继续读 Media，且 Media 管理操作不修改中央 Auth。

## 切流

1. 停两侧生产写入与后台任务消费者，核对在途任务和积分预占；不要把同一个任务目录挂给两个运行实例。
2. 保存最后一致性快照。浏览器错误或身份来源变更时不要清理 IndexedDB、OPFS 或旧浏览器配置。先用测试账号验收、对账，再开放写入。
3. 发布记录保存 Git 版本、产物摘要、目标配置版本、迁移结果和恢复点，不保存密码、令牌或邮件内容。

## 回滚

| 状态                                         | 动作                                                                                                                                                                                          |
| -------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 新库尚无业务写入                             | 冻结新消费者，切回旧入口、原运行环境和原有数据库；验证旧入口再恢复写入。                                                                                                                      |
| 新库已经写入                                 | 禁止直接切回旧数据。先停写、保存新库和原图、盘点已结算及未完成任务。只有已演练的新库兼容回退，或按 UUID/幂等键对账通过的差量回迁，才能恢复写入。否则保持维护并在新库上向前修复。              |
| `database/upgrade.sql` 执行失败              | 事务已经退回，数据和版本标记都没变。按[报错说明](cohosted-release.md#76-升级和安装时的报错)处理，再执行同一份。                                                                               |
| 启用了内容工作台，只退应用的版本             | 数据库和工作台都不动。数据库升级过、新版的 `install` 还没通过的，旧版的命令服务起不来，先[补上新版的安装](../supabase/workbench.md#只退应用之前补上新版的安装)，不要用旧版的 `install` 代替。 |
| 内容工作台启用以后，要退回旧后台             | 按下一节做。                                                                                                                                                                                  |
| 最后一名管理员在平台上失去 `workspace:admin` | 平台恢复他的权限就行。恢复不了的，按[下面的命令](#重新指定管理员)另外指定一名。                                                                                                               |

**没有生产规模的恢复和写后回滚演练证据，不批准切流。** 自动化测试使用一次性测试数据，不作为真实备份或切流回执。

### 停用内容工作台

回退以后，平台上有 `workspace:admin` 的人又都是媒体的完整管理员，**所以先收权限，再回退**：

1. 用数据库属主的连接查出回退以后会变成管理员的人，由平台收回他们的 `workspace:admin`，再查一遍，直到一行都没有。收不回来就先不回退。

   ```sql
   SELECT u.id, u.email
   FROM media_private.console_accounts() AS c(id) JOIN auth.users u ON u.id = c.id
   WHERE media_private.console_admits(u.id)
     AND NOT EXISTS (SELECT 1 FROM public.media_admin_memberships m WHERE m.user_id = u.id AND m.enabled);
   ```

   不要照「成员与权限」页面列：已经移出的和从来没有加进来的人不在那里，平台权限却还在。

2. 请所有人退出后台。旧后台不认识新后台保存的登录状态，留着的不会自己清掉；没有退出的，由平台结束他们的会话。
3. 在正在用的版本目录里停命令服务，再停用工作台。先照[手册第 2 节](cohosted-release.md#2-变量从哪里来)载入变量。

   ```bash
   cd "$MEDIA_RELEASE_DIR"
   export ADMIN_OWNER_DATABASE_URL_FILE="$MEDIA_SSO_ADMIN_DATABASE_FILE"
   docker compose -f compose.business.yaml --profile workbench stop workbench
   node workbench-install/workbench.mjs rollback
   ```

4. 页面换回启用工作台之前的那一版：`pnpm release <环境> rollback` 每次退回上一个启用过的版本，重复执行到那一版为止。服务器只保留最近 5 个版本，启用工作台以后要先确认那一版还在。

命令服务保持停止：停用以后它通不过启动核对，拉起来也只会反复重启。

不用重新执行 `media-sso.sql`。已公开的模板、协作数据和成员都留着；图片模型和音视频能力恢复成改由工作台发布之前的配置，**连同当时的供应商密钥**：之后换过的密钥要在旧页面重新填。回退以后不要执行 `database/seed-templates.sql`，它会把撤下的模板重新公开。

重新启用时，再做一遍[安装和启用](cohosted-release.md#73-安装和启用)的第 4、6、7 步，`ADMIN_TEAM_ID` 和 `MEDIA_WORKBENCH_ENVIRONMENT` 用原来的，然后才把 `workspace:admin` 还给他们。图片模型和音视频能力不会跟着恢复，要[再启用一次](../supabase/workbench.md#模型和音视频能力改由合并发布)：先 `enable-capabilities --dry-run`，再 `enable-capabilities`。回退期间在旧后台做的修改会被工作台里的内容盖掉。

### 重新指定管理员

用数据库属主的连接执行，不用停服务。新的管理员要先在平台上有 `workspace:admin`，邮箱已验证，没有停用；操作会留下记录。

```bash
cd "$MEDIA_RELEASE_DIR"
export ADMIN_OWNER_DATABASE_URL_FILE="$MEDIA_SSO_ADMIN_DATABASE_FILE"
ADMIN_MEMBER_USER_ID=<账号的 UUID> ADMIN_RELEASE_ID=<事由或工单号> node workbench-install/workbench.mjs reappoint-admin
```
