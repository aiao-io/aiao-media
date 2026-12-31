/**
 * 已经部署的旧库：停在某个 schema 的生产库当时执行过的 SQL。验证升级的用例从它开始，不用仓库里现在的 SQL 代替。
 */
import { readFile } from 'node:fs/promises';
import { basename, resolve } from 'node:path';
import { productionSources, withoutTransactionBoundaries } from './build-production-supabase-bundle.mjs';
import { renameSchemaVersion, toLegacySystemNames } from './legacy-system-names.mjs';

const root = resolve(import.meta.dirname, '../..');
const platformSqlFrozenAt = 39;

/**
 * 和初始化包一样是一个事务，最后写上版本标记。
 *
 * schema 30 之前的库在 030 改名之前一直是 rxdb_* 旧名：平台 SQL 与产品迁移都按旧名执行，与这些库在线上的真实形态一致（030 不跑，它是改名本身）。
 *
 * 到 schema 39 为止的库装的是 0.0.33 或更早的平台 SQL。那一版存在 fixtures/platform-0.0.33 里，与 aiao-io/aiao 的 v0.0.33 逐字节相同，
 * 不随 docker/sql 换新：用仓库里现在的 SQL 搭旧库，升级换没换掉旧函数、旧数据要不要处理都看不出来。
 */
export async function historicalSql(version) {
  const paths = productionSources.filter(
    path => !path.startsWith('infra/supabase/migrations/') || Number(/\/(\d{3})-[^/]+\.sql$/.exec(path)[1]) <= version
  );
  const sources = await Promise.all(
    paths.map(path => {
      const frozen = version <= platformSqlFrozenAt && path.startsWith('docker/sql/');
      return readFile(
        frozen ? resolve(import.meta.dirname, 'fixtures/platform-0.0.33', basename(path)) : resolve(root, path),
        'utf8'
      );
    })
  );
  const sql = sources.map(withoutTransactionBoundaries).join('\n');
  return `BEGIN;
${version < renameSchemaVersion ? toLegacySystemNames(sql) : sql}
COMMENT ON SCHEMA media_private IS 'aiao-media schema ${version}';
COMMIT;`;
}
