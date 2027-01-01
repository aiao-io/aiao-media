import { createHash } from 'node:crypto';
import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { changeLogRebuild, confirmReadScopes } from './change-log-rebuild.mjs';
import { renameSchemaVersion, toLegacySystemNames } from './legacy-system-names.mjs';

const repositoryRoot = resolve(import.meta.dirname, '../..');
const outputDefault = resolve(repositoryRoot, 'tmp/production-supabase-bundle.sql');

/**
 * 生产包只消费已经评审过的 AiaoRx core 和产品迁移。
 * 001-local-account-checks.sql 是本地开发探针，001-local-storage-standin.sql 是本地 Storage 替身，故意不在清单中。
 */
export const productionSources = [
  'docker/sql/01-rx-system-tables.sql',
  'docker/sql/02-rx-sync-functions.sql',
  'docker/sql/04-rx-utils-functions.sql',
  'docker/sql/production/rx-change-grants.sql',
  'infra/supabase/migrations/002-product-workspaces.sql',
  'infra/supabase/migrations/003-rx-product-permissions.sql',
  'infra/supabase/migrations/004-admin-foundation.sql',
  'infra/supabase/migrations/005-product-content.sql',
  'infra/supabase/migrations/006-trusted-membership.sql',
  'infra/supabase/migrations/007-jpeg-work-metadata.sql',
  'infra/supabase/migrations/008-sync-target-capabilities.sql',
  'infra/supabase/migrations/009-sync-data-management.sql',
  'infra/supabase/migrations/010-image-storage.sql',
  'infra/supabase/migrations/011-installation.sql',
  'infra/supabase/migrations/012-credits.sql',
  'infra/supabase/migrations/013-relay-credit-abandonment.sql',
  'infra/supabase/migrations/014-image-lifecycle.sql',
  'infra/supabase/migrations/015-image-delete.sql',
  'infra/supabase/migrations/016-image-reupload.sql',
  'infra/supabase/migrations/017-admin-direct-boundary.sql',
  'infra/supabase/migrations/018-config-commit-projection.sql',
  'infra/supabase/migrations/019-pgmq-generation.sql',
  'infra/supabase/migrations/020-admin-direct-config-apply.sql',
  'infra/supabase/migrations/021-config-commit-rollback.sql',
  'infra/supabase/migrations/022-admin-account-profile.sql',
  'infra/supabase/migrations/023-config-rx-sync.sql',
  'infra/supabase/migrations/024-admin-platform-configuration.sql',
  'infra/supabase/migrations/025-template-publication.sql',
  'infra/supabase/migrations/026-template-attribution.sql',
  'infra/supabase/migrations/027-template-release-audit.sql',
  'infra/supabase/migrations/028-partial-platform-configuration.sql',
  'infra/supabase/migrations/029-platform-capability.sql',
  'infra/supabase/migrations/030-rx-rename-upgrade.sql',
  'infra/supabase/migrations/031-change-owner-scope.sql',
  'infra/supabase/migrations/032-console-functions.sql',
  'infra/supabase/migrations/033-rx-record-count.sql',
  'infra/supabase/migrations/034-workbench-foundation.sql',
  'infra/supabase/migrations/035-console-operations.sql',
  'infra/supabase/migrations/036-task-ledger.sql',
  'infra/supabase/migrations/037-provider-credentials.sql',
  'infra/supabase/migrations/038-generation-limit.sql',
  'infra/supabase/migrations/039-rx-unique-handoff.sql',
  'infra/supabase/migrations/040-public-users.sql',
  'infra/supabase/migrations/041-rx-change-log.sql'
];

const transactionBoundary = /^\s*(?:BEGIN|COMMIT)\s*;\s*$/gm;

/** 应用 schema 版本取最后一个产品迁移的编号，在初始化事务提交前写入供后续迁移核对。 */
export const schemaVersion = Math.max(
  ...productionSources.map(path => Number(/\/(\d{3})-[^/]+\.sql$/.exec(path)?.[1] ?? 0))
);
export const schemaMarker = `COMMENT ON SCHEMA media_private IS 'aiao-media schema ${schemaVersion}';`;

