# docker/sql

RxDB 同步协议的服务端 SQL，从 [aiao-io/rxdb v0.0.29](https://github.com/aiao-io/rxdb/tree/v0.0.29/docker/sql)（提交 `3e75ddd35af44a056dc4794555642fde17c15e35`）原样复制，与依赖里的 `@aiao/rxdb-*@0.0.29` 同一版本。`@aiao/rxdb-adapter-supabase` 的 npm 包不带这些文件，所以放进本仓库。

| 文件                                    | 用途                                     |
| --------------------------------------- | ---------------------------------------- |
| `sql/01-rxdb-system-tables.sql`         | 变更日志、分支、远端身份等系统表         |
| `sql/02-rxdb-sync-functions.sql`        | 拉取、推送、分支登记等同步函数           |
| `sql/04-rxdb-utils-functions.sql`       | 工具函数                                 |
| `sql/production/rxdb-change-grants.sql` | 生产权限：撤销客户端直写，只开放受控入口 |

读取方：

- `scripts/supabase/supabase-local.mjs migrate`：本地 Supabase 栈依次执行这四份文件，再执行 `infra/supabase/migrations/`。
- `scripts/supabase/build-production-supabase-bundle.mjs`：生产初始化包与升级包的来源清单。

升级 `@aiao/rxdb-*` 时，用对应 tag 的同名文件整份替换，不要手改：

```bash
for f in 01-rxdb-system-tables.sql 02-rxdb-sync-functions.sql 04-rxdb-utils-functions.sql production/rxdb-change-grants.sql; do
  curl -fsSL "https://raw.githubusercontent.com/aiao-io/rxdb/v<版本>/docker/sql/${f}" -o "docker/sql/${f}"
done
```
