# docker/sql

AiaoRx 同步协议的服务端 SQL，从 [aiao-io/aiao v0.0.33](https://github.com/aiao-io/aiao/tree/v0.0.33/docker/sql)（提交 `fcdf6ee033cdcac0062c91829dc30669dbb0e14c`）原样复制，与依赖里的 `@aiao/rx-*@0.0.33` 同一版本。`@aiao/rx-adapter-supabase` 的 npm 包不带这些文件，所以放进本仓库。

| 文件                                        | 用途                                                                           |
| ------------------------------------------- | ------------------------------------------------------------------------------ |
| `sql/01-rx-system-tables.sql`               | 变更日志、分支、远端身份等系统表                                               |
| `sql/02-rx-sync-functions.sql`              | 拉取、推送、分支登记等同步函数                                                 |
| `sql/04-rx-utils-functions.sql`             | 工具函数与协议探测 `rx_server_protocol()`                                      |
| `sql/production/rx-change-grants.sql`       | 生产权限：撤销客户端直写，只开放受控入口                                       |
| `sql/production/rx-rename-upgrade.sql`      | 0.0.30 改名：把已部署库的 `rxdb_*` 平台对象原地改成 `rx_*`                     |
| `sql/production/rx-sync-access-upgrade.sql` | 给从 0.0.28 升上来的库补齐系统对象；与改名脚本同批执行，更新的库上它什么都不做 |

读取方：

- `scripts/supabase/supabase-local.mjs migrate`：本地 Supabase 栈在一个事务里先执行 `rx-rename-upgrade.sql`（改名前建的本地库原地改名，新库上是空操作），再执行 01、02、04 与生产权限脚本，最后执行 `infra/supabase/migrations/`。
- `scripts/supabase/build-production-supabase-bundle.mjs`：生产初始化包与升级包的来源清单。schema 30 之前的升级包由 `scripts/supabase/legacy-system-names.mjs` 换回旧名生成；`upgrade-rx-rename.sql`（29 → 30）由 `infra/supabase/migrations/030-rx-rename-upgrade.sql`、两份升级脚本、02、04、生产权限脚本与 003 组成，见 [deploy/supabase/platform-services.md](../deploy/supabase/platform-services.md)。

`infra/supabase/migrations/030-rx-rename-upgrade.sql` 内含 `rx-rename-upgrade.sql` 里 `>>>` 与 `<<<` 之间的整段，两处必须逐字节相同（`build-production-supabase-bundle.test.mjs` 断言）。

02、04 和生产权限脚本里有几个函数和权限由产品迁移覆盖：003 收紧变更日志的授权和分支登记，031 按工作区所有者开放变更历史和变更通知，033 给变更通知补上事务编号。重放 02 或 04 会恢复平台默认，所以升级包里排在它们后面的必须依次有 003、031 和 033（`upgrade-rx-record-count.sql` 和 `upgrade-rx-unique-handoff.sql` 就是这样组成的）；联合部署还要再执行 `deploy/self-sso-hosted/media-sso.sql`。

升级 `@aiao/rx-*` 时，用对应 tag 的同名文件整份替换，不要手改；`rx-rename-upgrade.sql` 变了就把它的改名段整段抄进 030：

```bash
for f in 01-rx-system-tables.sql 02-rx-sync-functions.sql 04-rx-utils-functions.sql production/rx-change-grants.sql production/rx-rename-upgrade.sql production/rx-sync-access-upgrade.sql; do
  curl -fsSL "https://raw.githubusercontent.com/aiao-io/aiao/v<版本>/docker/sql/${f}" -o "docker/sql/${f}"
done
```

`scripts/supabase/fixtures/platform-0.0.33/` 是 0.0.33 那一版的 01、02、04 与生产权限脚本，测试用它搭出已经部署的旧库（schema 40 及更早），不进任何升级包，升级 `@aiao/rx-*` 时不要跟着换。

0.0.29 及更早的文件名是 `01-rxdb-system-tables.sql`、`production/rxdb-change-grants.sql` 等，取自 aiao-io/rxdb；新旧文件名对照见上游 aiao-io/aiao 的 `docker/README.md`。