/** 允许全新 Supabase 项目中由 PostGIS 等扩展预先创建的只读 public 关系。 */
const publicExtensionRelations = [
  'geography_columns',
  'geometry_columns',
  'raster_columns',
  'raster_overviews',
  'spatial_ref_sys'
];

export const emptyPublicGuard = `
-- Aiao Media production bootstrap guard: this bundle is for a new, dedicated product project only.
-- It must run before any source DDL and abort atomically when public already has application data.
DO $aiao_media_empty_project_guard$
DECLARE
  existing_relations text;
  existing_types text;
  existing_functions text;
BEGIN
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('aiao-media-production-bootstrap', 0));

  SELECT pg_catalog.string_agg(
    pg_catalog.format('%I.%I', n.nspname, c.relname), ', ' ORDER BY n.nspname, c.relname
  )
  INTO existing_relations
  FROM pg_catalog.pg_class c
  JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = 'public'
    AND c.relkind IN ('r', 'p', 'v', 'm', 'f', 'S')
    AND c.relname <> ALL (ARRAY['${publicExtensionRelations.join("','")}']::text[]);

  IF existing_relations IS NOT NULL THEN
    RAISE EXCEPTION USING
      ERRCODE = '55006',
      MESSAGE = 'Refusing production bootstrap: public schema is not empty',
      DETAIL = existing_relations;
  END IF;

  SELECT pg_catalog.string_agg(
    pg_catalog.format('%I.%I', n.nspname, t.typname), ', ' ORDER BY n.nspname, t.typname
  )
  INTO existing_types
  FROM pg_catalog.pg_type t
  JOIN pg_catalog.pg_namespace n ON n.oid = t.typnamespace
  WHERE n.nspname = 'public'
    AND t.typtype IN ('c', 'e', 'd')
    AND t.typname NOT LIKE '\\_%' ESCAPE '\\';

  IF existing_types IS NOT NULL THEN
    RAISE EXCEPTION USING
      ERRCODE = '55006',
      MESSAGE = 'Refusing production bootstrap: public schema has user-defined types',
      DETAIL = existing_types;
  END IF;

  SELECT pg_catalog.string_agg(
    pg_catalog.format('%I.%I', n.nspname, p.proname), ', ' ORDER BY p.proname
  )
  INTO existing_functions
  FROM pg_catalog.pg_proc p
  JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
  WHERE n.nspname = 'public'
    AND p.prokind IN ('f', 'p', 'a');

  IF existing_functions IS NOT NULL THEN
    RAISE EXCEPTION USING
      ERRCODE = '55006',
      MESSAGE = 'Refusing production bootstrap: public schema has user-defined functions',
      DETAIL = existing_functions;
  END IF;
END
$aiao_media_empty_project_guard$;
`;

function digest(text) {
  return createHash('sha256').update(text).digest('hex');
}

/** 去掉文件自带的事务，由调用方放进一个事务里。 */
export function withoutTransactionBoundaries(text) {
  return text.replace(transactionBoundary, '').trim();
}

async function loadSources(paths) {
  return Promise.all(
    paths.map(async relativePath => {
      const source = await readFile(resolve(repositoryRoot, relativePath), 'utf8');
      return {
        relativePath,
        digest: digest(source),
        sql: withoutTransactionBoundaries(source)
      };
    })
  );
}

