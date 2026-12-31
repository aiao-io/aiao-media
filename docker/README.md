# docker/sql

AiaoRx 同步协议的服务端 SQL，从 [aiao-io/aiao v0.1.0-unreleased](https://github.com/aiao-io/aiao/tree/d65abe0d73bf850ac4d71de7af8ebb4a226d6e49/docker/sql)（提交 `d65abe0d73bf850ac4d71de7af8ebb4a226d6e49`）原样复制。`@aiao/rx-adapter-supabase` 的 npm 包不带这些文件，所以放进本仓库。

**0.1.0 还没有发布，`@aiao/*` 仍是 0.0.33，`scripts/ci/rx-version.mjs` 因此报两边不一致，这份 SQL 不能单独合并。** 候选版发布后，在同一个分支上把 `@aiao/*`、协作包、Cargo 标签和故事镜像一起升到候选版，用候选标签的文件重新覆盖 `docker/sql`，再把上面的版本和提交换成候选标签的。

| 文件                                         | 用途                                                             |
| -------------------------------------------- | ---------------------------------------------------------------- |
| `sql/01-rx-system-tables.sql`                | 变更日志、分支、远端身份等系统表                                 |
| `sql/02-rx-sync-functions.sql`               | 拉取、推送、分支登记等同步函数                                   |
| `sql/04-rx-utils-functions.sql`              | 工具函数与协议探测 `rx_server_protocol()`                        |
| `sql/production/rx-change-grants.sql`        | 生产权限：撤销客户端直写，只开放受控入口                         |
| `sql/production/rx-rename-upgrade.sql`       | 0.0.30 改名：把已部署库的 `rxdb_*` 平台对象原地改成 `rx_*`       |
| `sql/production/rx-sync-access-upgrade.sql`  | 给旧库补齐系统表和列，排在 02、04 之前；已经齐的库上它什么都不做 |
| `sql/production/rx-change-log-rebuild.sql`   | 0.1.0：照业务表把旧日志重做一次；做过的库上只核对                |
| `sql/production/rx-change-log-downgrade.sql` | 从 0.1.0 退回旧版平台 SQL 时用，不进升级包，步骤见部署文档       |

读取方：

- `scripts/supabase/supabase-local.mjs migrate`：本地 Supabase 栈在一个事务里先执行 `rx-rename-upgrade.sql`（改名前建的本地库原地改名，新库上是空操作），再执行 01、`rx-sync-access-upgrade.sql`、02、04 和 `infra/supabase/migrations/`，最后重做日志、执行生产权限脚本，并再放一遍 003。
- `scripts/supabase/build-production-supabase-bundle.mjs`：生产初始化包与升级包的来源清单。schema 30 之前的升级包由 `scripts/supabase/legacy-system-names.mjs` 换回旧名生成；`upgrade-rx-rename.sql`（29 → 30）由 `infra/supabase/migrations/030-rx-rename-upgrade.sql`、`rx-sync-access-upgrade.sql`、02、04、生产权限脚本与 003 组成；`upgrade-rx-change-log.sql`（39 → 40）把旧库换到现在这一版并重做日志，见 [deploy/supabase/platform-services.md](../deploy/supabase/platform-services.md#平台同步-sql-010schema-40)。

`infra/supabase/migrations/030-rx-rename-upgrade.sql` 内含 `rx-rename-upgrade.sql` 里 `>>>` 与 `<<<` 之间的整段，两处必须逐字节相同（`build-production-supabase-bundle.test.mjs` 断言）。

02、04 和生产权限脚本里有几个函数和权限由产品迁移覆盖：003 收紧变更日志的授权和分支登记，031 按工作区所有者开放变更历史和变更通知，033 给变更通知补上事务编号。重放 02 或 04 会恢复平台默认，所以重放时按下面的次序，全部放在一个事务里：

1. `rx-sync-access-upgrade.sql`、02、04；
2. 003、031、033，再是核对用的 040；
3. `rx-change-log-rebuild.sql`，由 `scripts/supabase/change-log-rebuild.mjs` 包着执行：它停下来时列的只有媒体那四张表限制了谁能读，才替人确认了再做；多出别的就报错，整个退回；
4. 生产权限脚本，再放一遍 003：权限脚本会把日志表重新开放给登录用户。

联合部署还要再执行 `deploy/self-sso-hosted/media-sso.sql`，装过工作台的库要重跑它的安装。以后的平台版本再改 02、04，新的升级包照同样的次序组成，并把以前那几份里重放平台 SQL 的部分去掉：换函数和重做日志不能分在两个事务里。

升级 `@aiao/rx-*` 时，用对应 tag 的同名文件整份替换，不要手改；`rx-rename-upgrade.sql` 变了就把它的改名段整段抄进 030；加了表或函数，`infra/supabase/workbench/name-guard.sql` 的名单和 `media-sso.sql` 的表名单要跟着加，测试会报出缺哪个：

```bash
for f in 01-rx-system-tables.sql 02-rx-sync-functions.sql 04-rx-utils-functions.sql production/rx-change-grants.sql production/rx-rename-upgrade.sql production/rx-sync-access-upgrade.sql production/rx-change-log-rebuild.sql production/rx-change-log-downgrade.sql; do
  curl -fsSL "https://raw.githubusercontent.com/aiao-io/aiao/v<版本>/docker/sql/${f}" -o "docker/sql/${f}"
done
```

`scripts/supabase/fixtures/platform-0.0.33/` 是 0.0.33 那一版的 01、02、04 与生产权限脚本，测试用它搭出已经部署的旧库（schema 39 及更早；更早的平台 SQL 没有另存，也用这一份）；`fixtures/name-guard-schema-39.sql` 和 `fixtures/media-sso-schema-39.sql` 是升级之前最后一版的名字检查和联合部署授权，用来搭联合部署的旧库、验证退得回去，`fixtures/media-sso-schema-37.sql` 是 v0.0.2 发布的那一版授权。都不进任何升级包，升级 `@aiao/rx-*` 时不要跟着换。

本地迁移停在 `rx: check these before the change log is rebuilt` 时，看过没问题，以 `supabase_admin` 执行 `ALTER DATABASE postgres SET rx.change_log_confirmed = 'on'` 再迁移，迁移完用 `ALTER DATABASE postgres RESET rx.change_log_confirmed` 收回。

0.0.29 及更早的文件名是 `01-rxdb-system-tables.sql`、`production/rxdb-change-grants.sql` 等，取自 aiao-io/rxdb；新旧文件名对照见上游 aiao-io/aiao 的 `docker/README.md`。
