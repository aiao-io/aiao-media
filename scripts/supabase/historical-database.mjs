/**
 * 已经部署的旧库：停在某个 schema 的生产库当时执行过的 SQL。验证升级的用例从它开始，不用仓库里现在的 SQL 代替。
 */
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { basename, resolve } from 'node:path';
import { productionSources, withoutTransactionBoundaries } from './build-production-supabase-bundle.mjs';
import { renameSchemaVersion, toLegacySystemNames } from './legacy-system-names.mjs';
import { bindVariables } from './platform-standin.mjs';

const root = resolve(import.meta.dirname, '../..');
const platformSqlFrozenAt = 40;

/**
 * 和初始化包一样是一个事务，最后写上版本标记。
 *
 * schema 30 之前的库在 030 改名之前一直是 rxdb_* 旧名：平台 SQL 与产品迁移都按旧名执行，与这些库在线上的真实形态一致（030 不跑，它是改名本身）。
 *
 * 到 schema 40 为止的库装的是 0.0.33 或更早的平台 SQL，这里只存了 0.0.33 那一版（schema 37 当时装的是 0.0.31，也用它代替）。
 * 它在 fixtures/platform-0.0.33 里，与 aiao-io/aiao 的 v0.0.33 逐字节相同，不随 docker/sql 换新：
 * 用仓库里现在的 SQL 搭旧库，升级换没换掉旧函数、旧数据要不要处理都看不出来。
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

/** 存着 media-sso.sql 原文的 schema，和存它的那一份。38 和 39 只差版本号。 */
const storedMediaSso = { 30: 30, 37: 37, 38: 39, 39: 39, 40: 40 };

/**
 * 联合部署停在那个 schema 时执行过的 media-sso.sql，变量已经填好。
 *
 * fixtures 里存着四份原文：30 是第一版，37 是 v0.0.2 发布的那一版，39 是接受普通用户之前的最后一版，40 是换平台 SQL 之前的最后一版。
 * 31 到 36 没有发布过，用 30 的代替：从 32 起去掉变更历史和变更通知（改由迁移 031 限定），后台函数和登录限制仍是 30 的写法。
 */
export async function historicalMediaSso(version) {
  const stored = storedMediaSso[version] ?? 30;
  const original = await readFile(resolve(import.meta.dirname, `fixtures/media-sso-schema-${stored}.sql`), 'utf8');
  const sql = bindVariables(original.replaceAll(`schema ${stored}`, `schema ${version}`));
  if (version in storedMediaSso) return sql;
  const later = sql.replace(/^-- 历史 RPC [\s\S]*?(?=^DROP POLICY IF EXISTS media_sso_realtime)/m, '');
  assert.doesNotMatch(later, /rx_change_broadcast/);
  return later;
}