/** 现有生产库只支持按发布顺序升级，同版本允许重放。 */
export const productionUpgrades = [
  { name: 'installation', fromVersion: 10, toVersion: 11, required: [] },
  { name: 'credits', fromVersion: 11, toVersion: 13, required: ['public.media_installation_state'] },
  {
    name: 'image-lifecycle',
    fromVersion: 13,
    toVersion: 16,
    required: ['public.media_credit_accounts', 'public.media_credit_reservations']
  },
  {
    name: 'supabase-first-admin-rx',
    fromVersion: 16,
    toVersion: 21,
    required: ['public.media_credit_accounts']
  },
  {
    name: 'admin-account-profile',
    fromVersion: 21,
    toVersion: 22,
    required: ['public.media_admin_memberships', 'public.media_admin_audit']
  },
  {
    name: 'config-rx-sync',
    fromVersion: 22,
    toVersion: 23,
    required: ['public.media_config_commits', 'public.media_config_commit_changes', 'public.media_config_records']
  },
  {
    name: 'platform-configuration',
    fromVersion: 23,
    toVersion: 24,
    required: ['public.media_admin_memberships']
  },
  {
    name: 'template-publication',
    fromVersion: 24,
    toVersion: 25,
    required: ['public.media_platform_configuration', 'public.media_config_projection_commits']
  },
  {
    name: 'template-attribution',
    fromVersion: 25,
    toVersion: 26,
    required: ['public.media_prompt_templates', 'media_private.template_publications']
  },
  {
    name: 'template-release-audit',
    fromVersion: 26,
    toVersion: 27,
    required: ['public.media_admin_audit', 'media_private.template_publications']
  },
  {
    name: 'partial-platform-configuration',
    fromVersion: 27,
    toVersion: 28,
    required: ['public.media_platform_configuration']
  },
  {
    name: 'platform-capability',
    fromVersion: 28,
    toVersion: 29,
    required: ['public.media_platform_configuration']
  },
  {
    name: 'rx-rename',
    fromVersion: 29,
    toVersion: 30,
    required: ['public.media_platform_configuration'],
    // 改名只改对象名，函数体是文本：同一事务里接着重放平台参考 SQL（补齐系统对象、02、04、生产权限脚本），
    // 再重放 003，把产品对日志表的收紧授权、策略与 rx_enable_sync_for_branch 覆盖装回来（新装包里它也排在权限脚本之后）
    sources: [
      'infra/supabase/migrations/030-rx-rename-upgrade.sql',
      'docker/sql/production/rx-sync-access-upgrade.sql',
      'docker/sql/02-rx-sync-functions.sql',
      'docker/sql/04-rx-utils-functions.sql',
      'docker/sql/production/rx-change-grants.sql',
      'infra/supabase/migrations/003-rx-product-permissions.sql'
    ]
  },
  {
    name: 'change-owner-scope',
    fromVersion: 30,
    toVersion: 31,
    required: ['public.rx_change', 'public.rx_change_history']
  },
  {
    name: 'console-functions',
    fromVersion: 31,
    toVersion: 32,
    required: ['public.media_admin_memberships', 'public.media_admin_audit', 'public.media_credit_accounts']
  },
  {
    name: 'rx-record-count',
    fromVersion: 32,
    toVersion: 33,
    required: ['public.rx_change', 'public.rx_change_history']
  },
  {
    name: 'workbench-foundation',
    fromVersion: 33,
    toVersion: 34,
    required: ['public.media_accounts', 'public.media_admin_memberships']
  },
  {
    name: 'console-operations',
    fromVersion: 34,
    toVersion: 35,
    required: ['public.media_admin_memberships', 'public.media_admin_audit', 'public.media_credit_accounts']
  },
  {
    name: 'task-ledger',
    fromVersion: 35,
    toVersion: 36,
    required: ['public.media_credit_reservations', 'public.media_credit_ledger']
  },
  {
    name: 'provider-credentials',
    fromVersion: 36,
    toVersion: 37,
    required: ['public.media_platform_configuration', 'media_private.workbench']
  },
  {
    name: 'generation-limit',
    fromVersion: 37,
    toVersion: 38,
    required: ['public.media_credit_reservations', 'public.media_admin_audit']
  },
  {
    name: 'rx-unique-handoff',
    fromVersion: 38,
    toVersion: 39,
    required: ['public.rx_change', 'public.rx_change_history']
  },
  {
    name: 'public-users',
    fromVersion: 39,
    toVersion: 40,
    required: [
      'public.media_config_projection_commits',
      'public.media_config_projection_changes',
      'public.media_credit_ledger',
      'public.media_credit_reservations'
    ]
  },
  {
    name: 'rx-change-log',
    fromVersion: 40,
    toVersion: 41,
    required: ['public.rx_change', 'public.rx_change_history', 'public.rx_sync_entity'],
    // 平台 SQL 随 @aiao/* 升到 0.1.0：日志改由服务端照落库的行写，旧日志照业务表重做一次。次序的理由写在 041 开头：
    // 产品的覆盖和 041 的核对在重做之前，生产权限脚本在重做之后，最后再放一遍 003 收紧日志表的授权。
    // 换上新版函数和重做日志不能分在两个事务：中间推上来的，服务端认不出升级之前收过没有。所以 32 → 33 和 38 → 39 不再重放平台 SQL，
    // 没到 40 的库也在这里一次换到最新。29 → 30 的改名离不开重放，只能让它和后面的连着做完
    sources: [
      'docker/sql/production/rx-sync-access-upgrade.sql',
      'docker/sql/02-rx-sync-functions.sql',
      'docker/sql/04-rx-utils-functions.sql',
      'infra/supabase/migrations/003-rx-product-permissions.sql',
      'infra/supabase/migrations/031-change-owner-scope.sql',
      'infra/supabase/migrations/033-rx-record-count.sql',
      'infra/supabase/migrations/041-rx-change-log.sql',
      changeLogRebuild,
      'docker/sql/production/rx-change-grants.sql',
      'infra/supabase/migrations/003-rx-product-permissions.sql'
    ]
  }
];

/** 一个升级条目要执行的源文件，按顺序。 */
const upgradePaths = upgrade =>
  upgrade.sources ??
  productionSources.filter(path => {
    const version = Number(/\/(\d{3})-[^/]+\.sql$/.exec(path)?.[1] ?? 0);
    return (
      path.startsWith('infra/supabase/migrations/') && version > upgrade.fromVersion && version <= upgrade.toVersion
    );
  });
/** 事务开头。等锁最多 5 秒；语句不限时：重做变更日志是一整条语句，托管库的账号默认只给两分钟，写在那份脚本里面已经晚了。 */
const upgradeOpening = ['BEGIN;', "SET LOCAL lock_timeout = '5s';", 'SET LOCAL statement_timeout = 0;'];
const digestLines = sources => sources.map(source => `-- SOURCE ${source.relativePath} sha256=${source.digest}`);
const sourceBlock = ({ relativePath, sql }) =>
  `-- BEGIN SOURCE ${relativePath}\n${relativePath === changeLogRebuild ? confirmReadScopes(sql) : sql}\n-- END SOURCE ${relativePath}`;

/** 只收这几个版本的库，并确认要用的表都在。 */
function upgradeGuard(versions, tables) {
  const markers = versions.map(version => `'aiao-media schema ${version}'`).join(', ');
  const required = ['public.media_workspaces', 'public.media_sync_records', 'public.media_file_records', ...tables];
  return `DO $aiao_media_upgrade_guard$
DECLARE current_marker text;
BEGIN
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('aiao-media-production-bootstrap', 0));
  SELECT pg_catalog.obj_description(n.oid, 'pg_namespace') INTO current_marker
    FROM pg_catalog.pg_namespace n WHERE n.nspname = 'media_private';
  IF current_marker IS NULL OR current_marker <> ALL (ARRAY[${markers}]) THEN
    RAISE EXCEPTION USING ERRCODE = '55006',
      MESSAGE = 'Refusing production upgrade: schema version does not match',
      DETAIL = COALESCE(current_marker, 'missing schema marker');
  END IF;
  IF EXISTS (SELECT 1 FROM unnest(ARRAY['${required.join("','")}']) AS required(name)
    WHERE pg_catalog.to_regclass(required.name) IS NULL) THEN
    RAISE EXCEPTION USING ERRCODE = '55006',
      MESSAGE = 'Refusing production upgrade: required product tables are missing';
  END IF;
END
$aiao_media_upgrade_guard$;`;
}

/**
 * 生成带版本保护的独立事务，拒绝跳版本、未知库和旧包降级。
 *
 * 条目自带 `sources` 时按它取源（改名迁移要连同平台 SQL 一起重放），否则取版本区间内的产品迁移。
 * schema 30 之前的库还是改名前的 rxdb_* 平台对象名，而源码已改成新名：这些升级包生成时把新名换回旧名，
 * 按旧名库原样执行；升到 29 之后由 rx-rename 一次改成新名。
 */
export async function buildProductionUpgrade(name) {
  const upgrade = productionUpgrades.find(value => value.name === name);
  if (!upgrade) throw new Error('Unknown production upgrade');
  const loaded = await loadSources(upgradePaths(upgrade));
  const legacyNames = upgrade.toVersion < renameSchemaVersion;
  const sources = legacyNames ? loaded.map(source => ({ ...source, sql: toLegacySystemNames(source.sql) })) : loaded;
  return {
    ...upgrade,
    sources,
    sql: [
      `-- Aiao Media production upgrade: ${name}, schema ${upgrade.fromVersion} -> ${upgrade.toVersion}.`,
      ...(legacyNames ?
        [
          '-- Targets a database that still uses the legacy rxdb_* platform names (before 0.0.30); sources are emitted with them.'
        ]
      : []),
      ...digestLines(sources),
      ...upgradeOpening,
      upgradeGuard([upgrade.fromVersion, upgrade.toVersion], upgrade.required),
      ...sources.map(sourceBlock),
      `COMMENT ON SCHEMA media_private IS 'aiao-media schema ${upgrade.toVersion}';`,
      'COMMIT;',
      ''
    ].join('\n')
  };
}

/**
 * 联合部署的升级：schema 30 到最新的全部迁移和 `media-sso.sql` 放在一个事务里，中途失败就什么都没变，可以重复执行。
 *
 * 迁移会把 `media-sso.sql` 换过的几个函数换回关闭的默认版本，所以它必须在同一个事务的最后。
 * 执行时要用 `psql -v app_id=… -v tenant_id=…` 给出部署的应用和组织。
 */
export async function buildJointUpgrade() {
  // 联合部署从 schema 30 起才有
  const upgrades = productionUpgrades.filter(upgrade => upgrade.fromVersion >= renameSchemaVersion);
  const sources = await loadSources([
    'infra/supabase/workbench/name-guard.sql',
    ...upgrades.flatMap(upgradePaths),
    'deploy/self-sso-hosted/media-sso.sql'
  ]);
  return {
    sources,
    sql: [
      `-- Aiao Media joint deployment upgrade: schema ${renameSchemaVersion} -> ${schemaVersion}, then media-sso.sql.`,
      '-- Run with psql -v ON_ERROR_STOP=1 -v app_id=... -v tenant_id=...',
      ...digestLines(sources),
      ...upgradeOpening,
      upgradeGuard(
        Array.from({ length: schemaVersion - renameSchemaVersion + 1 }, (_, index) => renameSchemaVersion + index),
        [
          'public.rx_change',
          'public.rx_change_history',
          'public.media_admin_memberships',
          'public.media_admin_audit',
          'public.media_credit_accounts',
          'public.media_credit_reservations',
          'public.media_credit_ledger',
          'public.media_platform_configuration',
          'platform_registry.apps',
          'public.tenants'
        ]
      ),
      ...sources.slice(0, -1).map(sourceBlock),
      schemaMarker,
      sourceBlock(sources.at(-1)),
      'COMMIT;',
      ''
    ].join('\n')
  };
}

export async function buildProductionBundle(output = outputDefault) {
  const sources = await loadSources(productionSources);
  const header = [
    '-- Aiao Media production Supabase bootstrap bundle.',
    '-- Generated locally; review the source digests and target project guard before execution.',
    '-- This file intentionally excludes the local-only migrations 001-local-account-checks.sql and 001-local-storage-standin.sql.',
    ...sources.map(source => `-- SOURCE ${source.relativePath} sha256=${source.digest}`),
    ''
  ].join('\n');
  const sql = [
    'BEGIN;',
    "SET LOCAL lock_timeout = '5s';",
    emptyPublicGuard.trim(),
    ...sources.map(
      source => `\n-- BEGIN SOURCE ${source.relativePath}\n${source.sql}\n-- END SOURCE ${source.relativePath}`
    ),
    schemaMarker,
    'COMMIT;',
    ''
  ].join('\n');
  await mkdir(dirname(output), { recursive: true });
  await writeFile(output, `${header}${sql}`, { mode: 0o600 });
  await chmod(output, 0o600);
  return { output, sources, sql: `${header}${sql}` };
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(import.meta.filename)) {
  const result = await buildProductionBundle(process.argv[2] ? resolve(process.argv[2]) : outputDefault);
  console.log(`Generated production Supabase bundle: ${result.output}`);
  console.log(`Sources: ${result.sources.length}; output sha256: ${digest(result.sql)}`);
}
