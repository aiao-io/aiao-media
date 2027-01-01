import { PGlite } from '@electric-sql/pglite';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { validatePublishedTemplate } from '../../packages/api-contracts/src/contracts/product-data.mjs';
import { generationOperations } from '../../packages/api-contracts/src/contracts/relay-task.ts';
import { currentRxRelease } from '../ci/rx-version.mjs';
import {
  buildJointUpgrade,
  buildProductionBundle,
  emptyPublicGuard,
  productionSources,
  buildProductionUpgrade as productionUpgrade,
  productionUpgrades,
  schemaMarker,
  schemaVersion
} from './build-production-supabase-bundle.mjs';
import { historicalMediaSso, historicalSql } from './historical-database.mjs';
import { renameSchemaVersion, toLegacySystemNames } from './legacy-system-names.mjs';
import {
  bindVariables,
  customerClaims,
  foreignTokens,
  grant,
  joinTenant,
  mediaSso,
  openToCustomers,
  platform,
  platformSchema,
  registerCustomer,
  revoke,
  useClaims
} from './platform-standin.mjs';
import { accessOf } from './public-user-access.mjs';

const application = resolve(import.meta.dirname, '../..');
const managed = '"?(?:auth|storage|realtime)"?';
const managedDdl = [
  `CREATE\\s+(?:OR\\s+REPLACE\\s+)?(?:TABLE|FUNCTION|PROCEDURE|VIEW|MATERIALIZED\\s+VIEW|SEQUENCE|TYPE)\\s+(?:IF\\s+NOT\\s+EXISTS\\s+)?${managed}\\.`,
  `CREATE\\s+SCHEMA\\s+(?:IF\\s+NOT\\s+EXISTS\\s+)?${managed}\\b`,
  `ALTER\\s+(?:TABLE|FUNCTION|SEQUENCE|VIEW)\\s+(?:IF\\s+EXISTS\\s+)?(?:ONLY\\s+)?${managed}\\.`,
  `DROP\\s+(?:TABLE|FUNCTION|VIEW|SEQUENCE|TYPE)\\s+(?:IF\\s+EXISTS\\s+)?${managed}\\.`,
  `CREATE\\s+(?:UNIQUE\\s+)?INDEX\\b[^;]*?\\bON\\s+(?:ONLY\\s+)?${managed}\\.`,
  '(?:TRUNCATE|INSERT\\s+INTO|UPDATE|DELETE\\s+FROM)\\s+(?:auth\\.schema_migrations|storage\\.migrations|realtime\\.schema_migrations)\\b'
].map(pattern => new RegExp(pattern, 'gi'));
const withoutComments = sql => sql.replace(/\/\*[\s\S]*?\*\//g, '').replace(/--.*$/gm, '');

/** 只带初始化包所依赖的 Auth、Realtime 和 Storage 托管对象的空 Supabase 项目，`public` 的默认授权与 Supabase 相同。 */
async function supabaseProject() {
  const db = await PGlite.create();
  await db.exec(`
    CREATE ROLE anon;
    CREATE ROLE authenticated;
    CREATE ROLE service_role BYPASSRLS;
    ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO anon, authenticated, service_role;
    ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON FUNCTIONS TO anon, authenticated, service_role;
    ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON SEQUENCES TO anon, authenticated, service_role;
    CREATE SCHEMA auth;
    CREATE TABLE auth.users (
      id uuid PRIMARY KEY, email text, created_at timestamptz DEFAULT now(), last_sign_in_at timestamptz, banned_until timestamptz,
      email_confirmed_at timestamptz
    );
    CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$
      SELECT nullif(current_setting('request.jwt.claim.sub', true), '')::uuid
    $$;
    CREATE FUNCTION auth.role() RETURNS text LANGUAGE sql STABLE AS $$
      SELECT current_setting('role', true)
    $$;
    GRANT USAGE ON SCHEMA auth TO anon, authenticated, service_role;
    GRANT EXECUTE ON FUNCTION auth.uid(), auth.role() TO anon, authenticated, service_role;
    GRANT ALL ON auth.users TO service_role;
    CREATE SCHEMA realtime;
    CREATE TABLE realtime.messages (extension text, topic text);
    ALTER TABLE realtime.messages ENABLE ROW LEVEL SECURITY;
    GRANT USAGE ON SCHEMA realtime TO authenticated;
    GRANT SELECT ON realtime.messages TO authenticated;
    CREATE SCHEMA storage;
    CREATE TABLE storage.buckets (id text PRIMARY KEY, name text, public boolean, file_size_limit bigint, allowed_mime_types text[]);
    CREATE TABLE storage.objects (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), bucket_id text, name text, owner uuid, metadata jsonb);
  `);
  return db;
}
/** 执行整个生产初始化包；失败时丢弃本次事务。 */
async function apply(db, sql) {
  try {
    await db.exec(sql);
  } catch (error) {
    await db.exec('ROLLBACK');
    throw error;
  }
}
const schemaComment = async db =>
  (await db.query(`SELECT obj_description('media_private'::regnamespace, 'pg_namespace') AS marker`)).rows[0].marker;
const refusal = pattern => error => error?.code === '55006' && pattern.test(error.message);

test('production bundle is deterministic, excludes development probe, and keeps source digests', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'aiao-media-production-sql-'));
  try {
    const first = await buildProductionBundle(join(directory, 'first.sql'));
    const second = await buildProductionBundle(join(directory, 'second.sql'));
    assert.equal(first.sql, second.sql);
    assert.equal(first.sources.length, 44);
    assert.deepEqual(
      first.sources.map(source => source.relativePath),
      productionSources
    );
    assert.ok(!first.sql.includes('-- BEGIN SOURCE infra/supabase/migrations/001-local-account-checks.sql'));
    for (const source of first.sources) {
      assert.match(
        first.sql,
        new RegExp(`SOURCE ${source.relativePath.replaceAll('/', '\\/')} sha256=${source.digest}`)
      );
    }
    assert.equal(first.sql.indexOf('aiao_media_empty_project_guard') < first.sql.indexOf('CREATE TABLE'), true);
    assert.equal(first.sql.startsWith('-- Aiao Media production Supabase bootstrap bundle.\n'), true);
    assert.equal(first.sql.includes('\nBEGIN;\nSET LOCAL lock_timeout'), true);
    assert.equal(first.sql.endsWith(`${schemaMarker}\nCOMMIT;\n`), true);
    assert.equal((first.sql.match(/^BEGIN;$/gm) ?? []).length, 1);
    assert.equal((first.sql.match(/^COMMIT;$/gm) ?? []).length, 1);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('guard rejects non-empty public relations and pre-existing product/AiaoRX functions', () => {
  assert.match(emptyPublicGuard, /public schema is not empty/);
  assert.match(emptyPublicGuard, /c\.relkind IN \('r', 'p', 'v', 'm', 'f', 'S'\)/);
  assert.match(emptyPublicGuard, /t\.typtype IN \('c', 'e', 'd'\)/);
  assert.match(emptyPublicGuard, /p\.prokind IN \('f', 'p', 'a'\)/);
  assert.match(emptyPublicGuard, /pg_advisory_xact_lock/);
  assert.match(emptyPublicGuard, /ERRCODE = '55006'/);
  assert.match(emptyPublicGuard, /geography_columns/);
});

test('JPEG metadata migration preserves PNG validation and rejects other formats in PostgreSQL', async () => {
  const db = await PGlite.create();
  try {
    await db.exec('CREATE SCHEMA media_private;');
    const original = await readFile(
      new URL('../../infra/supabase/migrations/005-product-content.sql', import.meta.url),
      'utf8'
    );
    await db.exec(original.slice(0, original.indexOf('ALTER TABLE public.media_sync_records')) + 'COMMIT;');
    const payload = {
      version: 1,
      jobId: '00000000-0000-4000-8000-000000000001',
      providerInstanceId: '00000000-0000-4000-8000-000000000002',
      prompt: '原图',
      modelId: 'image-01',
      mimeType: 'image/png',
      width: 1024,
      height: 1024,
      bytes: 1000,
      sha256: 'a'.repeat(64),
      createdAt: '2026-10-25T13:00:00Z'
    };
    const valid = async mimeType =>
      (
        await db.query("SELECT media_private.valid_record_payload('work', $1) AS valid", [
          JSON.stringify({ ...payload, mimeType })
        ])
      ).rows[0].valid;
    assert.equal(await valid('image/png'), true);
    assert.equal(await valid('image/jpeg'), false);
    await db.exec(
      await readFile(new URL('../../infra/supabase/migrations/007-jpeg-work-metadata.sql', import.meta.url), 'utf8')
    );
    assert.equal(await valid('image/png'), true);
    assert.equal(await valid('image/jpeg'), true);
    assert.equal(await valid('image/gif'), false);
  } finally {
    await db.close();
  }
});

test('production sources never create or alter objects in Supabase-managed schemas', async () => {
  for (const relativePath of productionSources) {
    const sql = withoutComments(await readFile(resolve(application, relativePath), 'utf8'));
    const hits = managedDdl.flatMap(pattern => sql.match(pattern) ?? []);
    assert.deepEqual(hits, [], relativePath);
  }
});

test('local Storage stand-in runs before the storage migration and stays out of production sources', async () => {
  const migrations = (await readdir(resolve(application, 'infra/supabase/migrations'))).sort();
  const standIn = migrations.indexOf('001-local-storage-standin.sql');
  assert.ok(standIn >= 0, 'stand-in migration exists');
  assert.ok(standIn < migrations.indexOf('010-image-storage.sql'), 'stand-in runs before the storage migration');
  assert.ok(!productionSources.some(path => path.endsWith('001-local-storage-standin.sql')));
});

test('production bootstrap initializes platform workspaces and private image storage in one transaction', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'aiao-media-production-sql-'));
  const db = await supabaseProject();
  try {
    await apply(db, (await buildProductionBundle(join(directory, 'production.sql'))).sql);
    assert.equal(await schemaComment(db), `aiao-media schema ${schemaVersion}`);
    assert.equal(
      (await db.query("SELECT relrowsecurity FROM pg_class WHERE oid = 'public.media_sync_records'::regclass")).rows[0]
        .relrowsecurity,
      true
    );
    assert.deepEqual((await db.query("SELECT id, public FROM storage.buckets WHERE id = 'aiao-media-images'")).rows, [
      { id: 'aiao-media-images', public: false }
    ]);
  } finally {
    await db.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('production bootstrap refuses an occupied project before writing and preserves existing business data', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'aiao-media-production-sql-'));
  const db = await supabaseProject();
  try {
    await db.exec("CREATE TABLE public.business_data (value text); INSERT INTO public.business_data VALUES ('kept');");
    const { sql } = await buildProductionBundle(join(directory, 'production.sql'));
    await assert.rejects(apply(db, sql), refusal(/public schema is not empty/));
    assert.deepEqual((await db.query('SELECT value FROM public.business_data')).rows, [{ value: 'kept' }]);
    assert.equal((await db.query("SELECT to_regnamespace('media_private') AS schema")).rows[0].schema, null);
    assert.equal((await db.query('SELECT count(*)::int AS count FROM storage.buckets')).rows[0].count, 0);
  } finally {
    await db.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('安装授权仅服务端可执行，原子创建首个管理员且重复请求不能提权', async () => {
  const db = await supabaseProject();
  const directory = await mkdtemp(join(tmpdir(), 'aiao-installation-sql-'));
  const owner = crypto.randomUUID(),
    other = crypto.randomUUID(),
    requestId = crypto.randomUUID();
  try {
    await apply(db, (await buildProductionBundle(join(directory, 'production.sql'))).sql);
    await db.query('INSERT INTO auth.users VALUES ($1),($2)', [owner, other]);
    for (const role of ['anon', 'authenticated']) {
      await db.exec(`SET ROLE ${role}`);
      await assert.rejects(db.query('SELECT public.media_bootstrap_admin($1,$2)', [owner, requestId]), {
        code: '42501'
      });
      await assert.rejects(db.query('SELECT * FROM public.media_installation_state'), { code: '42501' });
      await db.exec('RESET ROLE');
    }
    await db.exec('SET ROLE service_role');
    for (let retry = 0; retry < 2; retry++)
      assert.equal(
        (await db.query('SELECT public.media_bootstrap_admin($1,$2) AS owner', [owner, requestId])).rows[0].owner,
        owner
      );
    await assert.rejects(db.query('SELECT public.media_bootstrap_admin($1,$2)', [other, crypto.randomUUID()]), {
      code: 'PT409'
    });
    assert.deepEqual((await db.query('SELECT user_id, revision FROM public.media_admin_memberships')).rows, [
      { user_id: owner, revision: 1 }
    ]);
    assert.equal((await db.query('SELECT count(*)::int AS count FROM public.media_admin_audit')).rows[0].count, 1);
  } finally {
    await db.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('已有站点必须由原管理员接入，不能用安装向导添加新管理员', async () => {
  const db = await supabaseProject();
  const directory = await mkdtemp(join(tmpdir(), 'aiao-existing-installation-sql-'));
  const owner = crypto.randomUUID(),
    other = crypto.randomUUID();
  try {
    await apply(db, (await buildProductionBundle(join(directory, 'production.sql'))).sql);
    await db.query('INSERT INTO auth.users VALUES ($1),($2)', [owner, other]);
    await db.query('INSERT INTO public.media_admin_memberships(user_id) VALUES ($1)', [owner]);
    await db.exec('SET ROLE service_role');
    await assert.rejects(db.query('SELECT public.media_bootstrap_admin($1,$2)', [other, crypto.randomUUID()]), {
      code: '42501'
    });
    assert.equal(
      (await db.query('SELECT public.media_bootstrap_admin($1,$2) AS owner', [owner, crypto.randomUUID()])).rows[0]
        .owner,
      owner
    );
    assert.deepEqual((await db.query('SELECT user_id, revision FROM public.media_admin_memberships')).rows, [
      { user_id: owner, revision: 1 }
    ]);
  } finally {
    await db.close();
    await rm(directory, { recursive: true, force: true });
  }
});

/** 停在某个 schema 的已部署库，装的是当时的平台 SQL。 */
async function historicalProject(version) {
  const db = await supabaseProject();
  await db.exec(await historicalSql(version));
  return db;
}

test('生产增量包只含单事务与源摘要，先校验版本再执行迁移', async () => {
  for (const [name, fromVersion, toVersion] of [
    ['installation', 10, 11],
    ['credits', 11, 13],
    ['image-lifecycle', 13, 16],
    ['supabase-first-admin-rx', 16, 21],
    ['admin-account-profile', 21, 22],
    ['config-rx-sync', 22, 23],
    ['platform-configuration', 23, 24],
    ['template-publication', 24, 25],
    ['template-attribution', 25, 26],
    ['template-release-audit', 26, 27],
    ['partial-platform-configuration', 27, 28],
    ['platform-capability', 28, 29],
    ['rx-rename', 29, 30],
    ['change-owner-scope', 30, 31],
    ['console-functions', 31, 32],
    ['rx-record-count', 32, 33],
    ['workbench-foundation', 33, 34],
    ['console-operations', 34, 35],
    ['task-ledger', 35, 36],
    ['provider-credentials', 36, 37],
    ['generation-limit', 37, 38],
    ['rx-unique-handoff', 38, 39],
    ['public-users', 39, 40],
    ['rx-change-log', 40, 41]
  ]) {
    const bundle = await productionUpgrade(name);
    assert.equal(bundle.fromVersion, fromVersion);
    assert.equal(bundle.toVersion, toVersion);
    assert.equal((bundle.sql.match(/^BEGIN;$/gm) ?? []).length, 1);
    assert.equal((bundle.sql.match(/^COMMIT;$/gm) ?? []).length, 1);
    assert.ok(bundle.sql.indexOf('aiao_media_upgrade_guard') < bundle.sql.indexOf('-- BEGIN SOURCE'));
    // 重做变更日志是一整条语句，托管库的账号默认只给两分钟。写在它自己的脚本里已经晚了，要在事务开头关掉
    assert.match(bundle.sql, /^BEGIN;\nSET LOCAL lock_timeout = '5s';\nSET LOCAL statement_timeout = 0;$/m);
    for (const source of bundle.sources) assert.ok(bundle.sql.includes(`sha256=${source.digest}`));
  }
  await assert.rejects(productionUpgrade('unknown'), /Unknown production upgrade/);
  // 每个产品迁移都要有升级包带到已部署的库，否则新装库和升级库会从这里开始不一样
  assert.equal(productionUpgrades.at(-1).toVersion, schemaVersion);
});

/** 从某个版本起，按顺序执行之后的全部升级包；同版本重放一次，确认没有副作用。 */
async function upgradeToLatest(db, fromVersion) {
  for (const upgrade of productionUpgrades.filter(value => value.fromVersion >= fromVersion)) {
    const { sql } = await productionUpgrade(upgrade.name);
    await apply(db, sql);
    await apply(db, sql);
    assert.equal(await schemaComment(db), `aiao-media schema ${upgrade.toVersion}`);
  }
}

test('已有 schema 10 可按顺序升级至 16，重放保留原图记录、工作区与积分余额', async () => {
  const db = await historicalProject(10);
  const user = crypto.randomUUID();
  const workspace = crypto.randomUUID();
  const object = crypto.randomUUID();
  try {
    await db.query('INSERT INTO auth.users VALUES ($1)', [user]);
    await db.query('INSERT INTO public.media_workspaces (id,owner_id,request_id) VALUES ($1,$2,$3)', [
      workspace,
      user,
      crypto.randomUUID()
    ]);
    await db.query('INSERT INTO storage.objects (id,bucket_id,name,owner) VALUES ($1,$2,$3,$4)', [
      object,
      'aiao-media-images',
      `${user}/${workspace}/${crypto.randomUUID()}/${'a'.repeat(64)}.png`,
      user
    ]);
    await db.query(
      'INSERT INTO public.media_sync_records ("workspaceId","sourceId",kind,payload,"createdBy","updatedBy") VALUES ($1,$2,$3,$4,$5,$5)',
      [
        workspace,
        crypto.randomUUID(),
        'draft',
        JSON.stringify({
          version: 1,
          state: {
            document: {
              type: 'doc',
              content: [{ type: 'paragraph', content: [{ type: 'text', text: '升级前草稿' }] }]
            },
            fields: [],
            values: {}
          }
        }),
        user
      ]
    );
    const metadata = (await db.query('SELECT * FROM public.media_sync_records')).rows;
    const before = (await db.query('SELECT * FROM storage.objects')).rows;
    const workspaces = (await db.query('SELECT * FROM public.media_workspaces')).rows;
    for (const name of ['installation', 'credits', 'image-lifecycle']) {
      const { sql, toVersion } = await productionUpgrade(name);
      await apply(db, sql);
      if (name === 'installation')
        await db.query('INSERT INTO public.media_installation_state (admin_id) VALUES ($1)', [user]);
      if (name === 'credits') await db.query('INSERT INTO public.media_credit_accounts VALUES ($1,9,0)', [user]);
      await apply(db, sql);
      assert.equal(await schemaComment(db), `aiao-media schema ${toVersion}`);
    }
    assert.deepEqual((await db.query('SELECT * FROM storage.objects')).rows, before);
    assert.deepEqual((await db.query('SELECT * FROM public.media_sync_records')).rows, metadata);
    assert.equal((await db.query('SELECT admin_id FROM public.media_installation_state')).rows[0].admin_id, user);
    assert.deepEqual((await db.query('SELECT * FROM public.media_workspaces')).rows, workspaces);
    assert.deepEqual((await db.query('SELECT balance,reserved FROM public.media_credit_accounts')).rows, [
      { balance: 9, reserved: 0 }
    ]);
    assert.equal(
      (await db.query("SELECT relrowsecurity FROM pg_class WHERE oid = 'public.media_file_records'::regclass")).rows[0]
        .relrowsecurity,
      true
    );
    const { sql } = await productionUpgrade('credits');
    await assert.rejects(apply(db, sql), refusal(/schema version/));
    assert.equal(await schemaComment(db), 'aiao-media schema 16');
    assert.equal((await db.query('SELECT balance FROM public.media_credit_accounts')).rows[0].balance, 9);
  } finally {
    await db.close();
  }
});

test('已有 schema 16 可执行 16 到 21 的 Supabase-first 增量并保证配置提交原子幂等', async () => {
  const db = await historicalProject(16);
  const actor = crypto.randomUUID();
  const workspace = crypto.randomUUID();
  const commit = crypto.randomUUID();
  const operation = crypto.randomUUID();
  const entity = crypto.randomUUID();
  try {
    await db.query('INSERT INTO auth.users VALUES ($1)', [actor]);
    await db.query('INSERT INTO public.media_workspaces (id,owner_id,request_id) VALUES ($1,$2,$3)', [
      workspace,
      actor,
      crypto.randomUUID()
    ]);
    await apply(db, (await productionUpgrade('supabase-first-admin-rx')).sql);
    assert.equal(await schemaComment(db), 'aiao-media schema 21');
    await db.query('INSERT INTO public.media_admin_memberships(user_id) VALUES ($1)', [actor]);
    await db.exec('SET ROLE authenticated');
    await db.query("SELECT set_config('request.jwt.claim.sub', $1, false)", [actor]);
    assert.deepEqual((await db.query('SELECT auth.uid() AS uid, public.media_admin_authorized() AS authorized')).rows, [
      { uid: actor, authorized: true }
    ]);

    await db.query(
      `INSERT INTO public.media_config_commits
        (id, workspace_id, branch_id, parent_ids, author_id, message, operation_id, content_fingerprint, status)
       VALUES ($1,$2,'main','{}',$3,'首个配置提交',$4,$5,'synced')`,
      [commit, workspace, actor, operation, 'a'.repeat(64)]
    );
    await db.query(
      `INSERT INTO public.media_config_commit_changes
        (id, commit_id, sequence, entity, entity_id, operation, patch, inverse_patch, expected_revision, content_fingerprint)
       VALUES ($1,$2,1,'MediaPromptTemplate',$3,'insert',$4,$5,NULL,$6)`,
      [
        crypto.randomUUID(),
        commit,
        entity,
        JSON.stringify({ value: { key: 'hero', title: '首页', prompt: '生成海报' } }),
        JSON.stringify({ value: null }),
        'b'.repeat(64)
      ]
    );
    const first = (await db.query('SELECT public.apply_media_config_commit($1,$2) AS value', [commit, operation]))
      .rows[0].value;
    assert.equal(first.reused, false);
    assert.equal(first.revisions[0].revision, 1);
    assert.deepEqual(
      (
        await db.query(
          'SELECT revision,payload,deleted FROM public.media_config_records WHERE workspace_id=$1 AND entity_id=$2',
          [workspace, entity]
        )
      ).rows,
      [{ revision: 1, payload: { key: 'hero', title: '首页', prompt: '生成海报' }, deleted: false }]
    );
    const retry = (await db.query('SELECT public.apply_media_config_commit($1,$2) AS value', [commit, operation]))
      .rows[0].value;
    assert.equal(retry.reused, true);
    const rollbackOperation = crypto.randomUUID();
    const rollback = (
      await db.query('SELECT public.rollback_media_config_commit($1,$2) AS value', [commit, rollbackOperation])
    ).rows[0].value;
    assert.equal(rollback.status, 'rolled_back');
    assert.equal(rollback.reused, false);
    assert.deepEqual(
      (
        await db.query(
          'SELECT revision,payload,deleted FROM public.media_config_records WHERE workspace_id=$1 AND entity_id=$2',
          [workspace, entity]
        )
      ).rows,
      [{ revision: 2, payload: null, deleted: true }]
    );
    const rollbackRetry = (
      await db.query('SELECT public.rollback_media_config_commit($1,$2) AS value', [commit, rollbackOperation])
    ).rows[0].value;
    assert.equal(rollbackRetry.reused, true);
    await db.exec('SET ROLE service_role');
    assert.equal(
      (await db.query("SELECT count(*)::int AS count FROM public.media_admin_audit WHERE action='config-commit-apply'"))
        .rows[0].count,
      1
    );
    const other = crypto.randomUUID();
    const otherWorkspace = crypto.randomUUID();
    const foreignCommit = crypto.randomUUID();
    const foreignOperation = crypto.randomUUID();
    await db.query('INSERT INTO auth.users VALUES ($1)', [other]);
    await db.query('INSERT INTO public.media_workspaces (id,owner_id,request_id) VALUES ($1,$2,$3)', [
      otherWorkspace,
      other,
      crypto.randomUUID()
    ]);
    await db.query(
      `INSERT INTO public.media_config_commits
        (id, workspace_id, branch_id, parent_ids, author_id, message, operation_id, content_fingerprint, status)
       VALUES ($1,$2,'main','{}',$3,'跨工作区提交',$4,$5,'synced')`,
      [foreignCommit, otherWorkspace, actor, foreignOperation, '1'.repeat(64)]
    );
    await db.exec('SET ROLE authenticated');
    await db.query("SELECT set_config('request.jwt.claim.sub', $1, false)", [actor]);
    await assert.rejects(
      db.query('SELECT public.apply_media_config_commit($1,$2)', [foreignCommit, foreignOperation]),
      { code: '42501' }
    );

    const parentCommit = crypto.randomUUID();
    const parentOperation = crypto.randomUUID();
    await db.query(
      `INSERT INTO public.media_config_commits
        (id, workspace_id, branch_id, parent_ids, author_id, message, operation_id, content_fingerprint, status)
       VALUES ($1,$2,'main',$3,$4,'缺失父提交',$5,$6,'synced')`,
      [parentCommit, workspace, [crypto.randomUUID()], actor, parentOperation, 'c'.repeat(64)]
    );
    await db.query(
      `INSERT INTO public.media_config_commit_changes
        (id, commit_id, sequence, entity, entity_id, operation, patch, expected_revision, content_fingerprint)
       VALUES ($1,$2,1,'MediaPromptTemplate',$3,'update',$4,1,$5)`,
      [
        crypto.randomUUID(),
        parentCommit,
        entity,
        JSON.stringify({ value: { key: 'hero', title: '不应应用' } }),
        'd'.repeat(64)
      ]
    );
    await assert.rejects(db.query('SELECT public.apply_media_config_commit($1,$2)', [parentCommit, parentOperation]), {
      code: '40001'
    });

    const conflictCommit = crypto.randomUUID();
    const conflictOperation = crypto.randomUUID();
    await db.query(
      `INSERT INTO public.media_config_commits
        (id, workspace_id, branch_id, parent_ids, author_id, message, operation_id, content_fingerprint, status)
       VALUES ($1,$2,'main','{}',$3,'版本冲突',$4,$5,'synced')`,
      [conflictCommit, workspace, actor, conflictOperation, 'e'.repeat(64)]
    );
    await db.query(
      `INSERT INTO public.media_config_commit_changes
        (id, commit_id, sequence, entity, entity_id, operation, patch, expected_revision, content_fingerprint)
       VALUES ($1,$2,1,'MediaPromptTemplate',$3,'update',$4,0,$5)`,
      [
        crypto.randomUUID(),
        conflictCommit,
        entity,
        JSON.stringify({ value: { key: 'hero', title: '版本冲突' } }),
        'f'.repeat(64)
      ]
    );
    await assert.rejects(
      db.query('SELECT public.apply_media_config_commit($1,$2)', [conflictCommit, conflictOperation]),
      { code: '40001' }
    );
    assert.deepEqual(
      (
        await db.query(
          'SELECT revision,payload FROM public.media_config_records WHERE workspace_id=$1 AND entity_id=$2',
          [workspace, entity]
        )
      ).rows,
      [{ revision: 2, payload: null }]
    );

    const partialCommit = crypto.randomUUID();
    const partialOperation = crypto.randomUUID();
    await db.query(
      `INSERT INTO public.media_config_commits
        (id, workspace_id, branch_id, parent_ids, author_id, message, operation_id, content_fingerprint, status)
       VALUES ($1,$2,'main','{}',$3,'部分失败回滚',$4,$5,'synced')`,
      [partialCommit, workspace, actor, partialOperation, '2'.repeat(64)]
    );
    await db.query(
      `INSERT INTO public.media_config_commit_changes
        (id, commit_id, sequence, entity, entity_id, operation, patch, expected_revision, content_fingerprint)
       VALUES
        ($1,$2,1,'MediaPromptTemplate',$3,'update',$4,1,$5),
        ($6,$2,2,'MediaPromptTemplate',$3,'update',$7,1,$8)`,
      [
        crypto.randomUUID(),
        partialCommit,
        entity,
        JSON.stringify({ value: { key: 'hero', title: '临时写入' } }),
        '3'.repeat(64),
        crypto.randomUUID(),
        JSON.stringify({ value: { key: 'hero', title: '第二步冲突' } }),
        '4'.repeat(64)
      ]
    );
    await assert.rejects(
      db.query('SELECT public.apply_media_config_commit($1,$2)', [partialCommit, partialOperation]),
      { code: '40001' }
    );
    assert.deepEqual(
      (
        await db.query(
          'SELECT revision,payload FROM public.media_config_records WHERE workspace_id=$1 AND entity_id=$2',
          [workspace, entity]
        )
      ).rows,
      [{ revision: 2, payload: null }]
    );
  } finally {
    await db.close();
  }
});

test('缺失、未知或更高 schema 拒绝增量包，不覆盖版本或写入新表', async () => {
  const db = await historicalProject(10);
  try {
    const { sql } = await productionUpgrade('credits');
    for (const marker of [null, 'unknown', 'aiao-media schema 10', 'aiao-media schema 16', 'aiao-media schema 99']) {
      await db.exec(`COMMENT ON SCHEMA media_private IS ${marker === null ? 'NULL' : `'${marker}'`};`);
      await assert.rejects(apply(db, sql), refusal(/schema version/));
      assert.equal(await schemaComment(db), marker);
      assert.equal((await db.query("SELECT to_regclass('public.media_credit_accounts') AS name")).rows[0].name, null);
    }
  } finally {
    await db.close();
  }
});

test('增量中途失败时回滚所有 DDL 和版本，保留旧业务数据', async () => {
  const db = await historicalProject(11);
  try {
    await db.exec('CREATE TABLE public.media_credit_ledger (wrong_column text)');
    await db.exec("INSERT INTO public.media_credit_ledger VALUES ('kept')");
    const { sql } = await productionUpgrade('credits');
    await assert.rejects(apply(db, sql));
    assert.equal(await schemaComment(db), 'aiao-media schema 11');
    assert.equal((await db.query("SELECT to_regclass('public.media_credit_accounts') AS name")).rows[0].name, null);
    assert.deepEqual((await db.query('SELECT * FROM public.media_credit_ledger')).rows, [{ wrong_column: 'kept' }]);
  } finally {
    await db.close();
  }
});

test('版本标记匹配但缺少产品基础表时拒绝升级，不创建空的积分库', async () => {
  const db = await supabaseProject();
  try {
    await db.exec("CREATE SCHEMA media_private; COMMENT ON SCHEMA media_private IS 'aiao-media schema 11';");
    const { sql } = await productionUpgrade('credits');
    await assert.rejects(apply(db, sql), refusal(/required product tables/));
    assert.equal(await schemaComment(db), 'aiao-media schema 11');
    assert.equal((await db.query("SELECT to_regclass('public.media_credit_accounts') AS name")).rows[0].name, null);
  } finally {
    await db.close();
  }
});

test('管理员资料支持旧账户、名称校验、CAS、幂等审计和实时权限', async t => {
  const db = await supabaseProject();
  const directory = await mkdtemp(join(tmpdir(), 'aiao-admin-profile-'));
  const owner = '10000000-0000-4000-8000-000000000001';
  const other = '10000000-0000-4000-8000-000000000002';
  const operation = '10000000-0000-4000-8000-000000000003';
  const read = async () => (await db.query('SELECT public.media_admin_profile() AS profile')).rows[0].profile;
  const save = async (name, revision, request = crypto.randomUUID()) =>
    (await db.query('SELECT public.media_admin_update_profile($1, $2, $3) AS profile', [name, revision, request]))
      .rows[0].profile;
  const identity = async id => {
    await db.exec('RESET ROLE');
    await db.query("SELECT set_config('request.jwt.claim.sub', $1, false)", [id]);
    await db.exec('SET ROLE authenticated');
  };
  try {
    await apply(db, (await buildProductionBundle(join(directory, 'profile.sql'))).sql);
    await db.query('INSERT INTO auth.users(id) VALUES ($1), ($2)', [owner, other]);
    await db.query('INSERT INTO public.media_admin_memberships(user_id) VALUES ($1)', [owner]);
    await identity(owner);
    await t.test('无资料旧账号按 revision 0 读取', async () => {
      assert.deepEqual(await read(), {
        userId: owner,
        displayName: null,
        revision: 0,
        updatedAt: null,
        adminEnabled: true,
        accessDisabled: false
      });
    });
    await t.test('前后名称修订与成功结果原子写入审计，相同请求重放只生效一次', async () => {
      const result = await save('　小明 👩‍💻　', 0, operation);
      assert.equal(result.displayName, '小明 👩‍💻');
      assert.equal(result.revision, 1);
      assert.deepEqual(await save('小明 👩‍💻', 0, operation), result);
      await assert.rejects(save('另一个名称', 0, operation), { code: 'PT409' });
      await db.exec('RESET ROLE');
      const audit = (
        await db.query("SELECT * FROM public.media_admin_audit WHERE actor_id=$1 AND action='profile-update'", [owner])
      ).rows;
      assert.equal(audit.length, 1);
      assert.equal(audit[0].target_id, owner);
      assert.deepEqual(audit[0].before_data, { displayName: null, revision: 0 });
      assert.equal(audit[0].after_data.displayName, result.displayName);
      assert.equal(audit[0].after_data.revision, 1);
      assert.equal(audit[0].after_data.result, 'saved');
      await identity(owner);
    });
    await t.test('非法控制字符、空白和超长名称不会覆盖资料，Unicode 字符正确计数', async () => {
      for (const name of ['', '　 ', 'a'.repeat(41), 'a\nb', 'a\u0085b', 'a\u202eb'])
        await assert.rejects(save(name, 1), { code: '22023' });
      assert.equal((await read()).revision, 1);
      assert.equal((await save('😀'.repeat(40), 1)).revision, 2);
      await assert.rejects(save('冲突', 1), { code: 'PT409' });
      assert.equal((await read()).revision, 2);
    });
    await t.test('禁止浏览器直接改表或编辑别人的资料', async () => {
      await assert.rejects(
        db.query('UPDATE public.media_profiles SET display_name=$1 WHERE user_id=$2', ['伪造', owner]),
        { code: '42501' }
      );
      await identity(other);
      assert.deepEqual((await db.query('SELECT * FROM public.media_profiles')).rows, []);
      await assert.rejects(read(), { code: '42501' });
      await assert.rejects(save('提权', 0), { code: '42501' });
    });
    await t.test('撤销管理员或禁用产品账号后不能读取、保存或重放旧请求', async () => {
      await db.exec('RESET ROLE');
      await db.query('UPDATE public.media_admin_memberships SET enabled=false WHERE user_id=$1', [owner]);
      await identity(owner);
      await assert.rejects(read(), { code: '42501' });
      await assert.rejects(save('小明 👩‍💻', 0, operation), { code: '42501' });
      await db.exec('RESET ROLE');
      await db.query('UPDATE public.media_admin_memberships SET enabled=true WHERE user_id=$1', [owner]);
      await db.query('INSERT INTO public.media_accounts(user_id,disabled) VALUES ($1,true)', [owner]);
      await identity(owner);
      await assert.rejects(save('禁用账号', 2), { code: '42501' });
      await identity('');
      await assert.rejects(read(), { code: '42501' });
      await db.exec('SET ROLE anon');
      await assert.rejects(read(), { code: '42501' });
    });
  } finally {
    await db.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('已有 schema 21 可升级账户资料并安全重放，保留原管理员与资料', async () => {
  const db = await historicalProject(21);
  const userId = '10000000-0000-4000-8000-000000000001';
  try {
    await db.query('INSERT INTO auth.users VALUES ($1)', [userId]);
    await db.query('INSERT INTO public.media_admin_memberships(user_id) VALUES ($1)', [userId]);
    await db.query("SELECT set_config('request.jwt.claim.sub', $1, false)", [userId]);
    const upgrade = await productionUpgrade('admin-account-profile');
    await apply(db, upgrade.sql);
    assert.equal((await db.query('SELECT count(*) FROM public.media_profiles')).rows[0].count, 1);
    await db.query('SELECT public.media_admin_update_profile($1,0,$2)', ['保留名称', crypto.randomUUID()]);
    await apply(db, upgrade.sql);
    assert.equal(await schemaComment(db), 'aiao-media schema 22');
    assert.equal(
      (await db.query('SELECT public.media_admin_profile() AS profile')).rows[0].profile.displayName,
      '保留名称'
    );
    assert.equal((await db.query('SELECT count(*) FROM public.media_admin_audit')).rows[0].count, 1);
  } finally {
    await db.close();
  }
});

/** 以普通 JWT 身份执行后续语句；空字符串表示匿名会话。 */
async function actAs(db, userId) {
  await db.exec('RESET ROLE');
  await db.query("SELECT set_config('request.jwt.claim.sub', $1, false)", [userId]);
  await db.exec('SET ROLE authenticated');
}

/** 以服务端身份准备一个管理员及其工作区。 */
async function seedAdmin(db, { admin = true } = {}) {
  const userId = crypto.randomUUID();
  const workspaceId = crypto.randomUUID();
  await db.exec('RESET ROLE');
  await db.query('INSERT INTO auth.users VALUES ($1)', [userId]);
  await db.query('INSERT INTO public.media_workspaces (id,owner_id,request_id) VALUES ($1,$2,$3)', [
    workspaceId,
    userId,
    crypto.randomUUID()
  ]);
  if (admin) await db.query('INSERT INTO public.media_admin_memberships(user_id) VALUES ($1)', [userId]);
  return { userId, workspaceId };
}

async function insertProjection(
  db,
  { workspaceId, authorId, changeCount = 1, status = 'prepared', id = crypto.randomUUID() }
) {
  await db.query(
    `INSERT INTO public.media_config_projection_commits
      (id, "workspaceId", "branchId", "parentIds", "authorId", message, "operationId", "contentFingerprint", "changeCount", status, "createdBy", "updatedBy")
     VALUES ($1,$2,'main','{}',$3,'配置提交',$4,$5,$6,$7,$8,$8)`,
    [id, workspaceId, authorId, crypto.randomUUID(), 'a'.repeat(64), changeCount, status, authorId]
  );
  return id;
}

const originalAttribution = {
  image: '/prompt-art/coffee-launch.svg',
  alt: '咖啡海报',
  author: '测试作者',
  source: '作者原创',
  rights: 'aiao-original-text-and-svg'
};

async function insertProjectionChange(
  db,
  {
    workspaceId,
    commitId,
    sequence,
    entityId,
    authorId,
    operation = 'insert',
    expected = null,
    value = { key: `hero-${sequence}`, title: '首页', prompt: '生成海报', ...originalAttribution }
  }
) {
  await db.query(
    `INSERT INTO public.media_config_projection_changes
      (id, "workspaceId", "commitId", sequence, entity, "entityId", operation, patch, "inversePatch", "expectedRevision", "contentFingerprint", "createdBy", "updatedBy")
     VALUES ($1,$2,$3,$4,'MediaPromptTemplate',$5,$6,$7,NULL,$8,$9,$10::text,$10::text)`,
    [
      crypto.randomUUID(),
      workspaceId,
      commitId,
      sequence,
      entityId,
      operation,
      JSON.stringify({ value }),
      expected,
      'b'.repeat(64),
      authorId
    ]
  );
}

test('已有 schema 22 可升级配置同步：旧投影迁入 AiaoRx 形状的新表，重放不重复且旧表停止接收写入', async () => {
  const db = await historicalProject(22);
  try {
    const { userId, workspaceId } = await seedAdmin(db);
    const commit = crypto.randomUUID();
    const orphan = crypto.randomUUID();
    const entity = crypto.randomUUID();
    await db.query(
      `INSERT INTO public.media_config_commits
        (id, workspace_id, branch_id, parent_ids, author_id, message, operation_id, content_fingerprint, status)
       VALUES ($1,$2,'main','{}',$3,'旧投影',$4,$5,'synced'), ($6,$2,'main','{}',$3,'未写完的旧投影',$7,$5,'prepared')`,
      [commit, workspaceId, userId, crypto.randomUUID(), 'c'.repeat(64), orphan, crypto.randomUUID()]
    );
    await db.query(
      `INSERT INTO public.media_config_commit_changes
        (id, commit_id, sequence, entity, entity_id, operation, patch, inverse_patch, expected_revision, content_fingerprint)
       VALUES ($1,$2,1,'MediaPromptTemplate',$3,'insert',$4,NULL,NULL,$5)`,
      [
        crypto.randomUUID(),
        commit,
        entity,
        JSON.stringify({ value: { key: 'hero', title: '首页', prompt: '生成海报' } }),
        'd'.repeat(64)
      ]
    );
    const upgrade = await productionUpgrade('config-rx-sync');
    await apply(db, upgrade.sql);
    await apply(db, upgrade.sql);
    assert.equal(await schemaComment(db), 'aiao-media schema 23');
    assert.deepEqual(
      (await db.query('SELECT id, "workspaceId", "changeCount", status FROM public.media_config_projection_commits'))
        .rows,
      [{ id: commit, workspaceId, changeCount: 1, status: 'synced' }]
    );
    assert.deepEqual(
      (
        await db.query(
          'SELECT "workspaceId", "commitId", sequence, "entityId" FROM public.media_config_projection_changes'
        )
      ).rows,
      [{ workspaceId, commitId: commit, sequence: 1, entityId: entity }]
    );
    await actAs(db, userId);
    await assert.rejects(
      db.query(
        `INSERT INTO public.media_config_commits (workspace_id, branch_id, author_id, message, operation_id, content_fingerprint)
         VALUES ($1,'main',$2,'旧表写入',$3,$4)`,
        [workspaceId, userId, crypto.randomUUID(), 'e'.repeat(64)]
      ),
      { code: '42501' }
    );
    const applied = (
      await db.query('SELECT public.apply_media_config_commit($1,$2) AS value', [
        commit,
        (await db.query('SELECT "operationId" FROM public.media_config_projection_commits WHERE id=$1', [commit]))
          .rows[0].operationId
      ])
    ).rows[0].value;
    assert.equal(applied.status, 'applied');
    assert.deepEqual(
      (await db.query('SELECT status FROM public.media_config_projection_commits WHERE id=$1', [commit])).rows,
      [{ status: 'applied' }]
    );
  } finally {
    await db.close();
  }
});

test('已有 23 版可顺序升级到 28，管理员确认目录时校验身份和修订号', async () => {
  const db = await historicalProject(23);
  try {
    for (const name of [
      'platform-configuration',
      'template-publication',
      'template-attribution',
      'template-release-audit',
      'partial-platform-configuration'
    ]) {
      const bundle = await productionUpgrade(name);
      await apply(db, bundle.sql);
      await apply(db, bundle.sql);
    }
    assert.equal(await schemaComment(db), 'aiao-media schema 28');
    const owner = await seedAdmin(db);
    const stranger = await seedAdmin(db, { admin: false });
    const save = revision =>
      db.query("SELECT public.media_admin_platform_configuration_self_write($1,$2,'[]','[]') AS receipt", [
        revision,
        crypto.randomUUID()
      ]);
    await actAs(db, stranger.userId);
    await assert.rejects(save(0), { code: '42501' });
    await actAs(db, owner.userId);
    assert.equal((await save(0)).rows[0].receipt.revision, 1);
    await assert.rejects(save(0), { code: 'PT409' });
  } finally {
    await db.close();
  }
});

test('平台目录支持单侧保存、保留私密配置、清空与幂等重试', async () => {
  const db = await historicalProject(schemaVersion);
  try {
    const owner = await seedAdmin(db);
    await actAs(db, owner.userId);
    const write = async (revision, requestId, models, capabilities) =>
      (
        await db.query('SELECT public.media_admin_platform_configuration_self_write($1,$2,$3,$4) AS receipt', [
          revision,
          requestId,
          models,
          capabilities
        ])
      ).rows[0].receipt;
    const model = '[{"id":"image","apiKey":"test-image-secret"}]';
    const voice = '[{"modelId":"voice","apiKey":"test-voice-secret"}]';
    await write(0, crypto.randomUUID(), model, null);
    const requestId = crypto.randomUUID();
    const saved = await write(1, requestId, null, voice);
    assert.deepEqual(saved, { revision: 2, modelCount: 1, capabilityCount: 1 });
    assert.deepEqual(await write(1, requestId, null, voice), saved);
    await assert.rejects(write(1, requestId, '[]', voice), { code: '22023' });
    await assert.rejects(write(1, crypto.randomUUID(), '[]', null), { code: 'PT409' });
    await assert.rejects(write(2, crypto.randomUUID(), null, null), { code: '22023' });
    await db.exec('RESET ROLE');
    const stored = () => db.query('SELECT models, capabilities FROM public.media_platform_configuration');
    assert.deepEqual((await stored()).rows, [{ models: JSON.parse(model), capabilities: JSON.parse(voice) }]);
    await actAs(db, owner.userId);
    assert.deepEqual(await write(2, crypto.randomUUID(), '[]', null), {
      revision: 3,
      modelCount: 0,
      capabilityCount: 1
    });
    await db.exec('RESET ROLE');
    assert.deepEqual((await stored()).rows, [{ models: [], capabilities: JSON.parse(voice) }]);
  } finally {
    await db.close();
  }
});

/** 当前角色能不能把配置提交直接写成已应用，能不能往已经应用的提交里加变更。两样都是服务端才做的事。 */
async function writesAsServer(db, role, { userId, workspaceId }) {
  await db.exec(`SET ROLE ${role}`);
  const attempt = async work => {
    try {
      return await work();
    } catch (error) {
      assert.equal(error.code, '42501');
      return null;
    }
  };
  try {
    const commitId = await attempt(() => insertProjection(db, { workspaceId, authorId: userId, status: 'applied' }));
    const change = { workspaceId, sequence: 1, entityId: crypto.randomUUID(), authorId: userId };
    if (commitId) await insertProjectionChange(db, { ...change, commitId });
    else {
      await db.exec('RESET ROLE');
      const applied = await insertProjection(db, { workspaceId, authorId: userId, status: 'applied' });
      await db.exec(`SET ROLE ${role}`);
      await assert.rejects(insertProjectionChange(db, { ...change, commitId: applied }), { code: '42501' });
    }
    return commitId !== null;
  } finally {
    await db.exec('RESET ROLE');
  }
}

test('配置投影的状态只由列出的服务端角色推进，没列出的角色按客户端核对', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'aiao-config-projection-roles-'));
  const fresh = await supabaseProject();
  const upgraded = await historicalProject(39);
  try {
    await apply(fresh, (await buildProductionBundle(join(directory, 'bootstrap.sql'))).sql);
    await upgradeToLatest(upgraded, 39);
    for (const db of [fresh, upgraded]) {
      // 以后新加的角色都是这种：有表的权限，但没有列成服务端。带 BYPASSRLS 是为了只看触发器
      await db.exec(`
        CREATE ROLE unlisted BYPASSRLS; CREATE ROLE supabase_admin BYPASSRLS;
        GRANT USAGE ON SCHEMA public, auth, media_private TO unlisted, supabase_admin;
        GRANT SELECT, INSERT, UPDATE ON public.media_config_projection_commits, public.media_config_projection_changes
          TO unlisted, supabase_admin, service_role;
      `);
      const admin = await seedAdmin(db);
      assert.equal(await writesAsServer(db, 'unlisted', admin), false);
      for (const role of ['postgres', 'supabase_admin', 'service_role'])
        assert.equal(await writesAsServer(db, role, admin), true, role);
    }
  } finally {
    await fresh.close();
    await upgraded.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('配置投影新表：客户端只写 prepared、变更到齐才标记 synced，应用与回滚只经服务端 RPC', async t => {
  const db = await supabaseProject();
  const directory = await mkdtemp(join(tmpdir(), 'aiao-config-projection-'));
  try {
    await apply(db, (await buildProductionBundle(join(directory, 'bootstrap.sql'))).sql);
    assert.equal(await schemaComment(db), `aiao-media schema ${schemaVersion}`);
    const owner = await seedAdmin(db);
    const stranger = await seedAdmin(db, { admin: false });
    const entity = crypto.randomUUID();
    await actAs(db, owner.userId);
    let commit;
    await t.test('新提交必须以 prepared 起步，不能直接写成已应用', async () => {
      await assert.rejects(
        insertProjection(db, { workspaceId: owner.workspaceId, authorId: owner.userId, status: 'applied' }),
        { code: '42501' }
      );
      commit = await insertProjection(db, { workspaceId: owner.workspaceId, authorId: owner.userId, changeCount: 2 });
    });
    await t.test('变更未到齐时拒绝标记 synced，变更工作区必须与提交一致', async () => {
      await insertProjectionChange(db, {
        ...owner,
        workspaceId: owner.workspaceId,
        commitId: commit,
        sequence: 1,
        entityId: entity,
        authorId: owner.userId
      });
      await assert.rejects(
        db.query("UPDATE public.media_config_projection_commits SET status='synced' WHERE id=$1", [commit]),
        { code: '22023' }
      );
      await assert.rejects(
        insertProjectionChange(db, {
          workspaceId: stranger.workspaceId,
          commitId: commit,
          sequence: 2,
          entityId: entity,
          authorId: owner.userId
        }),
        error => ['42501', '23503'].includes(error?.code)
      );
      await insertProjectionChange(db, {
        workspaceId: owner.workspaceId,
        commitId: commit,
        sequence: 2,
        entityId: crypto.randomUUID(),
        authorId: owner.userId
      });
      await db.query("UPDATE public.media_config_projection_commits SET status='synced' WHERE id=$1", [commit]);
    });
    await t.test('已同步的提交不可追加变更、改内容或越级推进状态', async () => {
      await assert.rejects(
        insertProjectionChange(db, {
          workspaceId: owner.workspaceId,
          commitId: commit,
          sequence: 3,
          entityId: entity,
          authorId: owner.userId
        }),
        { code: '42501' }
      );
      await assert.rejects(
        db.query('UPDATE public.media_config_projection_commits SET "contentFingerprint"=$2 WHERE id=$1', [
          commit,
          'f'.repeat(64)
        ]),
        { code: '42501' }
      );
      for (const status of ['validated', 'applied', 'released', 'rejected'])
        await assert.rejects(
          db.query('UPDATE public.media_config_projection_commits SET status=$2 WHERE id=$1', [commit, status]),
          { code: '42501' }
        );
      await assert.rejects(db.query('DELETE FROM public.media_config_projection_commits WHERE id=$1', [commit]), {
        code: '42501'
      });
      await assert.rejects(
        db.query('UPDATE public.media_config_projection_changes SET patch=\'{}\' WHERE "commitId"=$1', [commit]),
        { code: '42501' }
      );
    });
    await t.test('服务端 RPC 原子应用并推进状态，updatedAt 前进供查询缓存刷新，回滚幂等', async () => {
      const before = (
        await db.query('SELECT "updatedAt", "operationId" FROM public.media_config_projection_commits WHERE id=$1', [
          commit
        ])
      ).rows[0];
      const applied = (
        await db.query('SELECT public.apply_media_config_commit($1,$2) AS value', [commit, before.operationId])
      ).rows[0].value;
      assert.equal(applied.status, 'applied');
      assert.equal(applied.revisions.length, 2);
      const after = (
        await db.query(
          'SELECT status, "appliedAt", "updatedAt" FROM public.media_config_projection_commits WHERE id=$1',
          [commit]
        )
      ).rows[0];
      assert.equal(after.status, 'applied');
      assert.ok(after.appliedAt instanceof Date);
      assert.ok(after.updatedAt.getTime() >= before.updatedAt.getTime());
      assert.deepEqual(
        (
          await db.query(
            'SELECT revision, deleted FROM public.media_config_records WHERE workspace_id=$1 AND entity_id=$2',
            [owner.workspaceId, entity]
          )
        ).rows,
        [{ revision: 1, deleted: false }]
      );
      const rollback = crypto.randomUUID();
      assert.equal(
        (await db.query('SELECT public.rollback_media_config_commit($1,$2) AS value', [commit, rollback])).rows[0].value
          .reused,
        false
      );
      assert.equal(
        (await db.query('SELECT public.rollback_media_config_commit($1,$2) AS value', [commit, rollback])).rows[0].value
          .reused,
        true
      );
    });
    await t.test('新模板须显式提供封面和署名，改标题时保留已公开的署名', async () => {
      await db.exec('RESET ROLE');
      try {
        const build = async (v, previous = null) =>
          (
            await db.query('SELECT media_private.template_public_payload($1,$2) AS payload', [
              JSON.stringify(v),
              previous && JSON.stringify(previous)
            ])
          ).rows[0].payload;
        const v = { key: 'reference', title: '海报', prompt: '海报文案' };
        const attribution = {
          image: '/image-examples/portrait.jpg',
          alt: '海报封面',
          author: '示例作者',
          source: 'https://github.com/example/design',
          rights: 'community-reference'
        };
        await assert.rejects(build(v), { code: '22023' });
        await assert.rejects(build({ ...v, ...attribution, source: 'https://example.com' }), { code: '22023' });
        const published = validatePublishedTemplate(await build({ ...v, ...attribution }));
        assert.equal(published.author, attribution.author);
        assert.deepEqual(validatePublishedTemplate(await build({ ...v, title: '新版' }, published)), {
          ...published,
          title: '新版'
        });
      } finally {
        await actAs(db, owner.userId);
      }
    });
    await t.test('已应用的模板只有显式发布才进入匿名目录，重复发布沿用同一版本', async () => {
      const id = await insertProjection(db, { workspaceId: owner.workspaceId, authorId: owner.userId, changeCount: 2 });
      await insertProjectionChange(db, {
        workspaceId: owner.workspaceId,
        authorId: owner.userId,
        commitId: id,
        sequence: 1,
        entityId: crypto.randomUUID()
      });
      await insertProjectionChange(db, {
        workspaceId: owner.workspaceId,
        authorId: owner.userId,
        commitId: id,
        sequence: 2,
        entityId: crypto.randomUUID()
      });
      await db.query("UPDATE public.media_config_projection_commits SET status='synced' WHERE id=$1", [id]);
      await db.query(
        'SELECT public.apply_media_config_commit(id,"operationId") FROM public.media_config_projection_commits WHERE id=$1',
        [id]
      );
      const catalog = () =>
        db.query("SELECT payload,revision FROM public.media_public_content WHERE kind='template' AND key='hero-1'");
      assert.equal((await catalog()).rows.length, 0);
      const release = () => db.query('SELECT public.release_media_template_commit($1)', [id]);
      await actAs(db, stranger.userId);
      await assert.rejects(release(), { code: '42501' });
      await actAs(db, owner.userId);
      await release();
      await release();
      await db.exec('RESET ROLE');
      const rowsByCommit = (
        await db.query(
          "SELECT after_data FROM public.media_admin_audit WHERE action='template-commit-release' AND target_id=$1",
          [id]
        )
      ).rows;
      assert.equal(rowsByCommit.length, 1);
      assert.deepEqual(
        rowsByCommit[0].after_data.templates.sort((a, b) => a.key.localeCompare(b.key)),
        [1, 2].map(n => ({
          key: 'hero-' + n,
          before: null,
          after: { key: 'hero-' + n, title: '首页', ...originalAttribution }
        }))
      );
      await db.exec('SET ROLE anon');
      const { rows } = await catalog();
      assert.equal(rows.length, 1);
      assert.equal(rows[0].revision, 1);
      assert.equal(validatePublishedTemplate(rows[0].payload).title, '首页');
      await actAs(db, owner.userId);
    });
    await t.test('修改同一模板时校验应用版本，改名撤下旧标识，停用后从公共目录移除', async () => {
      const entityId = crypto.randomUUID();
      const catalog = async () =>
        (
          await db.query(
            "SELECT key, payload->>'title' AS title FROM public.media_public_content WHERE key LIKE 'poster-%' ORDER BY key"
          )
        ).rows;
      const applyTemplate = async (revision, key, title, enabled = true) => {
        const id = await insertProjection(db, { workspaceId: owner.workspaceId, authorId: owner.userId });
        await insertProjectionChange(db, {
          workspaceId: owner.workspaceId,
          authorId: owner.userId,
          commitId: id,
          sequence: 1,
          entityId,
          operation: revision ? 'update' : 'insert',
          expected: revision,
          value: { key, title, prompt: '生成海报', enabled, ...originalAttribution }
        });
        await db.query("UPDATE public.media_config_projection_commits SET status='synced' WHERE id=$1", [id]);
        await db.query(
          'SELECT public.apply_media_config_commit(id,"operationId") FROM public.media_config_projection_commits WHERE id=$1',
          [id]
        );
        return id;
      };
      const release = id => db.query('SELECT public.release_media_template_commit($1)', [id]);
      await release(await applyTemplate(0, 'poster-first', '第一版'));
      const stale = await applyTemplate(1, 'poster-first', '中间草稿');
      const latest = await applyTemplate(2, 'poster-final', '新版');
      await assert.rejects(release(stale), { code: 'PT409' });
      assert.deepEqual(await catalog(), [{ key: 'poster-first', title: '第一版' }]);
      await release(latest);
      assert.deepEqual(await catalog(), [{ key: 'poster-final', title: '新版' }]);
      const withdrawn = await applyTemplate(3, 'poster-final', '新版', false);
      await release(withdrawn);
      await release(withdrawn);
      await db.exec('RESET ROLE');
      const releases = (
        await db.query(
          "SELECT actor_id, target_id, after_data FROM public.media_admin_audit WHERE action='template-commit-release' AND target_id IN ($1,$2,$3) ORDER BY id",
          [stale, latest, withdrawn]
        )
      ).rows;
      assert.deepEqual(
        releases.map(r => r.target_id),
        [latest, withdrawn]
      );
      assert.equal(releases[0].actor_id, owner.userId);
      assert.equal(releases[0].after_data.message, '配置提交');
      const from = { key: 'poster-first', title: '第一版', ...originalAttribution };
      const to = { ...from, key: 'poster-final', title: '新版' };
      assert.deepEqual(releases[0].after_data.templates, [{ key: 'poster-final', before: from, after: to }]);
      assert.deepEqual(releases[1].after_data.templates, [{ key: 'poster-final', before: to, after: null }]);
      await actAs(db, owner.userId);
      assert.deepEqual(await catalog(), []);
    });
    await t.test('版本冲突以 PT409 返回：PostgREST 直接给 409，不把业务冲突当成序列化失败重试', async () => {
      const existing = crypto.randomUUID();
      await db.exec('RESET ROLE');
      await db.query(
        `INSERT INTO public.media_config_records (workspace_id, branch_id, entity, entity_id, revision, payload, deleted, updated_by)
         VALUES ($1,'main','MediaPromptTemplate',$2,1,$3,false,$4)`,
        [owner.workspaceId, existing, JSON.stringify({ key: 'other-device' }), owner.userId]
      );
      await actAs(db, owner.userId);
      const conflicting = await insertProjection(db, { workspaceId: owner.workspaceId, authorId: owner.userId });
      await insertProjectionChange(db, {
        workspaceId: owner.workspaceId,
        commitId: conflicting,
        sequence: 1,
        entityId: existing,
        authorId: owner.userId
      });
      await db.query("UPDATE public.media_config_projection_commits SET status='synced' WHERE id=$1", [conflicting]);
      const operation = (
        await db.query('SELECT "operationId" FROM public.media_config_projection_commits WHERE id=$1', [conflicting])
      ).rows[0].operationId;
      await assert.rejects(db.query('SELECT public.apply_media_config_commit($1,$2)', [conflicting, operation]), {
        code: 'PT409'
      });
      assert.equal(
        (await db.query('SELECT status FROM public.media_config_projection_commits WHERE id=$1', [conflicting])).rows[0]
          .status,
        'synced'
      );
    });
    await t.test('其他账号看不到也写不进别人的投影', async () => {
      await actAs(db, stranger.userId);
      assert.deepEqual((await db.query('SELECT id FROM public.media_config_projection_commits')).rows, []);
      await assert.rejects(insertProjection(db, { workspaceId: stranger.workspaceId, authorId: stranger.userId }), {
        code: '42501'
      });
    });
    await t.test('删除工作区所有者账号时级联清理投影与应用结果，不被外键挡住', async () => {
      await db.exec('RESET ROLE');
      await db.query('DELETE FROM auth.users WHERE id=$1', [owner.userId]);
      assert.deepEqual((await db.query('SELECT id FROM public.media_config_projection_commits')).rows, []);
      assert.deepEqual(
        (await db.query('SELECT entity_id FROM public.media_config_records WHERE workspace_id=$1', [owner.workspaceId]))
          .rows,
        []
      );
    });
  } finally {
    await db.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('新安装库中两个普通账号各自只同步本工作区的媒体记录', async () => {
  const db = await supabaseProject();
  const directory = await mkdtemp(join(tmpdir(), 'aiao-media-log-scope-'));
  try {
    await apply(db, (await buildProductionBundle(join(directory, 'bootstrap.sql'))).sql);
    const accounts = [await seedAdmin(db, { admin: false }), await seedAdmin(db, { admin: false })];
    const probe = JSON.stringify([{ namespace: 'public', entity: 'MediaSyncRecord', afterId: 0, bucket: null }]);
    const draft = JSON.stringify({
      version: 1,
      state: { document: { type: 'doc', content: [{ type: 'paragraph' }] }, fields: [], values: {} }
    });
    for (const { userId, workspaceId } of accounts) {
      await actAs(db, userId);
      await db.query(
        `INSERT INTO public.media_sync_records ("workspaceId", "sourceId", kind, payload)
         VALUES ($1, 'main', 'draft', $2)`,
        [workspaceId, draft]
      );
    }
    for (const { userId, workspaceId } of accounts) {
      await actAs(db, userId);
      const ownRecords = await db.query('SELECT id::text AS id FROM public.media_sync_records WHERE "workspaceId"=$1', [
        workspaceId
      ]);
      assert.equal(ownRecords.rows.length, 1);
      const changes = await db.query(
        `SELECT "entityId" AS id FROM public.rx_change
         WHERE namespace='public' AND entity='MediaSyncRecord' AND "branchId"='main'`
      );
      assert.deepEqual(changes.rows, ownRecords.rows);
      const pending = await db.query("SELECT public.rx_pending_change_counts($1, ARRAY['main']) AS counts", [probe]);
      assert.deepEqual(pending.rows[0].counts, [1]);
    }
  } finally {
    await db.close();
    await rm(directory, { recursive: true, force: true });
  }
});

/** 代替托管的 Realtime：记下每次通知发往的频道和内容。 */
async function recordBroadcasts(db) {
  await db.exec(`
    CREATE TABLE realtime.sent (id serial PRIMARY KEY, payload jsonb, event text, topic text, private boolean);
    CREATE FUNCTION realtime.send(payload jsonb, event text, topic text, private boolean)
    RETURNS void LANGUAGE sql AS $$
      INSERT INTO realtime.sent (payload, event, topic, private) VALUES ($1, $2, $3, $4)
    $$;
  `);
}

const draftPayload = text =>
  JSON.stringify({
    version: 1,
    state: {
      document: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] },
      fields: [],
      values: {}
    }
  });

/** 以某个账号读一行的变更历史。 */
async function historyAs(db, userId, entity, entityId) {
  await actAs(db, userId);
  return (
    await db.query('SELECT type, patch, "beforeData", "afterData" FROM public.rx_entity_history(\'public\', $1, $2)', [
      entity,
      entityId
    ])
  ).rows;
}

const membershipAdmin = {
  seed: db => seedAdmin(db),
  revoke: (db, userId) => db.query('UPDATE public.media_admin_memberships SET enabled=false WHERE user_id=$1', [userId])
};

/** 变更历史与变更通知只到记录所在工作区的账号；新装库、升级库与联合部署用同一组断言，只有管理员的认定方式不同。 */
async function assertAccountIsolation(db, admin = membershipAdmin) {
  const owner = await admin.seed(db);
  const peer = await admin.seed(db);
  await db.exec('RESET ROLE; DELETE FROM realtime.sent');

  await actAs(db, owner.userId);
  const record = (
    await db.query(
      `INSERT INTO public.media_sync_records ("workspaceId", "sourceId", kind, payload)
       VALUES ($1, 'isolation', 'draft', $2) RETURNING id::text AS id`,
      [owner.workspaceId, draftPayload('第一稿')]
    )
  ).rows[0].id;
  await db.query(
    `UPDATE public.media_sync_records SET payload=$2, "baseRevision"=revision, revision=revision+1 WHERE id=$1`,
    [record, draftPayload('第二稿')]
  );
  const template = crypto.randomUUID();
  await db.query(
    `INSERT INTO public.media_prompt_templates (id, "workspaceId", key, title, prompt, "createdBy", "updatedBy")
     VALUES ($1,$2,'isolation','首页','生成海报',$3::text,$3::text)`,
    [template, owner.workspaceId, owner.userId]
  );
  await db.query('DELETE FROM public.media_prompt_templates WHERE id=$1', [template]);

  assert.deepEqual(
    (await historyAs(db, owner.userId, 'MediaSyncRecord', record)).map(row => row.type),
    ['INSERT', 'UPDATE']
  );
  assert.deepEqual(
    (await historyAs(db, owner.userId, 'MediaPromptTemplate', template)).map(row => row.type),
    ['INSERT', 'DELETE']
  );
  assert.deepEqual(await historyAs(db, peer.userId, 'MediaSyncRecord', record), []);
  assert.deepEqual(await historyAs(db, peer.userId, 'MediaPromptTemplate', template), []);

  await db.exec('RESET ROLE');
  const sent = (await db.query('SELECT topic, private, payload FROM realtime.sent ORDER BY id')).rows;
  assert.deepEqual(
    sent.flatMap(row => row.payload.changes.map(change => [row.topic, row.private, change.entity, change.type])),
    [
      [`rx:changes:bucket:user:${owner.userId}`, true, 'MediaSyncRecord', 'INSERT'],
      [`rx:changes:bucket:user:${owner.userId}`, true, 'MediaSyncRecord', 'UPDATE'],
      [`rx:changes:bucket:user:${owner.userId}`, true, 'MediaPromptTemplate', 'INSERT'],
      [`rx:changes:bucket:user:${owner.userId}`, true, 'MediaPromptTemplate', 'DELETE']
    ]
  );

  // 停用账号与撤销管理员之后，自己的历史也不再开放
  await admin.revoke(db, owner.userId);
  assert.deepEqual(await historyAs(db, owner.userId, 'MediaPromptTemplate', template), []);
  assert.equal((await historyAs(db, owner.userId, 'MediaSyncRecord', record)).length, 2);
  await db.exec('RESET ROLE');
  await db.query('INSERT INTO public.media_accounts (user_id, disabled) VALUES ($1, true)', [owner.userId]);
  assert.deepEqual(await historyAs(db, owner.userId, 'MediaSyncRecord', record), []);
  await db.exec('RESET ROLE');
}

test('新安装库的变更历史与变更通知只到记录所在工作区的账号', async () => {
  const db = await supabaseProject();
  const directory = await mkdtemp(join(tmpdir(), 'aiao-media-account-isolation-'));
  try {
    await recordBroadcasts(db);
    await apply(db, (await buildProductionBundle(join(directory, 'bootstrap.sql'))).sql);
    await assertAccountIsolation(db);
  } finally {
    await db.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('升级库的变更历史与变更通知同样限定到工作区，升级之前写下的历史也一样', async () => {
  const db = await historicalProject(30);
  try {
    await recordBroadcasts(db);
    const { userId, workspaceId } = await seedAdmin(db, { admin: false });
    const { userId: peer } = await seedAdmin(db, { admin: false });
    await actAs(db, userId);
    const { id } = (
      await db.query(
        `INSERT INTO public.media_sync_records ("workspaceId", "sourceId", kind, payload)
         VALUES ($1, 'before-upgrade', 'draft', $2) RETURNING id::text AS id`,
        [workspaceId, draftPayload('升级前')]
      )
    ).rows[0];
    await db.exec('RESET ROLE');
    await upgradeToLatest(db, 30);
    assert.deepEqual(await historyAs(db, peer, 'MediaSyncRecord', id), []);
    assert.equal((await historyAs(db, userId, 'MediaSyncRecord', id)).length, 1);
    await assertAccountIsolation(db);
  } finally {
    await db.close();
  }
});

test('schema 32 的库升到最新：平台函数换成现在的版本，变更通知带事务编号，产品对日志的收紧仍在', async () => {
  const db = await historicalProject(32);
  try {
    await recordBroadcasts(db);
    // 停在 32 的库装的是 0.0.30，冻结的那份是 0.0.33：把协议函数退回当时的样子
    await db.exec(`
      CREATE OR REPLACE FUNCTION public.rx_server_protocol() RETURNS jsonb LANGUAGE sql AS $$
        SELECT '{"release":"0.0.30"}'::jsonb
      $$;
    `);
    await upgradeToLatest(db, 32);
    const upgraded = await rpc(db, 'rx_server_protocol');
    // docker/sql 要和装着的 @aiao/* 是同一版。候选版的 SQL 里写的是正式版本号
    const { version } = await currentRxRelease(application);
    assert.equal(upgraded.release, version.replace(/-rc\.\d+$/, ''));
    assert.equal(upgraded.pullRecordCount, 1);
    await assertAccountIsolation(db);
    const notices = (await db.query('SELECT payload FROM realtime.sent')).rows.flatMap(row => row.payload.changes);
    assert.ok(notices.length > 0);
    for (const notice of notices) assert.ok('transactionId' in notice, JSON.stringify(notice));

    const { userId } = await seedAdmin(db);
    await actAs(db, userId);
    await assert.rejects(db.query(`SELECT public.rx_enable_sync_for_branch('[{"id":"other"}]')`), { code: '42501' });
  } finally {
    await db.close();
  }
});

/** 按参数名调用数据库函数，与 PostgREST 的调用方式一致：参数改名会让这里失败。 */
async function rpc(db, name, args = {}) {
  const names = Object.keys(args);
  const call = names.map((key, index) => `${key} => $${index + 1}`).join(', ');
  return (await db.query(`SELECT public.${name}(${call}) AS value`, Object.values(args))).rows[0].value;
}

/** 当前身份调不动任何一个要求管理员的后台函数。media_console_account 只要求能进后台，由调用处单独核对。 */
async function assertConsoleRefused(db, p_target) {
  const p_request_id = crypto.randomUUID();
  for (const [name, args] of [
    ['media_console_users', { p_query: '', p_page: 1, p_limit: 25 }],
    ['media_console_set_account', { p_target, p_revision: 0, p_disabled: true, p_request_id }],
    ['media_console_credit_read', { p_target, p_before: null }],
    ['media_console_credit_adjust', { p_target, p_delta: 5, p_reason: '发放', p_request_id }],
    ['media_console_audit', {}],
    ['media_console_rollbacks', { p_ids: [p_request_id] }],
    ['media_console_generation_settings', {}],
    ['media_console_set_image_limit', { p_image_limit: 9, p_revision: 0, p_request_id }],
    ['media_console_tasks', {}],
    ['media_console_usage', { p_from: '2026-12-01T00:00:00Z', p_to: '2026-12-02T00:00:00Z', p_timezone: 'UTC' }]
  ])
    await assert.rejects(rpc(db, name, args), { code: '42501' }, name);
}

test('后台运营函数以当前登录的管理员身份读写用户、积分和操作记录', async t => {
  const db = await supabaseProject();
  const directory = await mkdtemp(join(tmpdir(), 'aiao-media-console-'));
  try {
    await apply(db, (await buildProductionBundle(join(directory, 'bootstrap.sql'))).sql);
    const owner = await seedAdmin(db);
    const member = await seedAdmin(db, { admin: false });
    for (const [user, email] of [
      [owner, 'Owner@example.test'],
      [member, 'member@example.test']
    ])
      await db.query("UPDATE auth.users SET email=$2, created_at='2026-01-02T03:04:05Z' WHERE id=$1", [
        user.userId,
        email
      ]);
    const refused = () => assertConsoleRefused(db, member.userId);

    await t.test('匿名、服务端密钥和普通账号都被拒绝，什么也没写进去', async () => {
      for (const role of ['anon', 'service_role']) {
        await db.exec(`RESET ROLE; SET ROLE ${role}`);
        await refused();
        await assert.rejects(rpc(db, 'media_console_account'), { code: '42501' }, role);
      }
      await actAs(db, member.userId);
      await refused();
      await db.exec('RESET ROLE');
      const written = await db.query(
        `SELECT (SELECT count(*) FROM public.media_accounts)::int AS accounts,
           (SELECT count(*) FROM public.media_credit_ledger)::int AS entries,
           (SELECT count(*) FROM public.media_admin_audit)::int AS audit`
      );
      assert.deepEqual(written.rows, [{ accounts: 0, entries: 0, audit: 0 }]);
    });

    await actAs(db, owner.userId);
    await t.test('按邮箱或账号标识查找并分页，返回页面需要的全部字段', async () => {
      const all = await rpc(db, 'media_console_users', { p_query: '', p_page: 1, p_limit: 25 });
      assert.deepEqual(
        all.users.map(user => user.id),
        [member.userId, owner.userId]
      );
      assert.deepEqual({ ...all, users: undefined }, { users: undefined, page: 1, perPage: 25, total: 2 });
      assert.deepEqual(all.users[0], {
        id: member.userId,
        email: 'member@example.test',
        createdAt: all.users[0].createdAt,
        lastSignInAt: null,
        bannedUntil: null,
        disabled: false,
        revision: 0,
        authState: 'unchanged',
        displayName: null,
        admin: false,
        balance: 0,
        reserved: 0,
        available: 0
      });
      assert.equal(all.users[1].admin, true);
      assert.equal(Date.parse(all.users[0].createdAt), Date.parse('2026-01-02T03:04:05Z'));
      const page = await rpc(db, 'media_console_users', { p_query: '', p_page: 2, p_limit: 1 });
      assert.deepEqual([page.users.map(user => user.id), page.total], [[owner.userId], 2]);
      for (const query of [' owner@EXAMPLE ', owner.userId.slice(0, 13).toUpperCase()]) {
        const found = await rpc(db, 'media_console_users', { p_query: query, p_page: 1, p_limit: 25 });
        assert.deepEqual(
          found.users.map(user => user.id),
          [owner.userId],
          query
        );
      }
      for (const args of [
        { p_query: '', p_page: 0, p_limit: 25 },
        { p_query: '', p_page: 1, p_limit: 101 },
        { p_query: 'x'.repeat(255), p_page: 1, p_limit: 25 },
        { p_query: null, p_page: 1, p_limit: 25 },
        { p_status: 'banned' },
        { p_status: '' },
        { p_candidates: null }
      ])
        await assert.rejects(rpc(db, 'media_console_users', args), { code: '22023' }, JSON.stringify(args));
      // 单独部署没有平台权限，谁都能加为成员
      assert.deepEqual(await rpc(db, 'media_console_users', { p_candidates: true }), all);
    });

    await t.test('身份只给当前登录账号自己的；没有角色的账号角色为空，停用的账号进不来', async () => {
      const account = await rpc(db, 'media_console_account');
      assert.deepEqual(account, {
        userId: owner.userId,
        email: 'Owner@example.test',
        createdAt: account.createdAt,
        lastSignInAt: null,
        role: 'admin',
        workbench: false,
        capabilities: false
      });
      const as = async (userId, setup = '') => {
        await db.exec('RESET ROLE');
        if (setup) await db.exec(setup);
        await actAs(db, userId);
        return rpc(db, 'media_console_account');
      };
      assert.deepEqual(await as(member.userId), {
        userId: member.userId,
        email: 'member@example.test',
        createdAt: account.createdAt,
        lastSignInAt: null,
        role: null,
        workbench: false,
        capabilities: false
      });

      // 工作台启用后角色由它的安装命令换成读成员表的版本；这里只看两处接得上，看完换回 034 的那一版
      const active = await as(
        member.userId,
        `INSERT INTO media_private.workbench
           (team_id, app_id, name, bootstrap_key, initial_admin_id, environment, schema_version, manifest)
           VALUES ('team', 'media', '工作台', 'bootstrap-key-0001', '${owner.userId}', 'test', 1, '{}');
         CREATE OR REPLACE FUNCTION media_private.console_role() RETURNS text LANGUAGE sql STABLE AS $$ SELECT 'editor' $$;`
      );
      assert.deepEqual([active.role, active.workbench], ['editor', true]);
      await refused();
      await db.exec('RESET ROLE; DELETE FROM media_private.workbench');
      const foundation = 'infra/supabase/migrations/034-workbench-foundation.sql';
      await apply(db, await readFile(resolve(application, foundation), 'utf8'));
      assert.equal((await as(member.userId)).role, null);

      await db.exec('RESET ROLE; BEGIN');
      await assert.rejects(
        as(member.userId, `INSERT INTO public.media_accounts(user_id, disabled) VALUES ('${member.userId}', true)`),
        { code: '42501' }
      );
      await db.exec('ROLLBACK');
      await actAs(db, owner.userId);
    });

    await t.test('用户列表带名称和余额，按媒体访问筛选，邮箱相同时次序也不变', async () => {
      await db.exec('RESET ROLE; BEGIN');
      const twins = [crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()].sort();
      for (const id of twins.toReversed())
        await db.query("INSERT INTO auth.users(id, email) VALUES ($1, 'twin@example.test')", [id]);
      await db.query("INSERT INTO public.media_profiles VALUES ($1, '小满', 1, now())", [member.userId]);
      await db.query('INSERT INTO public.media_credit_accounts(user_id, balance, reserved) VALUES ($1, 9, 4)', [
        member.userId
      ]);
      await db.query('INSERT INTO public.media_accounts(user_id, disabled) VALUES ($1, true)', [twins[1]]);
      await actAs(db, owner.userId);
      const [listed] = (await rpc(db, 'media_console_users', { p_query: 'member' })).users;
      assert.deepEqual(
        [listed.displayName, listed.balance, listed.reserved, listed.available, listed.admin],
        ['小满', 9, 4, 5, false]
      );
      const ids = async args => (await rpc(db, 'media_console_users', args)).users.map(user => user.id);
      const pages = [];
      for (const p_page of [1, 2, 3, 4]) pages.push(...(await ids({ p_query: 'twin', p_page, p_limit: 1 })));
      assert.deepEqual(pages, twins);
      assert.deepEqual(await ids({ p_status: 'disabled' }), [twins[1]]);
      const active = await rpc(db, 'media_console_users', { p_query: 'twin', p_status: 'active', p_limit: 1 });
      assert.deepEqual([active.users[0].id, active.total, active.perPage], [twins[0], 2, 1]);
      await db.exec('ROLLBACK');
      await actAs(db, owner.userId);
    });

    await t.test('停用和启用只改媒体访问，不改登录限制；同一请求重放只生效一次', async () => {
      const args = { p_target: member.userId, p_revision: 0, p_disabled: true, p_request_id: crypto.randomUUID() };
      const disabled = await rpc(db, 'media_console_set_account', args);
      assert.equal(disabled.scope, 'media');
      assert.deepEqual(
        [disabled.account.disabled, disabled.account.revision, disabled.account.auth_state],
        [true, 1, 'unchanged']
      );
      assert.deepEqual(await rpc(db, 'media_console_set_account', args), disabled);
      await assert.rejects(rpc(db, 'media_console_set_account', { ...args, p_request_id: crypto.randomUUID() }), {
        code: 'PT409'
      });
      const { users } = await rpc(db, 'media_console_users', { p_query: 'member', p_page: 1, p_limit: 25 });
      assert.deepEqual([users[0].disabled, users[0].revision, users[0].authState], [true, 1, 'unchanged']);
      await actAs(db, member.userId);
      assert.equal((await db.query('SELECT media_private.account_enabled() AS enabled')).rows[0].enabled, false);

      // 旧后台在账号服务里设过的登录限制不归这里管：不改它的状态，并在列表里返回，页面才能标明
      await db.exec('RESET ROLE');
      await db.query("UPDATE public.media_accounts SET auth_state='applied' WHERE user_id=$1", [member.userId]);
      await db.query("UPDATE auth.users SET banned_until='2126-01-01T00:00:00Z' WHERE id=$1", [member.userId]);
      await actAs(db, owner.userId);
      const enabled = await rpc(db, 'media_console_set_account', {
        p_target: member.userId,
        p_revision: 1,
        p_disabled: false,
        p_request_id: crypto.randomUUID()
      });
      assert.deepEqual([enabled.account.disabled, enabled.account.auth_state], [false, 'applied']);
      const [listed] = (await rpc(db, 'media_console_users', { p_query: 'member', p_page: 1, p_limit: 25 })).users;
      assert.deepEqual([listed.disabled, Date.parse(listed.bannedUntil)], [false, Date.parse('2126-01-01T00:00:00Z')]);
      await db.exec('RESET ROLE');
      assert.deepEqual((await db.query('SELECT disabled, revision::int, auth_state FROM public.media_accounts')).rows, [
        { disabled: false, revision: 2, auth_state: 'applied' }
      ]);
      await actAs(db, owner.userId);
    });

    await t.test('停用原因写进操作记录，不混进账号；重放时原因不同就报冲突', async () => {
      const args = {
        p_target: member.userId,
        p_revision: 2,
        p_disabled: true,
        p_request_id: crypto.randomUUID(),
        p_reason: ' 多次违规 '
      };
      for (const p_reason of ['   ', '长'.repeat(501)])
        await assert.rejects(rpc(db, 'media_console_set_account', { ...args, p_reason }), { code: '22023' });
      const disabled = await rpc(db, 'media_console_set_account', args);
      assert.deepEqual([disabled.account.disabled, 'reason' in disabled.account], [true, false]);
      assert.deepEqual(await rpc(db, 'media_console_set_account', args), disabled);
      for (const p_reason of ['别的原因', null])
        await assert.rejects(rpc(db, 'media_console_set_account', { ...args, p_reason }), { code: 'PT409' });
      const [entry] = (await rpc(db, 'media_console_audit')).entries;
      assert.deepEqual(
        [entry.action, entry.target_id, entry.after_data.reason, 'reason' in entry.before_data],
        ['account-state', member.userId, '多次违规', false]
      );
    });

    await t.test('不能停用自己或别的管理员，先收回授权才行；不存在的账号不能操作', async () => {
      const args = { p_target: owner.userId, p_revision: 0, p_disabled: true, p_request_id: crypto.randomUUID() };
      await assert.rejects(rpc(db, 'media_console_set_account', args), { code: '23514' });
      const peer = await seedAdmin(db);
      await actAs(db, owner.userId);
      const peerArgs = { ...args, p_target: peer.userId };
      await assert.rejects(rpc(db, 'media_console_set_account', peerArgs), { code: '23514' });
      await assert.rejects(rpc(db, 'media_console_set_account', args), { code: '23514' });
      await db.exec('RESET ROLE');
      await db.query('UPDATE public.media_admin_memberships SET enabled=false WHERE user_id=$1', [peer.userId]);
      await actAs(db, owner.userId);
      const disabled = await rpc(db, 'media_console_set_account', peerArgs);
      assert.equal(disabled.account.disabled, true);
      // 停用成功之后又重新授权，同一个请求重放仍返回当时的结果
      await db.exec('RESET ROLE');
      await db.query('UPDATE public.media_admin_memberships SET enabled=true WHERE user_id=$1', [peer.userId]);
      await actAs(db, owner.userId);
      assert.deepEqual(await rpc(db, 'media_console_set_account', peerArgs), disabled);
      await db.exec('RESET ROLE');
      await db.query('DELETE FROM public.media_admin_memberships WHERE user_id=$1', [peer.userId]);
      await actAs(db, owner.userId);
      const missing = { ...args, p_target: crypto.randomUUID() };
      await assert.rejects(rpc(db, 'media_console_set_account', missing), { code: 'PT404' });
      await assert.rejects(rpc(db, 'media_console_credit_read', { p_target: missing.p_target, p_before: null }), {
        code: 'PT404'
      });
    });

    await t.test('增减任意账号的积分，按流水编号往前翻页', async () => {
      const read = (p_target, p_before = null) => rpc(db, 'media_console_credit_read', { p_target, p_before });
      assert.deepEqual(await read(member.userId), { account: { balance: 0, reserved: 0, available: 0 }, entries: [] });
      const adjust = (p_delta, p_request_id = crypto.randomUUID()) =>
        rpc(db, 'media_console_credit_adjust', { p_target: member.userId, p_delta, p_reason: '发放', p_request_id });
      const request = crypto.randomUUID();
      const { entry } = await adjust(1, request);
      assert.deepEqual([entry.actor_id, entry.user_id, entry.balance_after], [owner.userId, member.userId, 1]);
      assert.deepEqual((await adjust(1, request)).entry, entry);
      for (let index = 1; index <= 50; index++) await adjust(1);
      const recent = await read(member.userId);
      assert.deepEqual([recent.account.balance, recent.entries.length], [51, 50]);
      const older = await read(member.userId, recent.entries.at(-1).id);
      assert.deepEqual(older.entries, [entry]);
      await assert.rejects(adjust(-52), { code: 'PT402' });
      assert.equal((await read(member.userId)).account.balance, 51);

      // 传了页码才带总数和人员，没有页码时还是旧形状
      assert.deepEqual(Object.keys(recent).sort(), ['account', 'entries']);
      const paged = args => rpc(db, 'media_console_credit_read', { p_target: member.userId, ...args });
      const second = await paged({ p_page: 2, p_limit: 50 });
      assert.deepEqual(second, {
        account: recent.account,
        entries: [entry],
        page: 2,
        perPage: 50,
        total: 51,
        people: {
          [owner.userId]: { email: 'Owner@example.test', displayName: null },
          [member.userId]: { email: 'member@example.test', displayName: null }
        }
      });
      assert.deepEqual((await paged({ p_page: 1 })).entries, recent.entries);
      const ids = recent.entries.map(row => row.id);
      assert.deepEqual(
        ids,
        ids.toSorted((left, right) => right - left)
      );
      assert.deepEqual((await paged({ p_page: 3 })).entries, []);
      for (const args of [
        { p_page: 0 },
        { p_page: 1_000_001 },
        { p_page: 1, p_limit: 0 },
        { p_page: 1, p_limit: 101 },
        { p_page: 1, p_limit: null },
        { p_target: null }
      ])
        await assert.rejects(paged(args), { code: '22023' }, JSON.stringify(args));
    });

    await t.test('操作记录按类型、人员和时间筛选；人员只列还在的账号，运维命令和已删除的账号只有标识', async () => {
      await db.exec('RESET ROLE; BEGIN; DELETE FROM public.media_admin_audit');
      const [command, deleted] = ['00000000-0000-0000-0000-000000000000', crypto.randomUUID()];
      await db.query("INSERT INTO public.media_profiles VALUES ($1, '站长', 1, now())", [owner.userId]);
      for (const [day, actor, action, target] of [
        [1, owner.userId, 'credits-adjust', member.userId],
        [2, command, 'trusted-membership', owner.userId],
        [3, deleted, 'content-publish', 'template:首页-海报'],
        [4, owner.userId, 'account-state', deleted],
        [5, owner.userId, 'account-state', member.userId]
      ])
        await db.query(
          `INSERT INTO public.media_admin_audit(actor_id, action, target_id, request_id, created_at)
           VALUES ($1,$2,$3,gen_random_uuid(),$4)`,
          [actor, action, target, `2026-12-0${day}T00:00:00Z`]
        );
      await actAs(db, owner.userId);
      const read = args => rpc(db, 'media_console_audit', { p_page: 1, ...args });
      const days = async args => (await read(args)).entries.map(row => Number(row.created_at.slice(8, 10)));

      const all = await read({});
      assert.deepEqual(
        { ...all, entries: undefined },
        {
          entries: undefined,
          page: 1,
          perPage: 50,
          total: 5,
          people: {
            [owner.userId]: { email: 'Owner@example.test', displayName: '站长' },
            [member.userId]: { email: 'member@example.test', displayName: null }
          }
        }
      );
      assert.deepEqual((await rpc(db, 'media_console_audit')).entries, all.entries);
      assert.deepEqual(await days({}), [5, 4, 3, 2, 1]);
      const second = await read({ p_page: 2, p_limit: 2 });
      assert.deepEqual([second.entries.length, second.total, second.perPage], [2, 5, 2]);
      assert.deepEqual(await days({ p_page: 2, p_limit: 2 }), [3, 2]);
      assert.deepEqual(await days({ p_page: 9 }), []);
      for (const [args, expected] of [
        [{ p_action: 'account-state' }, [5, 4]],
        [{ p_action: 'no-such-action' }, []],
        [{ p_query: ' MEMBER@example ' }, [5, 1]],
        [{ p_query: 'owner@' }, [5, 4, 2, 1]],
        [{ p_query: deleted.slice(0, 18).toUpperCase() }, [4, 3]],
        [{ p_query: command }, [2]],
        [{ p_query: '首页' }, [3]],
        [{ p_query: '%' }, []],
        [{ p_from: '2026-12-02T00:00:00Z', p_to: '2026-12-04T00:00:00Z' }, [3, 2]],
        [{ p_action: 'account-state', p_query: 'member', p_from: '2026-12-05T00:00:00Z' }, [5]]
      ])
        assert.deepEqual(await days(args), expected, JSON.stringify(args));
      // 不传页码时筛选照样生效，只是不带总数和人员
      assert.deepEqual(Object.keys(await rpc(db, 'media_console_audit', { p_action: 'account-state' })), ['entries']);
      await db.exec('ROLLBACK');
      await actAs(db, owner.userId);
      for (const args of [
        { p_page: 0 },
        { p_limit: 101 },
        { p_limit: null },
        { p_action: '' },
        { p_action: 'Account State' },
        { p_action: 'x'.repeat(65) },
        { p_query: null },
        { p_query: 'x'.repeat(255) },
        { p_from: '2026-12-02T00:00:00Z', p_to: '2026-12-02T00:00:00Z' }
      ])
        await assert.rejects(read(args), { code: '22023' }, JSON.stringify(args));
    });

    await t.test('操作记录按时间倒序，最多 100 条；回滚查询只认本人的回滚', async () => {
      const { entries } = await rpc(db, 'media_console_audit');
      assert.deepEqual(
        [entries.length, entries[0].action, entries.at(-1).action],
        [55, 'credits-adjust', 'account-state']
      );
      const [own, foreign, applied] = [crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()];
      await db.exec('RESET ROLE');
      for (const [actor, action, target] of [
        [owner.userId, 'config-commit-rollback', own],
        [member.userId, 'config-commit-rollback', foreign],
        [owner.userId, 'config-commit-apply', applied]
      ])
        await db.query(
          'INSERT INTO public.media_admin_audit(actor_id, action, target_id, request_id) VALUES ($1,$2,$3,$4)',
          [actor, action, target, crypto.randomUUID()]
        );
      for (let index = 0; index < 100; index++)
        await db.query(
          "INSERT INTO public.media_admin_audit(actor_id, action, target_id, request_id) VALUES ($1,'x','x',$2)",
          [owner.userId, crypto.randomUUID()]
        );
      await actAs(db, owner.userId);
      assert.equal((await rpc(db, 'media_console_audit')).entries.length, 100);
      assert.deepEqual(await rpc(db, 'media_console_rollbacks', { p_ids: [own, foreign, applied] }), [own]);
      for (const p_ids of [[], null, Array.from({ length: 101 }, () => crypto.randomUUID())])
        await assert.rejects(rpc(db, 'media_console_rollbacks', { p_ids }), { code: '22023' });
    });

    await t.test('撤销管理员后立即失去全部运营入口，身份还在，角色变空', async () => {
      await db.exec('RESET ROLE');
      await db.query('UPDATE public.media_admin_memberships SET enabled=false WHERE user_id=$1', [owner.userId]);
      await actAs(db, owner.userId);
      await refused();
      const account = await rpc(db, 'media_console_account');
      assert.deepEqual([account.userId, account.role], [owner.userId, null]);
    });
  } finally {
    await db.close();
    await rm(directory, { recursive: true, force: true });
  }
});

/** 一行预占，创建时间和去向由用例指定；扣费的同时记一条流水，两边的数字才能互相核对。 */
async function seedTask(db, userId, { at, state = 'charged', cost = 1, usage = [null, null, null], id }) {
  const task = id ?? crypto.randomUUID();
  await db.query(
    `INSERT INTO public.media_credit_reservations
       (task_id, user_id, cost, fingerprint, token_hash, state, created_at, operation, model_id, model_label)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
    [task, userId, cost, 'f'.repeat(64), 'e'.repeat(64), state, at, ...usage]
  );
  if (state === 'charged')
    await db.query(
      `INSERT INTO public.media_credit_ledger(user_id, actor_id, delta, balance_after, reason, source, request_id)
       VALUES ($1::uuid,$1::uuid,$2,0,'生成','generation',$3)`,
      [userId, -cost, task]
    );
  return task;
}
const spent = async db =>
  (await db.query("SELECT -sum(delta)::int AS spent FROM public.media_credit_ledger WHERE source='generation'")).rows[0]
    .spent;

test('任务列表和用量汇总：筛选、翻页、按时区分天，合计与积分流水一致，不带任何摘要', async t => {
  const db = await supabaseProject();
  const directory = await mkdtemp(join(tmpdir(), 'aiao-media-task-ledger-'));
  try {
    await apply(db, (await buildProductionBundle(join(directory, 'bootstrap.sql'))).sql);
    const owner = await seedAdmin(db);
    const member = await seedAdmin(db, { admin: false });
    await db.query("UPDATE auth.users SET email='Owner@example.test' WHERE id=$1", [owner.userId]);
    await db.query("UPDATE auth.users SET email='member@example.test' WHERE id=$1", [member.userId]);
    const image = ['text-to-image', 'image-a', '图片 A'];
    const speech = ['text-to-speech', 'voice-a', '配音 A'];
    // 纽约 2026-11-01 02:00 从夏令时回到标准时间，这一天有 25 小时；2026-03-08 只有 23 小时
    const tasks = [];
    for (const [who, task] of [
      [member, { at: '2026-11-01T03:59:59Z', cost: 2, usage: image }], // 纽约 10-31 23:59（-4）
      [member, { at: '2026-11-01T04:00:00Z', cost: 3, usage: image }], // 纽约 11-01 00:00（-4）
      [member, { at: '2026-11-02T04:59:59Z', cost: 5, usage: ['text-to-image', 'image-a', '图片 A2'] }], // 11-01 23:59（-5）
      [member, { at: '2026-11-02T05:00:00Z', cost: 7, usage: speech }], // 纽约 11-02 00:00（-5）
      [owner, { at: '2026-11-02T06:00:00Z', cost: 11, state: 'released', usage: speech }],
      [owner, { at: '2026-11-02T07:00:00Z', cost: 13, state: 'reserved', usage: speech }],
      [member, { at: '2026-11-02T08:00:00Z', cost: 17 }],
      [owner, { at: '2026-03-08T04:59:59Z', cost: 19, usage: image }], // 纽约 03-07 23:59（-5）
      [owner, { at: '2026-03-09T03:59:59Z', cost: 23, usage: image }] // 纽约 03-08 23:59（-4）
    ])
      tasks.push(await seedTask(db, who.userId, task));
    const total = await spent(db);
    await actAs(db, owner.userId);
    const list = args => rpc(db, 'media_console_tasks', args);
    const ids = async args => (await list(args)).tasks.map(task => tasks.indexOf(task.id));

    await t.test('按创建时间倒序翻页，返回页面需要的全部字段', async () => {
      const all = await list({});
      assert.deepEqual([all.page, all.perPage, all.total], [1, 50, 9]);
      assert.deepEqual(await ids({}), [6, 5, 4, 3, 2, 1, 0, 8, 7]);
      assert.deepEqual(await ids({ p_page: 2, p_limit: 4 }), [2, 1, 0, 8]);
      assert.equal((await list({ p_page: 2, p_limit: 4 })).total, 9);
      assert.deepEqual(await ids({ p_page: 4, p_limit: 4 }), []);
      const row = all.tasks[3];
      assert.deepEqual(row, {
        id: tasks[3],
        userId: member.userId,
        email: 'member@example.test',
        operation: 'text-to-speech',
        modelId: 'voice-a',
        modelLabel: '配音 A',
        state: 'charged',
        credits: 7,
        createdAt: row.createdAt,
        endedAt: row.endedAt
      });
      assert.equal(Date.parse(row.createdAt), Date.parse('2026-11-02T05:00:00Z'));
      assert.ok(Date.parse(row.endedAt));
      assert.equal(all.tasks[1].endedAt, null);
      const old = all.tasks[0];
      assert.deepEqual([old.operation, old.modelId, old.modelLabel], [null, null, null]);
    });

    await t.test('创建时间相同时按任务标识排，翻页不重不漏', async () => {
      await db.exec('RESET ROLE; BEGIN');
      const same = Array.from({ length: 5 }, () => crypto.randomUUID());
      for (const id of same)
        await seedTask(db, member.userId, { id, at: '2026-12-01T00:00:00Z', state: 'released', usage: image });
      await actAs(db, owner.userId);
      const seen = [];
      for (const p_page of [1, 2, 3])
        seen.push(...(await list({ p_from: '2026-12-01T00:00:00Z', p_page, p_limit: 2 })).tasks.map(task => task.id));
      assert.deepEqual(seen, same.toSorted());
      await db.exec('ROLLBACK');
      await actAs(db, owner.userId);
    });

    await t.test('按时间、能力、模型、状态和人员筛选，时间左闭右开', async () => {
      for (const [args, expected] of [
        [{ p_from: '2026-11-01T04:00:00Z', p_to: '2026-11-02T05:00:00Z' }, [2, 1]],
        [{ p_operation: 'text-to-speech' }, [5, 4, 3]],
        [{ p_model: 'image-a', p_query: 'MEMBER@' }, [2, 1, 0]],
        [{ p_state: 'released' }, [4]],
        [{ p_state: 'reserved' }, [5]],
        [{ p_query: ` ${owner.userId.slice(0, 18).toUpperCase()} ` }, [5, 4, 8, 7]],
        [{ p_query: tasks[6].toUpperCase() }, [6]],
        [{ p_query: '%' }, []]
      ])
        assert.deepEqual(await ids(args), expected, JSON.stringify(args));
    });

    await t.test('夏令时切换的那两天按当地日历归天，合计等于积分流水', async () => {
      const usage = args =>
        rpc(db, 'media_console_usage', {
          p_from: '2026-10-31T04:00:00Z',
          p_to: '2026-11-03T05:00:00Z',
          p_timezone: 'America/New_York',
          ...args
        });
      const { rows, totals } = await usage({});
      const speechRow = { operation: 'text-to-speech', modelId: 'voice-a', modelLabel: '配音 A' };
      const imageRow = { operation: 'text-to-image', modelId: 'image-a' };
      const charged = (count, credits) => ({
        tasks: count,
        charged: count,
        released: 0,
        reserved: 0,
        credits,
        reservedCredits: 0
      });
      assert.deepEqual(rows, [
        { day: '2026-11-02', operation: null, modelId: null, modelLabel: null, ...charged(1, 17) },
        {
          day: '2026-11-02',
          ...speechRow,
          tasks: 3,
          charged: 1,
          released: 1,
          reserved: 1,
          credits: 7,
          reservedCredits: 13
        },
        // 同一天里模型改过名：按模型标识合成一行，名称取最近一次的
        { day: '2026-11-01', ...imageRow, modelLabel: '图片 A2', ...charged(2, 8) },
        { day: '2026-10-31', ...imageRow, modelLabel: '图片 A', ...charged(1, 2) }
      ]);
      assert.deepEqual(totals, { tasks: 7, charged: 5, released: 1, reserved: 1, credits: 34, reservedCredits: 13 });

      const spring = await usage({ p_from: '2026-03-07T05:00:00Z', p_to: '2026-03-09T04:00:00Z' });
      assert.deepEqual(
        spring.rows.map(row => [row.day, row.credits]),
        [
          ['2026-03-08', 23],
          ['2026-03-07', 19]
        ]
      );
      assert.equal(totals.credits + spring.totals.credits, total);

      // 同一批任务换个时区就归到别的天，合计不变
      const shanghai = await usage({ p_timezone: 'Asia/Shanghai' });
      assert.deepEqual([...new Set(shanghai.rows.map(row => row.day))], ['2026-11-02', '2026-11-01']);
      assert.deepEqual(shanghai.totals, totals);

      const filtered = await usage({ p_operation: 'text-to-image', p_query: 'member' });
      assert.deepEqual([filtered.rows.length, filtered.totals.credits], [2, 10]);
      assert.deepEqual(await usage({ p_query: 'nobody' }), {
        rows: [],
        totals: { tasks: 0, charged: 0, released: 0, reserved: 0, credits: 0, reservedCredits: 0 }
      });
      for (const value of [rows, spring, shanghai, await list({})])
        assert.doesNotMatch(JSON.stringify(value), /fingerprint|token|f{64}|e{64}/i);
    });

    await t.test('范围最多 93 个当地日历日，跨过 25 小时的那天也算', async () => {
      const usage = (p_from, p_to, p_timezone) => rpc(db, 'media_console_usage', { p_from, p_to, p_timezone });
      // 纽约 2026-09-01 到 2026-12-03 正好 93 天，绝对时长多一小时
      await usage('2026-09-01T04:00:00Z', '2026-12-03T05:00:00Z', 'America/New_York');
      for (const args of [
        ['2026-09-01T04:00:00Z', '2026-12-04T05:00:00Z', 'America/New_York'],
        ['2026-09-01T04:00:00Z', '2026-12-03T05:00:00Z', 'UTC'],
        ['2026-11-02T00:00:00Z', '2026-11-02T00:00:00Z', 'UTC'],
        ['-infinity', '2026-11-02T00:00:00Z', 'UTC'],
        [null, '2026-11-02T00:00:00Z', 'UTC'],
        ['2026-11-01T00:00:00Z', null, 'UTC'],
        // 认不出的时区，以及 PostgreSQL 会按相反方向理解的写法
        ['2026-11-01T00:00:00Z', '2026-11-02T00:00:00Z', 'Mars/Olympus'],
        ['2026-11-01T00:00:00Z', '2026-11-02T00:00:00Z', 'UTC+8'],
        ['2026-11-01T00:00:00Z', '2026-11-02T00:00:00Z', '+08:00'],
        ['2026-11-01T00:00:00Z', '2026-11-02T00:00:00Z', ''],
        ['2026-11-01T00:00:00Z', '2026-11-02T00:00:00Z', null]
      ])
        await assert.rejects(usage(...args), { code: '22023' }, JSON.stringify(args));
      await usage('2026-11-01T00:00:00Z', '2026-11-02T00:00:00Z', 'Etc/GMT-8');
      for (const args of [
        { p_page: 0 },
        { p_page: null },
        { p_limit: 101 },
        { p_limit: null },
        { p_query: null },
        { p_query: 'x'.repeat(255) },
        { p_model: 'x'.repeat(129) },
        { p_state: 'failed' },
        { p_operation: 'text-to-text' },
        { p_from: '2026-11-02T00:00:00Z', p_to: '2026-11-01T00:00:00Z' }
      ])
        await assert.rejects(list(args), { code: '22023' }, JSON.stringify(args));
    });

    await t.test('翻页沿创建时间的索引取，不排序也不读完全表', async () => {
      await db.exec('RESET ROLE');
      await db.exec(`
        INSERT INTO public.media_credit_reservations(task_id, user_id, cost, fingerprint, token_hash, state, created_at)
          SELECT gen_random_uuid(), '${member.userId}', 1, repeat('f', 64), repeat('e', 64), 'released',
            '2025-01-01T00:00:00Z'::timestamptz + n * interval '1 minute' FROM generate_series(1, 20000) n;
        ANALYZE public.media_credit_reservations; ANALYZE auth.users;
      `);
      const explained = await db.query(`
        EXPLAIN (ANALYZE, BUFFERS OFF, TIMING OFF, FORMAT JSON)
        SELECT * FROM media_private.console_task_rows(NULL, NULL, NULL, NULL, NULL, '') r
        ORDER BY r.created_at DESC, r.id LIMIT 50 OFFSET 50`);
      const nodes = [];
      const visit = node => {
        nodes.push(node);
        node.Plans?.forEach(visit);
      };
      visit(explained.rows[0]['QUERY PLAN'][0].Plan);
      const scan = nodes.find(node => node['Relation Name'] === 'media_credit_reservations');
      assert.equal(scan['Index Name'], 'media_credit_reservations_created', JSON.stringify(nodes));
      assert.ok(scan['Actual Rows'] <= 200, `读了 ${scan['Actual Rows']} 行`);
      assert.ok(!nodes.some(node => node['Node Type'] === 'Sort'));

      // 上面看的是展开后的查询，这里确认真正的入口函数也走了同一个索引
      const scans = async () =>
        (
          await db.query(
            `SELECT pg_stat_get_xact_numscans('public.media_credit_reservations_created'::regclass)::int AS n`
          )
        ).rows[0].n;
      await db.exec('BEGIN');
      const before = await scans();
      await db.query("SELECT set_config('request.jwt.claim.sub', $1, true)", [owner.userId]);
      // 同一连接上连着调几次：PL/pgSQL 可能换成通用计划，换了也要走索引
      for (let round = 1; round <= 8; round++) {
        const page = await rpc(db, 'media_console_tasks', { p_page: 2, p_limit: 50 });
        assert.deepEqual([page.tasks.length, page.total], [50, 20009]);
        assert.ok((await scans()) >= before + round, `第 ${round} 次`);
      }
      await db.exec('ROLLBACK');
    });
  } finally {
    await db.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('036 的能力类型与接口契约一致：约束和筛选两处都不能漏', async () => {
  const sql = await readFile(resolve(application, 'infra/supabase/migrations/036-task-ledger.sql'), 'utf8');
  const lists = [...sql.matchAll(/operation (?:NOT )?IN\s*\(([^)]+)\)/g)].map(match =>
    match[1].split(',').map(value => value.trim().replaceAll("'", ''))
  );
  assert.deepEqual(lists, [[...generationOperations], [...generationOperations]]);
});

test('升级前的任务没有能力和模型就如实留空；已扣费的以流水时间为结束时间，重放升级包不改', async () => {
  const db = await historicalProject(35);
  try {
    const { userId } = await seedAdmin(db);
    await db.query("UPDATE auth.users SET email='old@example.test' WHERE id=$1", [userId]);
    await db.query('INSERT INTO public.media_credit_accounts(user_id, balance) VALUES ($1, 10)', [userId]);
    const [charged, released, reserved] = [crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()];
    for (const task of [charged, released, reserved])
      await db.query('SELECT public.media_reserve_credits($1,$2,2,$3,$4)', [
        userId,
        task,
        'f'.repeat(64),
        'e'.repeat(64)
      ]);
    await db.query('SELECT public.media_settle_credits($1, true)', [charged]);
    await db.query('SELECT public.media_settle_credits($1, false)', [released]);
    await db.query("UPDATE public.media_credit_ledger SET created_at='2026-10-01T00:00:00Z' WHERE request_id=$1", [
      charged
    ]);
    await upgradeToLatest(db, 35);

    const list = async () => {
      await actAs(db, userId);
      const { tasks } = await rpc(db, 'media_console_tasks');
      await db.exec('RESET ROLE');
      return Object.fromEntries(tasks.map(task => [task.id, task]));
    };
    const before = await list();
    assert.deepEqual(
      Object.values(before).map(task => [task.operation, task.modelId, task.modelLabel, task.credits]),
      Array(3).fill([null, null, null, 2])
    );
    assert.equal(Date.parse(before[charged].endedAt), Date.parse('2026-10-01T00:00:00Z'));
    assert.deepEqual([before[released].endedAt, before[reserved].endedAt], [null, null]);

    // 升级前接的任务由升级后的 API 结算
    await db.query('SELECT public.media_settle_credits($1, true)', [reserved]);
    const after = await list();
    assert.equal(after[reserved].state, 'charged');
    assert.ok(after[reserved].endedAt);
    assert.deepEqual(after[charged], before[charged]);
  } finally {
    await db.close();
  }
});

/** 后台函数的签名。同名两份时 PostgREST 按参数名选不出来，会回 PGRST203。 */
const consoleSignatures = async db =>
  (
    await db.query(`
      SELECT p.proname AS name, pg_get_function_identity_arguments(p.oid) AS args, p.pronargdefaults AS defaults,
        ARRAY(SELECT r FROM unnest(ARRAY['anon','authenticated','service_role']) r
          WHERE has_function_privilege(r, p.oid, 'EXECUTE')) AS roles
      FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace
        AND (p.proname LIKE 'media\\_console\\_%' OR p.proname LIKE 'media\\_sso\\_admin\\_%')
      ORDER BY p.proname, p.oid`)
  ).rows;

/** 同名只有一份、只授权给登录账号；旧页面用的参数名都还在，多出来的参数都能省略。 */
function assertConsoleSignatures(signatures, prefix, legacy) {
  const own = signatures.filter(row => row.name.startsWith(prefix));
  assert.deepEqual(
    own.map(row => row.name),
    [...new Set(own.map(row => row.name))],
    '同名函数只能有一份'
  );
  for (const { name, roles } of own) assert.deepEqual(roles, ['authenticated'], name);
  for (const [suffix, args] of Object.entries(legacy)) {
    const row = own.find(value => value.name === prefix + suffix);
    assert.ok(row, prefix + suffix);
    const names = row.args ? row.args.split(', ').map(arg => arg.split(' ')[0]) : [];
    assert.deepEqual(names.slice(0, args.length), args, row.name);
    assert.ok(names.length - args.length <= row.defaults, `${row.name} 的新参数要有默认值`);
  }
}
const legacyConsoleArguments = {
  users: ['p_query', 'p_page', 'p_limit'],
  account: [],
  set_account: ['p_target', 'p_revision', 'p_disabled', 'p_request_id'],
  credit_read: ['p_target', 'p_before'],
  credit_adjust: ['p_target', 'p_delta', 'p_reason', 'p_request_id'],
  audit: []
};

test('后台函数没有重载，升级库和新装库的签名与授权一致，旧页面的参数照样能调', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'aiao-media-console-signatures-'));
  const fresh = await supabaseProject();
  const upgraded = await historicalProject(33);
  try {
    await apply(fresh, (await buildProductionBundle(join(directory, 'bootstrap.sql'))).sql);
    await upgradeToLatest(upgraded, 33);
    const signatures = await consoleSignatures(fresh);
    assertConsoleSignatures(signatures, 'media_console_', legacyConsoleArguments);
    assert.deepEqual(await consoleSignatures(upgraded), signatures);

    // 本地迁移每次从头重放：032 会把旧签名建回来，035 要再删一次
    for (const file of ['032-console-functions.sql', '035-console-operations.sql'])
      await apply(upgraded, await readFile(resolve(application, 'infra/supabase/migrations', file), 'utf8'));
    assert.deepEqual(await consoleSignatures(upgraded), signatures);

    const { userId } = await seedAdmin(upgraded);
    const { userId: p_target } = await seedAdmin(upgraded, { admin: false });
    await actAs(upgraded, userId);
    const users = await rpc(upgraded, 'media_console_users', { p_query: '', p_page: 1, p_limit: 25 });
    assert.equal(users.total, 2);
    assert.deepEqual(Object.keys(await rpc(upgraded, 'media_console_credit_read', { p_target, p_before: null })), [
      'account',
      'entries'
    ]);
    const p_request_id = crypto.randomUUID();
    const state = { p_target, p_revision: 0, p_disabled: true, p_request_id };
    assert.equal((await rpc(upgraded, 'media_console_set_account', state)).account.disabled, true);
    assert.deepEqual(Object.keys(await rpc(upgraded, 'media_console_audit')), ['entries']);
  } finally {
    await fresh.close();
    await upgraded.close();
    await rm(directory, { recursive: true, force: true });
  }
});

/** 联合部署里给账号授权的办法，由平台那边决定。 */
const platformAdmin = {
  async seed(db, actions = ['use', 'admin']) {
    const account = await seedAdmin(db, { admin: false });
    await joinTenant(db, account.userId);
    for (const action of actions) await grant(db, account.userId, action);
    return account;
  },
  revoke: (db, userId) => revoke(db, userId, 'admin')
};

/** 当前版本加上联合部署的 SQL，账号库由几个应用共用；返回给账号授权的办法。 */
async function jointProject() {
  const db = await supabaseProject();
  const directory = await mkdtemp(join(tmpdir(), 'aiao-media-sso-sql-'));
  try {
    await recordBroadcasts(db);
    await apply(db, (await buildProductionBundle(join(directory, 'bootstrap.sql'))).sql);
    await db.exec(platformSchema);
    const sql = await mediaSso();
    await apply(db, sql);
    await apply(db, sql);
    await useClaims(db);
    return { db, sql, ...platformAdmin };
  } catch (error) {
    await db.close();
    throw error;
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

/** 联合部署的几种账号：两名管理员（peer 只有管理权限）、用户、没开通 Media 的同事、别的应用的账号。 */
async function seedOrganization(db) {
  const people = {
    owner: await platformAdmin.seed(db),
    peer: await platformAdmin.seed(db, ['admin']),
    member: await platformAdmin.seed(db, ['use']),
    colleague: await platformAdmin.seed(db, []),
    outsider: await seedAdmin(db, { admin: false })
  };
  for (const [name, { userId }] of Object.entries(people)) {
    await db.query('UPDATE auth.users SET email = $2 WHERE id = $1', [userId, `${name}@example.test`]);
    await db.query('INSERT INTO public.media_profiles VALUES ($1, $2, 1, now())', [userId, `名称 ${name}`]);
  }
  return people;
}
const denied = { code: '42501' };
const missing = { code: 'PT404', message: 'Account not found' };

test('联合部署的 SQL 装在当前版本上：账号之间照样隔离', async () => {
  const { db, ...admin } = await jointProject();
  try {
    await assertAccountIsolation(db, admin);
  } finally {
    await db.close();
  }
});

const signInRestricted =
  "EXISTS (SELECT 1 FROM pg_policy p WHERE p.polrelid = c.oid AND p.polname = 'media_sso_session' AND NOT p.polpermissive)";
const publicTables = async (db, condition) =>
  (
    await db.query(`SELECT c.relname AS name FROM pg_class c
      WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r', 'p') AND ${condition} ORDER BY 1`)
  ).rows.map(row => row.name);
/** 登录限制加在哪些表上：媒体带行级权限的表一张不漏，别人的表一张不加。 */
async function assertSignInRestriction(db, foreign = []) {
  // 公开内容谁都能读，不限定账号
  const open = ['media_public_content', ...foreign];
  const secured = await publicTables(db, 'c.relrowsecurity');
  for (const name of open) assert.ok(secured.includes(name), name);
  assert.deepEqual(
    await publicTables(db, signInRestricted),
    secured.filter(name => !open.includes(name))
  );
  // 没开行级权限的，策略加了也不起作用：同步登记表不给客户端任何权限，tenants 是平台的替身
  assert.deepEqual(await publicTables(db, 'NOT c.relrowsecurity'), ['rx_sync_entity', 'tenants']);
}

/** 同一个库里别的应用的表，名字和媒体的像，登录以后都能读写。 */
const foreignTables = ['media_orders', 'rx_notes'];
const createForeignTables = (db, names = foreignTables) =>
  db.exec(
    names
      .map(
        name => `CREATE TABLE public.${name} (id int); ALTER TABLE public.${name} ENABLE ROW LEVEL SECURITY;
          GRANT ALL ON public.${name} TO authenticated;
          CREATE POLICY shop_members ON public.${name} FOR ALL TO authenticated USING (true) WITH CHECK (true);`
      )
      .join('\n')
  );
/** 以前的 media-sso.sql 按名字的前缀加限制，这里执行它当时的那一段。 */
async function restrictByPrefix(db) {
  const original = await readFile(resolve(import.meta.dirname, 'fixtures/media-sso-schema-30.sql'), 'utf8');
  await db.exec(/^DO \$\$\nDECLARE rel record;[\s\S]*?^END \$\$;/m.exec(original)[0]);
}

test('联合部署的登录限制：媒体带行级权限的表一张不漏，别的应用读不到', async () => {
  const { db, sql, ...admin } = await jointProject();
  try {
    await assertSignInRestriction(db);
    // 行级权限被关掉时策略不起作用，宁可停下
    await db.exec('ALTER TABLE public.media_profiles DISABLE ROW LEVEL SECURITY');
    await assert.rejects(apply(db, sql), /Row level security is off on public\.media_profiles/);
    await db.exec('ALTER TABLE public.media_profiles ENABLE ROW LEVEL SECURITY');
    const member = await admin.seed(db, ['use']);
    await actAs(db, member.userId);
    const visible = async () =>
      Promise.all(
        ['media_workspaces', 'rx_branch', 'rx_backend'].map(
          async name => (await db.query(`SELECT * FROM public.${name}`)).rows.length
        )
      );
    assert.deepEqual(await visible(), [1, 1, 1]);
    await useClaims(db, foreignTokens.别的应用);
    assert.deepEqual(await visible(), [0, 0, 0]);
  } finally {
    await db.close();
  }
});

test('联合部署不限制别的应用的表：名字像的不加，以前误加的去掉，别人自己建的策略不动', async () => {
  const { db, sql, ...admin } = await jointProject();
  try {
    const member = await admin.seed(db, ['use']);
    await db.exec('RESET ROLE');
    await createForeignTables(db);
    const useForeignTables = async () => {
      await useClaims(db, foreignTokens.别的应用);
      await actAs(db, member.userId);
      try {
        for (const name of foreignTables) {
          await db.exec(`INSERT INTO public.${name} VALUES (1)`);
          assert.ok((await db.query(`SELECT * FROM public.${name}`)).rows.length > 0, name);
        }
      } finally {
        await db.exec('RESET ROLE');
      }
    };
    await apply(db, sql);
    await assertSignInRestriction(db, foreignTables);
    await useForeignTables();

    // 装过以前的版本，再装新的
    await restrictByPrefix(db);
    await assert.rejects(useForeignTables(), denied);
    await createForeignTables(db, ['media_reviews', 'orders']);
    await db.exec(`
      CREATE POLICY media_sso_session ON public.media_reviews AS RESTRICTIVE FOR ALL TO authenticated USING (id < 10);
      CREATE POLICY media_sso_session ON public.orders AS RESTRICTIVE FOR ALL TO authenticated
        USING ((SELECT media_private.account_enabled())) WITH CHECK ((SELECT media_private.account_enabled()));
    `);
    const warnings = [];
    for (let attempt = 0; attempt < 2; attempt++) {
      await db.exec(sql, {
        onNotice: notice => notice.severity === 'WARNING' && warnings.push(notice.message)
      });
      await useForeignTables();
      const kept = await publicTables(db, signInRestricted);
      assert.deepEqual(
        [...foreignTables, 'media_reviews', 'orders'].filter(name => kept.includes(name)),
        ['media_reviews', 'orders']
      );
    }
    // 像是旧版加的、写法又不一样，说出来由人判断
    assert.equal(warnings.length, 2);
    for (const warning of warnings)
      assert.match(warning, /media_sso_session on media_reviews was not created by this file/);
  } finally {
    await db.close();
  }
});

test('联合部署的变更频道：媒体账号只能进自己的，别的应用进不了；名字只是开头相同的频道不管', async () => {
  const { db, ...admin } = await jointProject();
  try {
    const member = await admin.seed(db, ['use']);
    const own = ['rx:changes', 'rx:changes:bucket:public', `rx:changes:bucket:user:${member.userId}`];
    const shop = ['rx:changes-shop', 'shop:orders'];
    await db.exec(
      `RESET ROLE; CREATE POLICY shop_receive ON realtime.messages FOR SELECT TO authenticated USING (true);`
    );
    await db.query(`INSERT INTO realtime.messages SELECT 'broadcast', unnest($1::text[])`, [
      [...own, ...shop, `rx:changes:bucket:user:${crypto.randomUUID()}`, 'rx:changes:other']
    ]);
    const topics = async () =>
      (await db.query('SELECT topic FROM realtime.messages')).rows.map(row => row.topic).toSorted();
    await actAs(db, member.userId);
    assert.deepEqual(await topics(), [...own, ...shop].toSorted());
    await useClaims(db, foreignTokens.别的应用);
    assert.deepEqual(await topics(), shop);
  } finally {
    await db.close();
  }
});

test('联合部署的后台函数：平台管理员都能用，只看得到、也只动得了本组织有媒体权限的账号', async t => {
  const { db } = await jointProject();
  try {
    const { owner, peer, member, colleague, outsider } = await seedOrganization(db);
    const nobody = crypto.randomUUID();
    const emails = async args => (await rpc(db, 'media_console_users', args)).users.map(user => user.email);

    await t.test('不是管理员的成员，和从中央、别的应用、别的组织来的令牌都被拒绝；收回权限立即生效', async () => {
      const refused = async (user, name) => {
        await actAs(db, user);
        await assertConsoleRefused(db, member.userId);
        for (const identity of ['media_console_account', 'media_console_identity'])
          await assert.rejects(rpc(db, identity), denied, `${name} ${identity}`);
      };
      await refused(member.userId, '成员');
      await refused(outsider.userId, '别的应用的账号');
      for (const [name, token] of Object.entries(foreignTokens)) {
        await useClaims(db, token);
        await refused(owner.userId, name);
      }
      await useClaims(db);
      await db.exec('RESET ROLE');
      await revoke(db, owner.userId, 'admin');
      await refused(owner.userId, '收回权限');
      await db.exec('RESET ROLE');
      await grant(db, owner.userId, 'admin');
      await actAs(db, owner.userId);
      const account = await rpc(db, 'media_console_account');
      assert.deepEqual([account.userId, account.role, account.workbench], [owner.userId, 'admin', false]);
    });

    await t.test('用户列表有只能管理的和只能用的，没有别人；可选为成员的只有能管理的', async () => {
      await db.exec(`RESET ROLE; UPDATE auth.users SET banned_until = now() + interval '1 day'`);
      await actAs(db, peer.userId);
      const { users, total } = await rpc(db, 'media_console_users');
      assert.equal(total, 3);
      assert.deepEqual(
        users.map(user => [user.email, user.admin, user.bannedUntil]),
        // 登录限制归中央的账号服务管，这里不显示
        [
          ['member@example.test', false, null],
          ['owner@example.test', true, null],
          ['peer@example.test', true, null]
        ]
      );
      const candidates = ['owner@example.test', 'peer@example.test'];
      assert.deepEqual(await emails({ p_candidates: true }), candidates);
      assert.deepEqual(await emails({ p_candidates: true, p_query: 'MEMBER@' }), []);
      assert.deepEqual(await emails({ p_candidates: false }), ['member@example.test', ...candidates]);
      for (const query of ['colleague@', 'outsider@', outsider.userId])
        assert.deepEqual(await emails({ p_query: query }), [], query);
      await db.exec('RESET ROLE; UPDATE auth.users SET banned_until = NULL');
    });

    await t.test('组织外的账号和没开通 Media 的同事，与不存在的账号回答相同，什么也没写进去', async () => {
      await actAs(db, owner.userId);
      for (const p_target of [outsider.userId, colleague.userId, nobody]) {
        const p_request_id = crypto.randomUUID();
        for (const [name, args] of [
          ['media_console_set_account', { p_target, p_revision: 0, p_disabled: true, p_request_id }],
          ['media_console_credit_read', { p_target, p_page: 1 }],
          ['media_console_credit_adjust', { p_target, p_delta: 5, p_reason: '补偿', p_request_id }]
        ])
          await assert.rejects(rpc(db, name, args), missing, name);
      }
      await db.exec('RESET ROLE');
      for (const table of ['media_accounts', 'media_credit_ledger', 'media_admin_audit'])
        assert.deepEqual((await db.query(`SELECT * FROM public.${table}`)).rows, [], table);
    });

    await t.test('自己和有管理权限的停用不了，收回权限以后可以', async () => {
      await actAs(db, owner.userId);
      const disable = p_target =>
        rpc(db, 'media_console_set_account', {
          p_target,
          p_revision: 0,
          p_disabled: true,
          p_request_id: crypto.randomUUID()
        });
      for (const { userId } of [owner, peer]) await assert.rejects(disable(userId), { code: '23514' });
      assert.equal((await disable(member.userId)).account.disabled, true);
      await db.exec('RESET ROLE');
      await revoke(db, peer.userId, 'admin');
      await grant(db, peer.userId, 'use');
      await actAs(db, owner.userId);
      assert.equal((await disable(peer.userId)).account.disabled, true);
    });

    await t.test('操作记录、积分流水和任务里别人的账号只有标识，也不能按邮箱试出来', async () => {
      await db.exec('RESET ROLE; DELETE FROM public.media_admin_audit');
      for (const [actor, target] of [
        [owner, member],
        [outsider, colleague]
      ]) {
        await db.query(
          `INSERT INTO public.media_admin_audit(actor_id, action, target_id, request_id)
           VALUES ($1, 'account-state', $2::text, gen_random_uuid())`,
          [actor.userId, target.userId]
        );
        await seedTask(db, actor.userId, { at: '2026-12-01T01:00:00Z' });
      }
      // 当时是别的应用的账号给调的
      await db.query(
        `INSERT INTO public.media_credit_ledger(user_id, actor_id, delta, balance_after, reason, source, request_id)
         VALUES ($1, $2, 5, 5, '发放', 'admin', gen_random_uuid())`,
        [member.userId, outsider.userId]
      );
      await actAs(db, owner.userId);
      const audit = await rpc(db, 'media_console_audit', { p_page: 1 });
      assert.equal(audit.total, 2);
      assert.deepEqual(Object.keys(audit.people).sort(), [owner.userId, member.userId].sort());
      const credits = await rpc(db, 'media_console_credit_read', { p_target: member.userId, p_page: 1 });
      assert.deepEqual(Object.keys(credits.people), [member.userId]);
      const tasks = await rpc(db, 'media_console_tasks');
      assert.deepEqual(Object.fromEntries(tasks.tasks.map(task => [task.userId, task.email])), {
        [owner.userId]: 'owner@example.test',
        [outsider.userId]: null
      });
      const range = { p_from: '2026-12-01T00:00:00Z', p_to: '2026-12-02T00:00:00Z', p_timezone: 'UTC' };
      for (const [p_query, count] of [
        ['owner@', 1],
        ['outsider@', 0],
        ['colleague@', 0],
        [outsider.userId, 1]
      ]) {
        assert.equal((await rpc(db, 'media_console_audit', { p_page: 1, p_query })).total, count, p_query);
        assert.equal((await rpc(db, 'media_console_tasks', { p_query })).total, count, p_query);
        assert.equal((await rpc(db, 'media_console_usage', { ...range, p_query })).totals.tasks, count, p_query);
      }
      for (const [name, args] of [
        ['media_console_audit', { p_page: 1 }],
        ['media_console_tasks', {}],
        ['media_console_usage', range]
      ])
        assert.doesNotMatch(
          JSON.stringify(await rpc(db, name, args)),
          /outsider@|colleague@|名称 (?:outsider|colleague)/
        );
    });
  } finally {
    await db.close();
  }
});

test('联合部署升级迁移之后漏跑 media-sso.sql：列表是空的，进不了后台，谁也操作不到', async () => {
  const { db, sql } = await jointProject();
  try {
    const { owner, member } = await seedOrganization(db);
    await seedTask(db, member.userId, { at: '2026-12-01T01:00:00Z' });
    for (const path of productionSources.filter(path => /\/03[1-8]-/.test(path)))
      await apply(db, await readFile(resolve(application, path), 'utf8'));
    await actAs(db, owner.userId);
    for (const name of ['media_console_account', 'media_console_identity'])
      await assert.rejects(rpc(db, name), denied, name);
    for (const p_candidates of [false, true])
      assert.deepEqual((await rpc(db, 'media_console_users', { p_candidates })).users, []);
    const tasks = await rpc(db, 'media_console_tasks');
    assert.deepEqual(
      tasks.tasks.map(task => [task.userId, task.email]),
      [[member.userId, null]]
    );
    for (const p_target of [owner.userId, member.userId])
      await assert.rejects(rpc(db, 'media_console_credit_read', { p_target }), missing);
    // 旧后台用的那一组由 media-sso.sql 自己限定范围，不受影响
    assert.equal((await rpc(db, 'media_sso_admin_users')).total, 2);

    await db.exec('RESET ROLE');
    await apply(db, sql);
    assertConsoleSignatures(await consoleSignatures(db), 'media_sso_admin_', legacyConsoleArguments);
    await actAs(db, owner.userId);
    assert.equal((await rpc(db, 'media_console_users')).total, 3);
    assert.equal((await rpc(db, 'media_console_identity')).userId, owner.userId);
  } finally {
    await db.close();
  }
});

/** 停在某个 schema 的联合部署库。 */
async function historicalJointProject(version) {
  const db = await historicalProject(version);
  await db.exec(platformSchema);
  await apply(db, version === schemaVersion ? await mediaSso() : await historicalMediaSso(version));
  await useClaims(db);
  return db;
}
/** 产品的函数、权限和版本标记，用来确认失败的升级什么都没留下。 */
const productState = async db =>
  JSON.stringify(
    (
      await db.query(`
        SELECT p.oid::regprocedure::text AS name, md5(p.prosrc) AS body, p.proacl::text AS acl FROM pg_proc p
          WHERE p.pronamespace IN ('public'::regnamespace, 'media_private'::regnamespace)
        UNION ALL
        SELECT c.oid::regclass::text, obj_description('media_private'::regnamespace, 'pg_namespace'), c.relacl::text FROM pg_class c
          WHERE c.relnamespace IN ('public'::regnamespace, 'media_private'::regnamespace) AND c.relkind IN ('r', 'v', 'i')
        ORDER BY 1`)
    ).rows
  );
/** 收回再授权会改变权限列表里的先后，内容相同就算相同。 */
const objects = async db =>
  JSON.parse(await productState(db)).map(row => ({ ...row, acl: row.acl?.slice(1, -1).split(',').sort() }));
const statementsOf = sql =>
  withoutComments(sql.replace(/(\$\w*\$)[\s\S]*?\1/g, '').replace(/'(?:[^']|'')*'/g, "''"))
    .split(';')
    .map(statement => statement.trim())
    .filter(Boolean);

/** 0.0.33 的客户端推一批修改时发的请求。patch 是设备写的列，新建时是整行。 */
function clientPush(clientId, userId, changes, { entity = 'MediaSyncRecord', table = 'media_sync_records' } = {}) {
  const now = '2026-12-31T08:00:00.000Z';
  const group = type => {
    const data = changes
      .filter(change => change.type === type)
      .map(({ id, patch }) => ({
        id,
        ...patch,
        updatedBy: userId,
        ...(type === 'INSERT' ? { createdBy: userId } : {})
      }));
    return data.length ? [{ table, schema: 'public', data }] : [];
  };
  return {
    p_upserts: group('INSERT'),
    p_updates: group('UPDATE'),
    p_deletes: [],
    p_changes: changes.map(({ localId, type, id, patch, inversePatch = null }) => ({
      namespace: 'public',
      entity,
      entityId: id,
      type,
      branchId: 'main',
      patch,
      inversePatch,
      clientId,
      localId,
      transactionId: null,
      schema: 'public',
      table,
      createdAt: now,
      updatedAt: now
    })),
    p_skip_sync: true,
    p_receipts: true
  };
}

/** 以某个账号从头拉一遍变更日志，按次序落到空的设备上，返回设备得到的记录。 */
async function freshDevice(db, userId, entity) {
  await actAs(db, userId);
  const { rows } = await db.query(
    `SELECT type, "entityId", patch FROM public.rx_pull_changes(0, 1000, 'public', $1, 'main')`,
    [entity]
  );
  const device = new Map();
  for (const { type, entityId, patch } of rows)
    if (type === 'DELETE') device.delete(entityId);
    else device.set(entityId, { ...device.get(entityId), ...patch });
  return [...device.values()].sort((left, right) => left.id.localeCompare(right.id));
}
/** 这个账号在业务表里读得到的记录。 */
async function serverRows(db, userId, table) {
  await actAs(db, userId);
  return (await db.query(`SELECT to_jsonb(t.*) AS row FROM public.${table} t ORDER BY id::text`)).rows.map(
    ({ row }) => row
  );
}
/** 时间的写法不同（日志写成 UTC 毫秒带 Z），按时刻比。 */
const sameInstant = row =>
  Object.fromEntries(
    Object.entries(row).map(([key, value]) => [
      key,
      /^(createdAt|updatedAt|deletedAt)$/.test(key) && value ? Date.parse(value) : value
    ])
  );

const upgradeKinds = [
  [
    '独立部署',
    async version => ({ db: await historicalProject(version), admin: membershipAdmin }),
    async () => (await productionUpgrade('rx-change-log')).sql
  ],
  [
    '联合部署',
    async version => ({ db: await historicalJointProject(version), admin: platformAdmin }),
    async () => bindVariables((await buildJointUpgrade()).sql)
  ]
];
for (const [kind, open, upgradeSql] of upgradeKinds)
  test(`${kind}的生产库（schema 40）带着数据升到平台 SQL 0.1.0：数据不变，旧客户端没推的照样收，重跑一遍什么都不变`, async () => {
    const { db, admin } = await open(40);
    const [first, second, third] = [1, 2, 3].map(n => `00000000-0000-4000-8000-00000000000${n}`);
    const push = async (userId, payload) => {
      await actAs(db, userId);
      return rpc(db, 'rx_mutations', payload);
    };
    const revised = (id, localId, revision, text) => ({
      localId,
      type: 'UPDATE',
      id,
      patch: { payload: draftPayload(text), revision, baseRevision: revision - 1 },
      inversePatch: { revision: revision - 1, baseRevision: Math.max(0, revision - 2) }
    });
    try {
      await recordBroadcasts(db);
      const owner = await admin.seed(db);
      const peer = await admin.seed(db);
      const created = (id, localId, sourceId, { workspaceId }) => ({
        localId,
        type: 'INSERT',
        id,
        patch: {
          workspaceId,
          sourceId,
          kind: 'draft',
          payload: draftPayload('第一稿'),
          revision: 1,
          baseRevision: 0,
          deleted: false
        }
      });
      // 直接写的、设备推的、改过几次的，都有
      await actAs(db, owner.userId);
      await db.query(
        `INSERT INTO public.media_sync_records (id, "workspaceId", "sourceId", kind, payload) VALUES ($1, $2, 'direct', 'draft', $3)`,
        [first, owner.workspaceId, draftPayload('直接写的')]
      );
      await push(owner.userId, clientPush('device-a', owner.userId, [created(second, 1, 'pushed', owner)]));
      await push(owner.userId, clientPush('device-a', owner.userId, [revised(second, 2, 2, '第二稿')]));
      await push(peer.userId, clientPush('device-b', peer.userId, [created(crypto.randomUUID(), 1, 'peer', peer)]));
      const template = (await db.query('SELECT gen_random_uuid()::text AS id')).rows[0].id;
      await actAs(db, owner.userId);
      for (const [id, key] of [
        [template, 'kept'],
        [third, 'removed']
      ])
        await db.query(
          `INSERT INTO public.media_prompt_templates (id, "workspaceId", key, title, prompt, image, "createdBy", "updatedBy")
           VALUES ($1, $2, $3, '首页', '生成海报', '/prompt-art/a.svg', $4::text, $4::text)`,
          [id, owner.workspaceId, key, owner.userId]
        );
      await db.query(`UPDATE public.media_prompt_templates SET title = '新首页' WHERE id = $1`, [template]);
      await db.query('DELETE FROM public.media_prompt_templates WHERE id = $1', [third]);
      // 升级之前服务端已经收下、设备没等到答复的一次推送；和一直没推上去的一批
      const unanswered = clientPush('device-a', owner.userId, [revised(second, 3, 3, '第三稿')]);
      assert.equal((await push(owner.userId, unanswered)).entity_results[0].status, 'applied');
      const added = '00000000-0000-4000-8000-000000000009';
      const pending = clientPush('device-a', owner.userId, [
        revised(first, 4, 2, '离线改的'),
        created(added, 5, 'offline', owner)
      ]);

      const tables = [
        'media_sync_records',
        'media_prompt_templates',
        'media_provider_policies',
        'media_platform_models'
      ];
      const everything = async () => {
        await db.exec('RESET ROLE');
        const rows = async table =>
          (await db.query(`SELECT to_jsonb(t.*) AS row FROM public.${table} t ORDER BY id::text`)).rows;
        return JSON.stringify(
          await Promise.all(
            [...tables, 'rx_change_history', 'rx_backend'].map(name =>
              name === 'rx_backend' ? rpc(db, 'rx_backend_id') : rows(name)
            )
          )
        );
      };
      const log = async table =>
        (await db.query(`SELECT to_jsonb(t.*) - 'columnTimes' AS row FROM public.${table} t ORDER BY id`)).rows;
      const before = await everything();
      const oldLog = await log('rx_change');
      const sent = (await db.query('SELECT count(*)::int AS count FROM realtime.sent')).rows[0].count;

      const sql = await upgradeSql();
      const run = async () => {
        const notices = [];
        await db.exec('RESET ROLE');
        try {
          await db.exec(sql, { onNotice: notice => notices.push(notice) });
        } catch (error) {
          await db.exec('ROLLBACK');
          throw error;
        }
        return notices.map(({ severity, message }) => `${severity}: ${message}`);
      };
      const lines = await run();
      assert.equal(await schemaComment(db), `aiao-media schema ${schemaVersion}`);
      // 要人看过才能继续的只有这四张表：只有所有者读得到，日志上有同样的限制。多出别的就要停下来看
      const confirmed = lines.filter(line => line.startsWith('NOTICE: rx: confirmed before the change log is rebuilt'));
      assert.equal(confirmed.length, 1);
      assert.deepEqual(
        confirmed[0]
          .split('\n')
          .slice(1)
          .map(line => /^ {2}public\.(\w+): its read policies /.exec(line)?.[1]),
        tables.toSorted()
      );
      assert.deepEqual(
        lines.filter(line => !line.startsWith('NOTICE')),
        []
      );

      // 业务数据、变更历史和远端身份都没动，旧日志原样留底，客户端读不到；重做不发通知
      assert.equal(await everything(), before);
      assert.deepEqual(await log('rx_change_before_rebuild'), oldLog);
      assert.equal((await db.query('SELECT count(*)::int AS count FROM realtime.sent')).rows[0].count, sent);
      for (const role of ['anon', 'authenticated'])
        for (const table of ['rx_change_before_rebuild', 'rx_change_pending', 'rx_push_receipt', 'rx_push_client'])
          assert.equal(
            (
              await db.query(
                `SELECT has_any_column_privilege($1, 'public.${table}', 'SELECT, INSERT, UPDATE') AS open`,
                [role]
              )
            ).rows[0].open,
            false,
            `${role} ${table}`
          );
      const protocol = await rpc(db, 'rx_server_protocol');
      assert.deepEqual([protocol.changeWriter, protocol.pushLog], [1, 1]);

      // 新设备从头拉，得到的就是自己在库里的样子；别人的一条都没有
      for (const { userId } of [owner, peer])
        for (const [entity, table] of [
          ['MediaSyncRecord', 'media_sync_records'],
          ['MediaPromptTemplate', 'media_prompt_templates']
        ])
          assert.deepEqual(
            (await freshDevice(db, userId, entity)).map(sameInstant),
            (await serverRows(db, userId, table)).map(sameInstant),
            entity
          );
      assert.equal((await freshDevice(db, peer.userId, 'MediaSyncRecord')).length, 1);
      assert.equal((await freshDevice(db, peer.userId, 'MediaPromptTemplate')).length, 0);
      // 升级之前没来得及拉到删除的设备，手里还有那一条：重做以后的日志照样告诉它删掉
      const removals = async userId => {
        await actAs(db, userId);
        const { rows } = await db.query(
          `SELECT "entityId" FROM public.rx_pull_changes(0, 1000, 'public', 'MediaPromptTemplate', 'main') WHERE type = 'DELETE'`
        );
        return rows.map(({ entityId }) => entityId);
      };
      assert.deepEqual(await removals(owner.userId), [third]);
      assert.deepEqual(await removals(peer.userId), []);

      // 再跑一遍：日志、留底、业务数据、函数和权限都和刚升完一样
      await db.exec('RESET ROLE');
      const upgraded = async () =>
        JSON.stringify([
          await everything(),
          await log('rx_change'),
          await log('rx_change_before_rebuild'),
          await platformCatalog(db)
        ]);
      const settled = await upgraded();
      const again = await run();
      assert.ok(again.includes('NOTICE: rx: the change log has been rebuilt before, nothing to do'), again.join('\n'));
      assert.equal(await upgraded(), settled);

      // 没等到答复的那次再推一遍：认得出收过，不盖掉后来的修改
      await actAs(db, owner.userId);
      await db.query(
        `UPDATE public.media_sync_records SET payload = $2, "baseRevision" = 3, revision = 4 WHERE id = $1`,
        [second, draftPayload('升级后在另一台设备上改的')]
      );
      const repeated = await push(owner.userId, unanswered);
      assert.equal(repeated.entity_results[0].status, 'applied');
      assert.deepEqual(
        repeated.change_id_mapping.map(({ localId }) => localId),
        [3]
      );
      // 一直没推上去的那批照样收下
      const accepted = await push(owner.userId, pending);
      assert.deepEqual(
        accepted.entity_results.map(({ status }) => status),
        ['applied', 'applied']
      );
      const records = await serverRows(db, owner.userId, 'media_sync_records');
      assert.deepEqual(
        records.map(row => [row.id, row.revision, JSON.parse(row.payload).state.document.content[0].content[0].text]),
        [
          [first, 2, '离线改的'],
          [second, 4, '升级后在另一台设备上改的'],
          [added, 1, '第一稿']
        ]
      );
      assert.deepEqual(
        (await freshDevice(db, owner.userId, 'MediaSyncRecord')).map(sameInstant),
        records.map(sameInstant)
      );
      await db.exec('RESET ROLE');
      await assertAccountIsolation(db, admin);
    } finally {
      await db.close();
    }
  });

/** 手册里拼退回脚本的那几行，照它列的文件拼出来。$OLD 是升级之前的版本，平台 SQL 取冻结的那份；产品的那几份迁移没有变过。 */
async function manualRollback() {
  const manual = await readFile(resolve(application, 'deploy/supabase/platform-services.md'), 'utf8');
  const script = /```bash\n(\{\n {2}echo 'BEGIN;[\s\S]*?> rollback-rx-change-log\.sql)\n```/.exec(manual)[1];
  const files = await Promise.all(
    [...script.matchAll(/"\$(OLD|NEW)\/([^"]+)"/g)].map(([, checkout, path]) =>
      readFile(
        checkout === 'OLD' && path.startsWith('docker/sql/') ?
          resolve(import.meta.dirname, 'fixtures/platform-0.0.33', basename(path))
        : resolve(application, path),
        'utf8'
      )
    )
  );
  assert.equal(files.length, 8);
  const [opening, closing] = [...script.matchAll(/echo (['"])(.*)\1$/gm)].map(match => match[2]);
  return [opening, ...files.map(sql => sql.replace(/^\s*(?:BEGIN|COMMIT);\s*$/gm, '')), closing].join('\n');
}

for (const [kind, open, upgradeSql] of upgradeKinds)
  test(`${kind}照手册退回 0.0.33 的平台 SQL：日志和数据都在，旧函数照常收推送，再升级一次又和业务表一致`, async () => {
    const { db, admin } = await open(40);
    const id = '00000000-0000-4000-8000-000000000001';
    const rollback = await manualRollback();
    try {
      const owner = await admin.seed(db);
      const revise = async (revision, text) => {
        await actAs(db, owner.userId);
        await db.query(
          `UPDATE public.media_sync_records SET payload = $2, "baseRevision" = $3 - 1, revision = $3 WHERE id = $1`,
          [id, draftPayload(text), revision]
        );
      };
      const consistent = async (ignored = []) => {
        const comparable = row =>
          Object.fromEntries(Object.entries(sameInstant(row)).filter(([key]) => !ignored.includes(key)));
        assert.deepEqual(
          (await freshDevice(db, owner.userId, 'MediaSyncRecord')).map(comparable),
          (await serverRows(db, owner.userId, 'media_sync_records')).map(comparable)
        );
      };
      await actAs(db, owner.userId);
      const pushed = (localId, revision, text) =>
        clientPush('device-a', owner.userId, [
          revision === 1 ?
            {
              localId,
              type: 'INSERT',
              id,
              patch: {
                workspaceId: owner.workspaceId,
                sourceId: 'rollback',
                kind: 'draft',
                payload: draftPayload(text),
                revision,
                baseRevision: 0,
                deleted: false
              }
            }
          : {
              localId,
              type: 'UPDATE',
              id,
              patch: { payload: draftPayload(text), revision, baseRevision: revision - 1 }
            }
        ]);
      const push = async payload => {
        await actAs(db, owner.userId);
        return (await rpc(db, 'rx_mutations', payload)).entity_results[0].status;
      };
      assert.equal(await push(pushed(1, 1, '升级前')), 'applied');
      await db.exec('RESET ROLE');
      await apply(db, await upgradeSql());
      const unanswered = pushed(2, 2, '升级后推的');
      assert.equal(await push(unanswered), 'applied');

      await db.exec('RESET ROLE');
      await apply(db, rollback);
      if (kind === '联合部署') {
        // 退回的库是 40，v0.0.2 接不上：手册要求先发布一版 schema 40，不能直接升到 41
        await assert.rejects(apply(db, await historicalMediaSso(37)), /Media SSO requires schema 37/);
        await apply(db, await historicalMediaSso(40));
      }
      assert.equal(await schemaComment(db), 'aiao-media schema 40');
      // 接着要重跑旧版的工作台安装，它和旧版的 upgrade.sql 都先查名字。fixtures 里存的是升级之前最后一版的检查
      await apply(db, await readFile(resolve(import.meta.dirname, 'fixtures/name-guard-schema-40.sql'), 'utf8'));
      assert.equal((await rpc(db, 'rx_server_protocol')).changeWriter, undefined);
      await revise(3, '退回以后改的');
      // 升级之后推过、没等到答复的，旧函数也认得出来
      assert.equal(await push(unanswered), 'applied');
      assert.equal(await push(pushed(3, 4, '退回以后推的')), 'applied');
      // 旧版的日志照设备发来的写，触发器改过的更新时间不在里面
      await consistent(['updatedAt']);

      await db.exec('RESET ROLE');
      await apply(db, await upgradeSql());
      assert.equal((await rpc(db, 'rx_server_protocol')).changeWriter, 1);
      await consistent();
      await revise(5, '再升级以后改的');
      await consistent();
      await db.exec('RESET ROLE');
      await recordBroadcasts(db);
      await assertAccountIsolation(db, admin);
    } finally {
      await db.close();
    }
  });

/** 手册里联合部署退回以后接着执行的那一份。 */
async function manualCustomerRollback() {
  const manual = await readFile(resolve(application, 'deploy/supabase/platform-services.md'), 'utf8');
  const script = /```bash\n(\{\n(?: {2}.*\n)*\} > rollback-public-users\.sql)\n```/.exec(manual)[1];
  const { stdout } = await promisify(execFile)('bash', ['-c', script.replace(/> rollback-public-users\.sql$/, '')], {
    env: { ...process.env, NEW: application }
  });
  return stdout;
}

const customer = 'platform_customer';
/** 授权清单列出的每一项：现在的，或者停在某个 schema 时的。 */
const listedAccess = async version => {
  const path =
    version ?
      resolve(import.meta.dirname, `fixtures/public-user-access-schema-${version}.json`)
    : resolve(application, 'deploy/self-sso-hosted/public-user-access.json');
  return Object.keys(JSON.parse(await readFile(path, 'utf8'))).sort();
};
/** 以普通用户的身份执行，令牌是从媒体登录的。 */
async function asCustomer(db, user, work) {
  await db.query("SELECT set_config('request.jwt.claims', $1, false)", [JSON.stringify(customerClaims({ user }))]);
  await db.query("SELECT set_config('request.jwt.claim.sub', $1, false)", [user]);
  await db.exec(`SET ROLE ${customer}`);
  try {
    return await work();
  } finally {
    await db.exec('RESET ROLE');
    await useClaims(db);
  }
}
/** 打开过媒体、有自己工作区的普通用户。 */
async function seedCustomer(db) {
  const user = crypto.randomUUID();
  await db.query('INSERT INTO auth.users VALUES ($1)', [user]);
  await registerCustomer(db, user);
  const workspace = await asCustomer(db, user, () =>
    rpc(db, 'media_ensure_workspace', { p_request_id: crypto.randomUUID() })
  );
  const revised = (id, localId, revision, text) => ({
    localId,
    type: 'UPDATE',
    id,
    patch: { payload: draftPayload(text), revision, baseRevision: revision - 1 }
  });
  return {
    user,
    workspaceId: workspace.id,
    revised,
    created: (id, localId, text) => ({
      localId,
      type: 'INSERT',
      id,
      patch: {
        workspaceId: workspace.id,
        sourceId: id,
        kind: 'draft',
        payload: draftPayload(text),
        revision: 1,
        baseRevision: 0,
        deleted: false
      }
    }),
    /** 一台设备推一批，返回每条记录的结果。 */
    push: changes =>
      asCustomer(db, user, async () =>
        (await rpc(db, 'rx_mutations', clientPush(`device-${user}`, user, changes))).entity_results.map(
          ({ status }) => status
        )
      ),
    /** 只推主分支：别的分支一律拒绝。 */
    keptToMain: async () => {
      const payload = clientPush(`device-${user}`, user, [revised(crypto.randomUUID(), 99, 2, '别的分支')]);
      const p_changes = payload.p_changes.map(change => ({ ...change, branchId: 'mine' }));
      const sent = { ...payload, p_updates: [], p_changes };
      await assert.rejects(
        asCustomer(db, user, () => rpc(db, 'rx_mutations', sent)),
        { code: '42501', message: 'Only the main branch is synchronized' }
      );
    },
    /** 新设备照用户端的查法从头拉，按次序落下来。 */
    device: () =>
      asCustomer(db, user, async () => {
        const { rows } = await db.query(
          `SELECT type, "entityId", patch FROM public.rx_change
           WHERE id > 0 AND bucket IS NULL AND namespace = 'public' AND entity = 'MediaSyncRecord' AND "branchId" = 'main' ORDER BY id`
        );
        const records = new Map();
        for (const { entityId, patch } of rows) records.set(entityId, { ...records.get(entityId), ...patch });
        return [...records.values()].sort((left, right) => left.id.localeCompare(right.id));
      }),
    records: () =>
      asCustomer(db, user, async () =>
        (await db.query('SELECT to_jsonb(t.*) AS row FROM public.media_sync_records t ORDER BY id::text')).rows.map(
          ({ row }) => row
        )
      )
  };
}
const words = records =>
  records.map(record => [record.revision, JSON.parse(record.payload).state.document.content[0].content[0].text]);
const consistent = async person =>
  assert.deepEqual((await person.device()).map(sameInstant), (await person.records()).map(sameInstant));
/** 除了账号和平台的表，数据库里有没有哪一行提到这个人。 */
async function tracesOf(db, marks) {
  const { rows } = await db.query(
    `SELECT c.oid::regclass::text AS name FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE c.relkind = 'r' AND n.nspname IN ('public', 'media_private', 'storage')`
  );
  const found = [];
  for (const { name } of rows) {
    const held = await db.query(`SELECT to_jsonb(t)::text AS row FROM ${name} t`);
    if (held.rows.some(({ row }) => marks.some(mark => row.includes(mark)))) found.push(name);
  }
  return found.sort();
}

test('联合部署先在 schema 40 接受普通用户，再升到 41、照手册退回、再升上来：数据、日志和授权每一步都对', async () => {
  const db = await historicalJointProject(39);
  const joint = bindVariables((await buildJointUpgrade()).sql);
  const upgrade = async () => {
    await db.exec('RESET ROLE');
    await apply(db, joint);
    assert.equal(await schemaComment(db), `aiao-media schema ${schemaVersion}`);
  };
  try {
    const staff = await platformAdmin.seed(db, ['use']);
    await actAs(db, staff.userId);
    await db.query(
      `INSERT INTO public.media_sync_records ("workspaceId", "sourceId", kind, payload) VALUES ($1, 'staff', 'draft', $2)`,
      [staff.workspaceId, draftPayload('员工的')]
    );
    await db.exec('RESET ROLE');

    // 39 → 40：还在平台 0.0.33 上，登录平台按 schema 40 的清单登记
    await apply(db, (await productionUpgrade('public-users')).sql);
    await apply(db, await historicalMediaSso(40));
    assert.deepEqual(await accessOf(db, customer), await listedAccess(40));
    await openToCustomers(db, ['use']);
    const [ada, ben] = [await seedCustomer(db), await seedCustomer(db)];
    const [first, second, third] = [1, 2, 3].map(n => `00000000-0000-4000-8000-00000000000${n}`);
    assert.deepEqual(await ada.push([ada.created(first, 1, '第一稿'), ada.created(second, 2, '另一份')]), [
      'applied',
      'applied'
    ]);
    await ben.push([ben.created(crypto.randomUUID(), 1, 'ben 的')]);
    // 服务端收下了、设备没等到答复的一次，和离线时一直没推的一批
    const unanswered = [ada.revised(first, 3, 2, '第二稿')];
    assert.deepEqual(await ada.push(unanswered), ['applied']);
    const offline = [ada.revised(second, 4, 2, '离线改的'), ada.created(third, 5, '离线写的')];
    await ada.keptToMain();
    const before = [await ada.records(), await ben.records()];

    // 40 → 41：换成平台 0.1.0，登录平台改按现在的清单登记
    await upgrade();
    assert.deepEqual(await accessOf(db, customer), await listedAccess());
    assert.deepEqual([await ada.records(), await ben.records()], before);
    await ada.keptToMain();
    for (const person of [ada, ben]) await consistent(person);
    assert.deepEqual(words(await ben.device()), [[1, 'ben 的']]);
    assert.equal((await freshDevice(db, staff.userId, 'MediaSyncRecord')).length, 1);
    await db.exec('RESET ROLE');
    await asCustomer(db, ada.user, () =>
      db.query(`UPDATE public.media_sync_records SET payload = $2, "baseRevision" = 2, revision = 3 WHERE id = $1`, [
        first,
        draftPayload('在另一台设备上改的')
      ])
    );
    assert.deepEqual(await ada.push(unanswered), ['applied']);
    assert.deepEqual(await ada.push(offline), ['applied', 'applied']);
    const settled = [
      [3, '在另一台设备上改的'],
      [2, '离线改的'],
      [1, '离线写的']
    ];
    assert.deepEqual(words(await ada.records()), settled);
    await consistent(ada);

    // 再执行一遍什么都不变
    const catalog = async () => [await platformCatalog(db), await accessOf(db, customer), await ada.device()];
    const upgraded = await catalog();
    await upgrade();
    assert.deepEqual(await catalog(), upgraded);

    // 照手册退回：授权回到 schema 40 的清单，多出来的一条规则只让本人认出自己推过的
    const unansweredLater = [ada.revised(third, 6, 2, '升级以后推的')];
    assert.deepEqual(await ada.push(unansweredLater), ['applied']);
    await apply(db, await manualRollback());
    await apply(db, await historicalMediaSso(40));
    await apply(db, await manualCustomerRollback());
    const receipts = `${customer} policy rx_change_read_own_void on public.rx_change`;
    assert.deepEqual(await accessOf(db, customer), [...(await listedAccess(40)), receipts].sort());
    await ada.keptToMain();
    await asCustomer(db, ada.user, () =>
      db.query(`UPDATE public.media_sync_records SET payload = $2, "baseRevision" = 2, revision = 3 WHERE id = $1`, [
        third,
        draftPayload('退回以后改的')
      ])
    );
    settled[2] = [3, '退回以后改的'];
    for (const [when, sent] of Object.entries({ 升级以前: unanswered, 升级以后: unansweredLater }))
      assert.deepEqual(await ada.push(sent), ['applied'], `${when}推过的认得出来`);
    assert.deepEqual(words(await ada.records()), settled, '推过的不会再写一遍');
    assert.deepEqual(await ada.push([ada.revised(second, 7, 3, '退回以后推的')]), ['applied']);
    settled[1] = [3, '退回以后推的'];
    assert.deepEqual(words(await ada.device()), settled);
    assert.deepEqual(words(await ben.device()), [[1, 'ben 的']]);
    const visible = person =>
      asCustomer(
        db,
        person.user,
        async () =>
          (await db.query(`SELECT count(*)::int AS count FROM public.rx_change WHERE namespace = 'rx:void'`)).rows
      );
    assert.ok((await visible(ada))[0].count > 0);
    assert.deepEqual(
      (await db.query(`SELECT count(*)::int AS count FROM public.rx_change WHERE bucket = $1`, [`rx:void:${ben.user}`]))
        .rows,
      await visible(ben),
      '只看得到自己的'
    );

    // 退回期间注销的，换下来的旧日志、推送回执和设备编号一起清掉
    assert.ok(
      (await tracesOf(db, [ben.user, ben.workspaceId])).some(name => name.startsWith('rx_change_before_rebuild_'))
    );
    await db.query('SELECT media_private.erase_account($1)', [ben.user]);
    assert.deepEqual(await tracesOf(db, [ben.user, ben.workspaceId]), []);

    await upgrade();
    assert.deepEqual(await accessOf(db, customer), await listedAccess());
    await ada.keptToMain();
    assert.deepEqual(words(await ada.records()), settled);
    await consistent(ada);
    assert.deepEqual(await ada.push([ada.revised(first, 8, 4, '再升级以后推的')]), ['applied']);
    await consistent(ada);
    const marks = [ada.user, ada.workspaceId, first, second, third];
    assert.ok((await tracesOf(db, marks)).includes('rx_change_before_rebuild'));
    await db.query('SELECT media_private.erase_account($1)', [ada.user]);
    assert.deepEqual(await tracesOf(db, marks), []);
    assert.equal((await freshDevice(db, staff.userId, 'MediaSyncRecord')).length, 1);
  } finally {
    await db.close();
  }
});

test('联合部署从 schema 39 一次升到 41，普通用户的授权和新装的一样，马上能同步', async () => {
  const [db, fresh] = [await historicalJointProject(39), await historicalJointProject(schemaVersion)];
  try {
    await apply(db, bindVariables((await buildJointUpgrade()).sql));
    for (const installed of [db, fresh]) {
      assert.deepEqual(await accessOf(installed, customer), await listedAccess());
      await openToCustomers(installed, ['use']);
      await recordBroadcasts(installed);
      const person = await seedCustomer(installed);
      const id = crypto.randomUUID();
      assert.deepEqual(await person.push([person.created(id, 1, '第一稿')]), ['applied']);
      assert.deepEqual(await person.push([person.revised(id, 2, 2, '第二稿')]), ['applied']);
      assert.deepEqual(words(await person.device()), [[2, '第二稿']]);
      await consistent(person);
      // 每次推送各通知一次，只进本人自己的频道
      const { rows } = await installed.query('SELECT topic, private FROM realtime.sent ORDER BY id');
      const own = { topic: `rx:changes:bucket:user:${person.user}`, private: true };
      assert.deepEqual(rows, [own, own]);
    }
  } finally {
    await db.close();
    await fresh.close();
  }
});

for (const version of [38, 39, 40])
  test(`schema ${version} 的库升到平台 SQL 0.1.0，表、索引、函数、权限和策略与新装库逐项相同`, async () => {
    const directory = await mkdtemp(join(tmpdir(), 'aiao-media-change-log-'));
    const fresh = await supabaseProject();
    const db = await historicalProject(version);
    try {
      await apply(fresh, (await buildProductionBundle(join(directory, 'bootstrap.sql'))).sql);
      assert.notDeepEqual(await platformCatalog(db), await platformCatalog(fresh));
      await upgradeToLatest(db, version);
      assert.deepEqual(await platformCatalog(db), await platformCatalog(fresh));
    } finally {
      await fresh.close();
      await db.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

test('重做日志以后，历史读不出引用了哪张图的作品仍不能从云端删图；历史清楚的、升级以后推上来的照样能删', async () => {
  const db = await historicalProject(40);
  const image = (jobId, sha256) =>
    JSON.stringify({
      version: 1,
      jobId,
      prompt: '云端删图',
      modelId: 'fixture',
      providerInstanceId: crypto.randomUUID(),
      mimeType: 'image/png',
      width: 1,
      height: 1,
      bytes: 10,
      sha256,
      createdAt: '2026-11-14T00:00:00.000Z'
    });
  try {
    const { userId, workspaceId } = await seedAdmin(db, { admin: false });
    const work = async digit => {
      const [sourceId, sha256] = [crypto.randomUUID(), digit.repeat(64)];
      await actAs(db, userId);
      const record = (
        await db.query(
          `INSERT INTO public.media_sync_records ("workspaceId", "sourceId", kind, payload)
           VALUES ($1, $2, 'work', $3) RETURNING id::text AS id`,
          [workspaceId, sourceId, image(sourceId, sha256)]
        )
      ).rows[0].id;
      await db.exec('RESET ROLE');
      const file = (
        await db.query(
          `INSERT INTO public.media_file_records
             ("workspaceId", "sourceId", version, path, "mimeType", width, height, bytes, sha256, status, "createdBy", "updatedBy")
           VALUES ($1, $2, $3, $4, 'image/png', 1, 1, 10, $3, 'uploaded', $5, $5) RETURNING id`,
          [workspaceId, sourceId, sha256, `${userId}/${workspaceId}/${sourceId}/${sha256}.png`, userId]
        )
      ).rows[0].id;
      return { record, file };
    };
    const review = async ({ file }) => {
      await actAs(db, userId);
      return rpc(db, 'media_preview_image_delete', { p_file_id: file });
    };
    const [unclear, clear] = [await work('a'), await work('b')];
    // 早先的版本写日志不带整行快照
    await db.exec('RESET ROLE');
    await db.query(
      `INSERT INTO public.rx_change (namespace, entity, "entityId", type, "branchId", "snapshotComplete")
       VALUES ('public', 'MediaSyncRecord', $1, 'UPDATE', 'main', false)`,
      [unclear.record]
    );
    assert.equal((await review(unclear)).unknownHistory, 1);
    assert.equal((await review(unclear)).allowed, false);
    assert.equal((await review(clear)).allowed, true);

    await db.exec('RESET ROLE');
    await upgradeToLatest(db, 40);
    assert.equal((await review(unclear)).allowed, false);
    assert.equal((await review(unclear)).retainedReferences, 1);
    assert.equal((await review(clear)).allowed, true);

    // 升级以后的日志由服务端写，设备新建、又推过修改的作品，历史同样读得清楚
    const later = await work('c');
    await actAs(db, userId);
    const { payload } = (await db.query('SELECT payload FROM public.media_sync_records WHERE id = $1', [later.record]))
      .rows[0];
    const { entity_results: results } = await rpc(
      db,
      'rx_mutations',
      clientPush('device-a', userId, [
        {
          localId: 1,
          type: 'UPDATE',
          id: later.record,
          patch: { payload: JSON.stringify({ ...JSON.parse(payload), prompt: '改过的' }), revision: 2, baseRevision: 1 }
        }
      ])
    );
    assert.equal(results[0].status, 'applied');
    assert.equal((await review(later)).unknownHistory, 0);
    assert.equal((await review(later)).allowed, true);
  } finally {
    await db.close();
  }
});

for (const [kind, open, upgradeSql] of upgradeKinds)
  test(`${kind}：设备写过的值只留在日志里，升级不替人丢掉：整个退回，写明是哪一列；点名留日志里的以后填上`, async () => {
    const { db, admin } = await open(40);
    const id = '00000000-0000-4000-8000-000000000001';
    const templates = userId => freshDevice(db, userId, 'MediaPromptTemplate');
    try {
      const owner = await admin.seed(db);
      // 应用先发布、列后来才加：推的时候表里还没有这一列，值只进了日志
      await db.exec('RESET ROLE; ALTER TABLE public.media_prompt_templates DROP COLUMN author');
      const patch = {
        workspaceId: owner.workspaceId,
        key: 'poster',
        title: '海报',
        prompt: '生成海报',
        author: 'Alice',
        tags: [],
        enabled: true,
        revision: 1,
        createdAt: '2026-12-31T08:00:00.000Z',
        updatedAt: '2026-12-31T08:00:00.000Z'
      };
      await actAs(db, owner.userId);
      const pushed = await rpc(
        db,
        'rx_mutations',
        clientPush('device-a', owner.userId, [{ localId: 1, type: 'INSERT', id, patch }], {
          entity: 'MediaPromptTemplate',
          table: 'media_prompt_templates'
        })
      );
      assert.equal(pushed.entity_results[0].status, 'applied');
      await db.exec('RESET ROLE; ALTER TABLE public.media_prompt_templates ADD COLUMN author text');
      assert.deepEqual(
        (await templates(owner.userId)).map(({ author }) => author),
        ['Alice']
      );

      await db.exec('RESET ROLE');
      const [sql, before] = [await upgradeSql(), await productState(db)];
      const lost = 'public.media_prompt_templates.author';
      await assert.rejects(apply(db, sql), error => {
        const [title, ...lines] = error.message.split('\n');
        assert.match(title, /^rx: check these before the change log is rebuilt, nothing was changed$/);
        assert.deepEqual(
          lines.filter(line => !line.includes(': its read policies ')).map(line => line.split(': ')[0].trim()),
          [lost]
        );
        assert.ok(error.hint.includes(`SET rx.change_log_fill = '${lost}'`), error.hint);
        // psql 会把出错的位置印在后面：不能是整份脚本，要看的几行会被冲掉
        assert.equal(error.where.split('\n').length, 1);
        return true;
      });
      assert.equal(await productState(db), before);
      assert.equal(await schemaComment(db), 'aiao-media schema 40');
      assert.equal((await templates(owner.userId))[0].author, 'Alice');

      await db.exec(`RESET ROLE; SET rx.change_log_fill = '${lost}'`);
      await apply(db, sql);
      assert.equal(await schemaComment(db), 'aiao-media schema 41');
      assert.equal((await serverRows(db, owner.userId, 'media_prompt_templates'))[0].author, 'Alice');
      assert.equal((await templates(owner.userId))[0].author, 'Alice');
    } finally {
      await db.close();
    }
  });

test('升级替人确认的只有媒体自己的四张表：多登记了一张表，或日志上少了限制，整个退回；多登记的可以由人确认', async () => {
  const db = await historicalProject(40);
  try {
    const { sql } = await productionUpgrade('rx-change-log');
    const unchanged = async (change, undo, expected) => {
      await db.exec(change);
      const before = await productState(db);
      await assert.rejects(apply(db, sql), { message: expected });
      assert.equal(await productState(db), before);
      assert.equal(await schemaComment(db), 'aiao-media schema 40');
      await db.exec(undo);
    };
    await unchanged(
      `CREATE TABLE public.shop_orders (id uuid PRIMARY KEY); ALTER TABLE public.shop_orders ENABLE ROW LEVEL SECURITY;
       SELECT public.rx_enable_sync_for_table('shop_orders', 'public', 'Order')`,
      `SET rx.change_log_confirmed = 'on'`,
      /^rx: check these before the change log is rebuilt[\s\S]*\n {2}public\.shop_orders: its read policies /
    );
    // 媒体自己的限制没了，人确认过也不放行
    await unchanged(
      'DROP POLICY media_config_changes_scope ON public.rx_change',
      `CREATE POLICY media_config_changes_scope ON public.rx_change AS RESTRICTIVE FOR SELECT TO authenticated USING (
         namespace <> 'public' OR entity NOT IN ('MediaPromptTemplate', 'MediaProviderPolicy', 'MediaPlatformModel')
         OR ("branchId" = 'main' AND public.media_admin_authorized()
           AND media_private.owns_workspace(media_private.change_workspace("afterData", "beforeData"))))`,
      /^变更日志上缺少限制读取范围的策略：media_config_changes_scope。/
    );
    await apply(db, sql);
    assert.equal(await schemaComment(db), 'aiao-media schema 41');
  } finally {
    await db.close();
  }
});

test('联合部署的升级是一个文件、一个事务：先查名字，再按顺序执行全部迁移，media-sso.sql 在最后', async () => {
  const { sql, sources } = await buildJointUpgrade();
  assert.deepEqual(
    sources.map(source => source.relativePath.split('/').at(-1)),
    [
      'name-guard.sql',
      '031-change-owner-scope.sql',
      '032-console-functions.sql',
      '033-rx-record-count.sql',
      '034-workbench-foundation.sql',
      '035-console-operations.sql',
      '036-task-ledger.sql',
      '037-provider-credentials.sql',
      '038-generation-limit.sql',
      '039-rx-unique-handoff.sql',
      '040-public-users.sql',
      'rx-sync-access-upgrade.sql',
      '02-rx-sync-functions.sql',
      '04-rx-utils-functions.sql',
      '003-rx-product-permissions.sql',
      '031-change-owner-scope.sql',
      '033-rx-record-count.sql',
      '041-rx-change-log.sql',
      'rx-change-log-rebuild.sql',
      'rx-change-grants.sql',
      '003-rx-product-permissions.sql',
      'media-sso.sql'
    ]
  );
  for (const source of sources)
    assert.ok(sql.includes(`-- SOURCE ${source.relativePath} sha256=${source.digest}`), source.relativePath);
  assert.ok(sql.indexOf(schemaMarker) > sql.lastIndexOf('END SOURCE infra/supabase/migrations/'));
  assert.match(sql, /^BEGIN;\nSET LOCAL lock_timeout = '5s';\nSET LOCAL statement_timeout = 0;$/m);
  assert.ok(sql.indexOf(schemaMarker) < sql.indexOf('BEGIN SOURCE deploy/self-sso-hosted/media-sso.sql'));

  const statements = statementsOf(sql);
  assert.equal(statements[0], 'BEGIN');
  assert.equal(statements.at(-1), 'COMMIT');
  for (const statement of statements.slice(1, -1)) {
    // 中途提交或不能放进事务的语句都会破坏「失败时什么都没变」；反斜杠开头的是 psql 自己的命令
    assert.doesNotMatch(statement, /^(?:BEGIN|START|COMMIT|END|ROLLBACK|ABORT|SAVEPOINT|RELEASE|PREPARE)\b/i);
    assert.doesNotMatch(
      statement,
      /\bCONCURRENTLY\b|^(?:VACUUM|REINDEX|CLUSTER|ALTER\s+SYSTEM|CREATE\s+DATABASE)\b|^\\/im
    );
  }
});

for (const version of [30, 32, 33, 36, 37, 38, 39, 40, 41])
  test(`联合部署的库从 schema ${version} 一次升到最新，重跑一遍结果相同`, async () => {
    const db = await historicalJointProject(version);
    try {
      const { owner, peer, member, outsider } = await seedOrganization(db);
      await createForeignTables(db);
      await restrictByPrefix(db);
      const upgrade = bindVariables((await buildJointUpgrade()).sql);
      await apply(db, upgrade);
      await assertSignInRestriction(db, foreignTables);
      const upgraded = await objects(db);
      await apply(db, upgrade);
      assert.deepEqual(await objects(db), upgraded);
      assert.equal(await schemaComment(db), `aiao-media schema ${schemaVersion}`);

      const signatures = await consoleSignatures(db);
      for (const prefix of ['media_console_', 'media_sso_admin_'])
        assertConsoleSignatures(signatures, prefix, legacyConsoleArguments);
      await actAs(db, owner.userId);
      const ids = ({ users }) => users.map(user => user.id);
      assert.deepEqual(ids(await rpc(db, 'media_console_users')), [member.userId, owner.userId, peer.userId]);
      assert.deepEqual(ids(await rpc(db, 'media_sso_admin_users')), [member.userId, owner.userId]);
      await assert.rejects(rpc(db, 'media_console_credit_read', { p_target: outsider.userId }), missing);
      await actAs(db, member.userId);
      await assertConsoleRefused(db, member.userId);
    } finally {
      await db.close();
    }
  });

test('联合部署的升级在中途或最后失败、组织不对、版本或平台不对时整个退回，改好再跑就能完成', async () => {
  const { sql } = await buildJointUpgrade();
  const upgrade = bindVariables(sql);
  // 已有数据、第一次接到平台上：还没有绑定
  const db = await historicalProject(30);
  try {
    const refused = async (broken, expected) => {
      const before = await productState(db);
      await assert.rejects(apply(db, broken), expected);
      assert.equal(await productState(db), before);
    };
    await refused(upgrade, refusal(/required product tables are missing/));
    await db.exec(platformSchema);
    const boom = { code: '22012' };
    await refused(upgrade.replace(/COMMIT;\s*$/, 'SELECT 1 / 0;\nCOMMIT;\n'), boom);
    await refused(upgrade.replace('-- BEGIN SOURCE infra/supabase/migrations/035', 'SELECT 1 / 0;\n$&'), boom);
    await refused(bindVariables(sql, { ...platform, tenant: crypto.randomUUID() }), { code: '23503' });
    assert.equal((await db.query("SELECT to_regclass('media_private.sso_binding') AS binding")).rows[0].binding, null);

    await apply(db, upgrade);
    await refused(
      bindVariables(sql, { ...platform, tenant: foreignTokens.别的组织.tenant }),
      /the same registered app and tenant/
    );
    for (const version of [29, schemaVersion + 1]) {
      await db.exec(`COMMENT ON SCHEMA media_private IS 'aiao-media schema ${version}'`);
      await refused(upgrade, refusal(/schema version does not match/));
    }
  } finally {
    await db.close();
  }
});

test('联合部署的运营函数与独立部署同一套参数和形状，只看得到本组织的 Media 成员', async t => {
  const { db, ...admin } = await jointProject();
  try {
    const owner = await admin.seed(db);
    const peer = await admin.seed(db);
    const member = await admin.seed(db, ['use']);
    // 同一个组织、没开通 Media 的账号，以及别的应用的账号
    const colleague = await admin.seed(db, []);
    const outsider = await seedAdmin(db, { admin: false });
    for (const [user, email] of [
      [owner, 'Owner@example.test'],
      [peer, 'peer@example.test'],
      [member, 'member@example.test'],
      [colleague, 'colleague@example.test'],
      [outsider, 'outsider@example.test']
    ])
      await db.query("UPDATE auth.users SET email=$2, created_at='2026-01-02T03:04:05Z' WHERE id=$1", [
        user.userId,
        email
      ]);
    for (const [user, name] of [
      [member, '小满'],
      [outsider, '外人']
    ])
      await db.query('INSERT INTO public.media_profiles VALUES ($1, $2, 1, now())', [user.userId, name]);
    const call = (name, args) => rpc(db, `media_sso_admin_${name}`, args);
    const invalid = (name, args) =>
      assert.rejects(call(name, args), { code: '22023' }, `${name} ${JSON.stringify(args)}`);

    await t.test('没有重载，旧页面的参数照样能调，返回旧形状', async () => {
      assertConsoleSignatures(await consoleSignatures(db), 'media_sso_admin_', legacyConsoleArguments);
      await actAs(db, owner.userId);
      assert.equal((await call('users', { p_query: '', p_page: 1, p_limit: 25 })).total, 3);
      const credits = await call('credit_read', { p_target: member.userId, p_before: null });
      assert.deepEqual(credits, { account: { balance: 0, reserved: 0, available: 0 }, entries: [] });
      assert.deepEqual(await call('audit', {}), { entries: [] });
    });

    await t.test('普通成员一个也调不动，身份为空；管理员的身份带角色，没有工作台', async () => {
      await actAs(db, member.userId);
      for (const [name, args] of [
        ['users', {}],
        ['set_account', { p_target: peer.userId, p_revision: 0, p_disabled: true, p_request_id: crypto.randomUUID() }],
        ['credit_read', { p_target: member.userId, p_page: 1 }],
        ['audit', { p_page: 1 }]
      ])
        await assert.rejects(call(name, args), { code: '42501' }, name);
      assert.equal(await call('account', {}), null);
      await actAs(db, owner.userId);
      const account = await call('account', {});
      assert.deepEqual(account, {
        userId: owner.userId,
        email: 'Owner@example.test',
        createdAt: account.createdAt,
        lastSignInAt: null,
        role: 'admin',
        workbench: false,
        capabilities: false
      });
      await assert.rejects(call('credit_read', { p_target: outsider.userId, p_page: 1 }), { code: '42501' });
    });

    await t.test('组织外的账号和没开通 Media 的同事，管理员停用不了，也调不了积分；对方的状态和余额不变', async () => {
      const targets = [outsider.userId, colleague.userId];
      const untouched = async () => {
        await db.exec('RESET ROLE');
        const read = async (sql, params = [targets]) => (await db.query(sql, params)).rows;
        const state = [
          await read('SELECT * FROM public.media_accounts WHERE user_id = ANY($1)'),
          await read('SELECT * FROM public.media_credit_accounts WHERE user_id = ANY($1)'),
          await read('SELECT * FROM public.media_admin_audit', [])
        ];
        await actAs(db, owner.userId);
        return state;
      };
      const before = await untouched();
      for (const p_target of targets) {
        const p_request_id = crypto.randomUUID();
        const state = { p_target, p_revision: 0, p_disabled: true, p_request_id, p_reason: '违规' };
        await assert.rejects(call('set_account', state), { code: '42501' });
        const credits = { p_target, p_delta: 5, p_reason: '补偿', p_request_id };
        await assert.rejects(call('credit_adjust', credits), { code: '42501' });
      }
      assert.deepEqual(await untouched(), before);
    });

    await t.test('停用要写原因就记进操作记录；管理员和自己停不掉，成功后的重放不受对方身份变化影响', async () => {
      const args = {
        p_target: member.userId,
        p_revision: 0,
        p_disabled: true,
        p_request_id: crypto.randomUUID(),
        p_reason: ' 多次违规 '
      };
      await invalid('set_account', { ...args, p_reason: ' ' });
      await invalid('set_account', { ...args, p_reason: '长'.repeat(501) });
      for (const p_target of [owner.userId, peer.userId])
        await assert.rejects(call('set_account', { ...args, p_target }), { code: '23514' });
      const disabled = await call('set_account', args);
      assert.deepEqual([disabled.account.disabled, 'reason' in disabled.account], [true, false]);
      assert.deepEqual(await call('set_account', args), disabled);
      await assert.rejects(call('set_account', { ...args, p_reason: '别的原因' }), { code: 'PT409' });
      const [entry] = (await call('audit', {})).entries;
      assert.deepEqual(
        [entry.action, entry.target_id, entry.after_data.reason],
        ['account-state', member.userId, '多次违规']
      );

      const other = { ...args, p_target: peer.userId, p_request_id: crypto.randomUUID(), p_reason: null };
      await db.exec('RESET ROLE');
      await admin.revoke(db, peer.userId);
      await actAs(db, owner.userId);
      const result = await call('set_account', other);
      await db.exec('RESET ROLE');
      await grant(db, peer.userId, 'admin');
      await actAs(db, owner.userId);
      assert.deepEqual(await call('set_account', other), result);
    });

    await t.test('用户列表带名称、余额和管理员标记，按媒体访问筛选', async () => {
      const { entry } = await call('credit_adjust', {
        p_target: member.userId,
        p_delta: 9,
        p_reason: '发放',
        p_request_id: crypto.randomUUID()
      });
      const { users, ...page } = await call('users', {});
      assert.deepEqual(page, { page: 1, perPage: 25, total: 3 });
      assert.deepEqual(
        users.map(user => [user.id, user.displayName, user.admin, user.balance, user.available, user.disabled]),
        [
          [member.userId, '小满', false, 9, 9, true],
          [owner.userId, null, true, 0, 0, false],
          [peer.userId, null, true, 0, 0, true]
        ]
      );
      const ids = async args => (await call('users', args)).users.map(user => user.id);
      assert.deepEqual(await ids({ p_status: 'disabled' }), [member.userId, peer.userId]);
      assert.deepEqual(await ids({ p_status: 'active' }), [owner.userId]);
      assert.deepEqual(await ids({ p_query: ' OWNER@ ' }), [owner.userId]);
      assert.deepEqual(await ids({ p_page: 2, p_limit: 1 }), [owner.userId]);
      for (const args of [{ p_status: 'banned' }, { p_page: 0 }, { p_limit: 101 }, { p_query: null }])
        await invalid('users', args);

      const credits = await call('credit_read', { p_target: member.userId, p_page: 1, p_limit: 1 });
      assert.deepEqual(credits, {
        account: { balance: 9, reserved: 0, available: 9 },
        entries: [entry],
        page: 1,
        perPage: 1,
        total: 1,
        people: {
          [owner.userId]: { email: 'Owner@example.test', displayName: null },
          [member.userId]: { email: 'member@example.test', displayName: '小满' }
        }
      });
      for (const args of [{ p_page: 0 }, { p_page: 1, p_limit: 0 }, { p_target: null }])
        await invalid('credit_read', { p_target: member.userId, ...args });
    });

    await t.test('操作记录能翻页和筛选；别的应用的账号不给邮箱，也不能按邮箱试出来', async () => {
      await db.exec('RESET ROLE; DELETE FROM public.media_admin_audit');
      for (const [day, actor, action, target] of [
        [1, owner.userId, 'account-state', member.userId],
        [2, outsider.userId, 'credits-adjust', colleague.userId],
        [3, owner.userId, 'content-publish', 'template:首页']
      ])
        await db.query(
          `INSERT INTO public.media_admin_audit(actor_id, action, target_id, request_id, created_at)
           VALUES ($1,$2,$3,gen_random_uuid(),$4)`,
          [actor, action, target, `2026-12-0${day}T00:00:00Z`]
        );
      await actAs(db, owner.userId);
      const all = await call('audit', { p_page: 1 });
      assert.deepEqual([all.page, all.perPage, all.total, all.entries.length], [1, 50, 3, 3]);
      assert.deepEqual(all.people, {
        [owner.userId]: { email: 'Owner@example.test', displayName: null },
        [member.userId]: { email: 'member@example.test', displayName: '小满' }
      });
      const days = async args =>
        (await call('audit', { p_page: 1, ...args })).entries.map(row => Number(row.created_at.slice(8, 10)));
      for (const [args, expected] of [
        [{}, [3, 2, 1]],
        [{ p_page: 2, p_limit: 1 }, [2]],
        [{ p_action: 'account-state' }, [1]],
        [{ p_query: 'MEMBER@' }, [1]],
        [{ p_query: 'outsider@' }, []],
        [{ p_query: 'colleague@' }, []],
        [{ p_query: outsider.userId }, [2]],
        [{ p_from: '2026-12-02T00:00:00Z', p_to: '2026-12-03T00:00:00Z' }, [2]]
      ])
        assert.deepEqual(await days(args), expected, JSON.stringify(args));
      for (const args of [
        { p_page: 0 },
        { p_limit: 101 },
        { p_action: 'Account State' },
        { p_query: null },
        { p_from: '2026-12-02T00:00:00Z', p_to: '2026-12-02T00:00:00Z' }
      ])
        await invalid('audit', { p_page: 1, ...args });
    });

    await t.test('API 的运行时凭据能调新的预占、放弃和结算，旧版 API 用的两个也还在，别的都不行', async () => {
      await db.exec('RESET ROLE; SET ROLE media_sso_runtime');
      const usage = ['text-to-image', 'image-a', '图片 A'];
      const hold = (name, extra = []) => {
        const values = [member.userId, crypto.randomUUID(), 2, 'a'.repeat(64), 'b'.repeat(64), ...extra];
        const slots = values.map((_, index) => `$${index + 1}`).join(',');
        return db.query(`SELECT public.${name}(${slots}) AS value`, values);
      };
      assert.deepEqual((await hold('media_abort_task', usage)).rows[0].value, { state: 'released' });
      assert.equal((await hold('media_abort_credits')).rows[0].value.state, 'released');
      // 账号在上面停用了：权限够，拒绝来自账号状态
      await assert.rejects(hold('media_reserve_task', usage), { code: '42501', message: /Account/i });
      for (const statement of [
        'SELECT * FROM public.media_credit_reservations',
        'SELECT public.media_console_tasks()',
        'SELECT public.media_sso_admin_users()',
        "SELECT media_private.console_task_rows(NULL,NULL,NULL,NULL,NULL,'')"
      ])
        await assert.rejects(db.query(statement), { code: '42501' }, statement);
      await db.exec('RESET ROLE');
      await db.query('UPDATE public.media_accounts SET disabled=false WHERE user_id=$1', [member.userId]);
      await db.exec('SET ROLE media_sso_runtime');
      const reserved = await hold('media_reserve_task', usage);
      assert.deepEqual(reserved.rows[0].value, { state: 'reserved' });
      assert.equal((await hold('media_reserve_credits')).rows[0].value.state, 'reserved');
      const limited = await hold('media_reserve_generation', usage);
      assert.deepEqual(limited.rows[0].value, { state: 'reserved' });
      assert.deepEqual((await db.query('SELECT public.media_generation_limits() AS value')).rows[0].value, {
        imageLimit: 3
      });
      for (const statement of [
        'SELECT * FROM media_private.generation_settings',
        'SELECT media_private.set_image_limit(9)'
      ])
        await assert.rejects(db.query(statement), { code: '42501' }, statement);
      await db.exec('RESET ROLE');
    });
  } finally {
    await db.close();
  }
});

test('配置实体表按工作区授权，变更日志只向本工作区管理员公开，身份字段不可改', async t => {
  const db = await supabaseProject();
  const directory = await mkdtemp(join(tmpdir(), 'aiao-config-entities-'));
  try {
    await apply(db, (await buildProductionBundle(join(directory, 'bootstrap.sql'))).sql);
    const owner = await seedAdmin(db);
    const peer = await seedAdmin(db);
    const template = crypto.randomUUID();
    const visibleChanges = async () =>
      (
        await db.query(
          `SELECT type, "entityId" FROM public.rx_change WHERE namespace='public' AND entity='MediaPromptTemplate' ORDER BY id`
        )
      ).rows;
    await actAs(db, owner.userId);
    await t.test('管理员只能在自己的工作区写配置', async () => {
      await db.query(
        `INSERT INTO public.media_prompt_templates (id, "workspaceId", key, title, prompt, tags, "createdBy", "updatedBy")
         VALUES ($1,$2,'hero','首页','生成海报','{media}',$3::text,$3::text)`,
        [template, owner.workspaceId, owner.userId]
      );
      await assert.rejects(
        db.query(
          `INSERT INTO public.media_prompt_templates (id, "workspaceId", key, title, prompt, "createdBy", "updatedBy")
           VALUES ($1,$2,'hero','越权','x',$3::text,$3::text)`,
          [crypto.randomUUID(), peer.workspaceId, owner.userId]
        ),
        { code: '42501' }
      );
      await db.query(
        `INSERT INTO public.media_provider_policies (id, "workspaceId", key, providers, "createdBy", "updatedBy") VALUES ($1,$2,'default','[]',$3::text,$3::text)`,
        [crypto.randomUUID(), owner.workspaceId, owner.userId]
      );
      await db.query(
        `INSERT INTO public.media_platform_models (id, "workspaceId", "providerId", "modelId", "displayName", "createdBy", "updatedBy")
         VALUES ($1,$2,'platform','image-1','图片模型',$3::text,$3::text)`,
        [crypto.randomUUID(), owner.workspaceId, owner.userId]
      );
    });
    await t.test('写入经同步触发器进入变更日志，只有本工作区管理员可读', async () => {
      await db.query('UPDATE public.media_prompt_templates SET title=$2 WHERE id=$1', [template, '新首页']);
      assert.deepEqual(await visibleChanges(), [
        { type: 'INSERT', entityId: template },
        { type: 'UPDATE', entityId: template }
      ]);
      await actAs(db, peer.userId);
      assert.deepEqual(await visibleChanges(), []);
      assert.deepEqual((await db.query('SELECT id FROM public.media_prompt_templates')).rows, []);
      await actAs(db, owner.userId);
    });
    await t.test('工作区与创建者不可改，删除日志仍可被本工作区读到', async () => {
      await assert.rejects(
        db.query('UPDATE public.media_prompt_templates SET "workspaceId"=$2 WHERE id=$1', [template, peer.workspaceId]),
        error => ['42501'].includes(error?.code)
      );
      await db.query('DELETE FROM public.media_prompt_templates WHERE id=$1', [template]);
      assert.deepEqual(
        (await visibleChanges()).map(row => row.type),
        ['INSERT', 'UPDATE', 'DELETE']
      );
    });
    await t.test('撤销管理员后看不到配置与日志', async () => {
      await db.exec('RESET ROLE');
      await db.query('UPDATE public.media_admin_memberships SET enabled=false WHERE user_id=$1', [owner.userId]);
      await actAs(db, owner.userId);
      assert.deepEqual(await visibleChanges(), []);
      assert.deepEqual((await db.query('SELECT id FROM public.media_provider_policies')).rows, []);
    });
  } finally {
    await db.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('逐条维护只更新选中能力，在迟到的重试、冲突与错误后保留其他条目及凭据', async () => {
  const db = await historicalProject(schemaVersion);
  try {
    const owner = await seedAdmin(db);
    const stranger = await seedAdmin(db, { admin: false });
    const image = { id: 'image', apiKey: crypto.randomUUID() };
    const tts = {
      providerInstanceId: crypto.randomUUID(),
      providerRevision: 1,
      operation: 'text-to-speech',
      modelId: 'speech',
      label: '已有 TTS',
      secret: 'MEDIA_TEST_VOICE'
    };
    const asr = {
      kind: 'audio',
      operation: 'speech-to-text',
      modelId: 'asr-1.0',
      label: 'ASR',
      credits: 1,
      model: 'asr-1.0',
      protocol: 'minimax',
      path: '/v1/speech_to_text',
      baseUrl: 'https://api.minimax.io',
      apiKey: crypto.randomUUID(),
      input: { mediaTypes: ['audio/wav'], maxBytes: 1000000, maxDurationMs: 60000 },
      parameters: { languages: ['zh', 'en'] },
      output: { mediaTypes: ['application/json'] }
    };
    const createId = crypto.randomUUID();
    const change = async (revision, action, entry, id = crypto.randomUUID()) =>
      (
        await db.query('SELECT public.media_admin_platform_configuration_self_write($1,$2,$3::jsonb) AS receipt', [
          revision,
          id,
          JSON.stringify({ action, entry })
        ])
      ).rows[0].receipt;
    const read = async () =>
      (await db.query('SELECT public.media_admin_platform_configuration_self_read() AS doc')).rows[0].doc;
    await actAs(db, owner.userId);
    await db.query('SELECT public.media_admin_platform_configuration_self_write($1,$2,$3,$4)', [
      0,
      crypto.randomUUID(),
      JSON.stringify([image]),
      JSON.stringify([tts])
    ]);
    await actAs(db, stranger.userId);
    await assert.rejects(change(1, 'create', asr, createId), { code: '42501' });
    await actAs(db, owner.userId);
    const start = performance.now();
    const receipt = await change(1, 'create', asr, createId);
    console.info('单条新增 SQL 往返耗时 %d ms', Math.round(performance.now() - start));
    assert.equal(receipt.revision, 2);
    const catalog = await read();
    assert.equal(catalog.capabilities.length, 2);
    assert.ok(catalog.capabilities.every(row => row.credentialsConfigured === true));
    const { providerInstanceId, providerRevision, modelId, operation } = catalog.capabilities[1];
    const target = { providerInstanceId, providerRevision, modelId, operation };
    assert.equal(providerRevision, 1);
    assert.ok(providerInstanceId);
    assert.equal('apiKey' in catalog.capabilities[1], false);
    assert.ok(!JSON.stringify(catalog).includes(asr.apiKey));
    await assert.rejects(change(1, 'delete', { target }), { code: 'PT409' });
    await assert.rejects(change(2, 'update', { target, changes: { credits: 0 } }), { code: '22023' });
    await assert.rejects(change(2, 'delete', { target: {} }), { code: '22023' });
    await assert.rejects(
      change(2, 'update', { target, changes: { input: { ...asr.input, mediaTypes: ['audio/mp3'] } } }),
      { code: '22023' }
    );
    await assert.rejects(change(2, 'update', { target, changes: { baseUrl: 'https://new-provider.example' } }), {
      code: '22023'
    });
    await change(2, 'update', { target, changes: { credits: 3 } });
    assert.deepEqual(await change(1, 'create', asr, createId), receipt);
    await assert.rejects(change(1, 'create', { ...asr, credits: 4 }, createId), { code: '22023' });
    await db.exec('RESET ROLE');
    const stored = async () =>
      (await db.query('SELECT models, capabilities FROM public.media_platform_configuration')).rows[0];
    const updated = await stored();
    assert.ok(updated.capabilities[1].apiKey === asr.apiKey);
    assert.equal(updated.capabilities[1].credits, 3);
    assert.equal(updated.capabilities[1].providerRevision, 2);
    await actAs(db, owner.userId);
    const replacement = crypto.randomUUID();
    await change(3, 'update', { target: { ...target, providerRevision: 2 }, changes: { apiKey: replacement } });
    await db.exec('RESET ROLE');
    assert.ok((await stored()).capabilities[1].apiKey === replacement);
    await actAs(db, owner.userId);
    await change(4, 'delete', { target: { ...target, providerRevision: 3 } });
    await db.exec('RESET ROLE');
    const final = await stored();
    assert.ok(JSON.stringify(final.models) === JSON.stringify([image]));
    assert.deepEqual(final.capabilities, [tts]);
    const audits = (await db.query('SELECT before_data, after_data FROM public.media_admin_audit')).rows;
    assert.equal(audits.length, 5);
    assert.ok(!JSON.stringify(audits).includes(asr.apiKey));
  } finally {
    await db.close();
  }
});

test('单条 RPC 接受合法的配音、音乐、视频参数，保留每条独立凭据', async () => {
  const db = await historicalProject(28);
  try {
    const upgrade = await productionUpgrade('platform-capability');
    await apply(db, upgrade.sql);
    await apply(db, upgrade.sql);
    const owner = await seedAdmin(db);
    await actAs(db, owner.userId);
    const items = [
      ['text-to-speech', { languages: ['zh-CN'], voices: [{ id: 'voice', label: '配音' }], speeds: [0.75, 1] }],
      ['text-to-music', { durationsSeconds: [30], instrumental: [false, true] }],
      ['text-to-video', { durationsSeconds: [6], ratios: ['16:9'], resolutions: ['720p'] }]
    ];
    for (const [revision, [operation, parameters]] of items.entries()) {
      const video = operation === 'text-to-video';
      const entry = {
        kind: video ? 'video' : 'audio',
        operation,
        label: operation,
        modelId: 'demo',
        credits: 2,
        model: 'demo',
        protocol: 'openai',
        baseUrl: 'https://example.test/v1',
        apiKey: crypto.randomUUID(),
        input: { textMaxLength: operation === 'text-to-speech' ? 500 : 1000 },
        parameters,
        output: { mediaTypes: [video ? 'video/mp4' : 'audio/wav'], maxBytes: 65536, maxDurationMs: 60000 }
      };
      const saved = (
        await db.query('SELECT public.media_admin_platform_configuration_self_write($1,$2,$3) AS result', [
          revision,
          crypto.randomUUID(),
          JSON.stringify({ action: 'create', entry })
        ])
      ).rows[0].result;
      assert.equal(saved.capabilityCount, revision + 1);
    }
    const catalog = (await db.query('SELECT public.media_admin_platform_configuration_self_read() AS doc')).rows[0].doc;
    assert.deepEqual(
      catalog.capabilities.map(row => row.operation),
      items.map(([op]) => op)
    );
    assert.ok(
      catalog.capabilities.every(row => row.credentialsConfigured && !('apiKey' in row) && !('baseUrl' in row))
    );
  } finally {
    await db.close();
  }
});

/** 平台改名段：030 与平台参考 SQL 的升级脚本各带一份，必须逐字节相同 */
const renameSegment = sql => {
  const start = sql.indexOf('-- >>> rx-rename-upgrade segment');
  const end = sql.indexOf('-- <<< rx-rename-upgrade segment');
  assert.ok(start >= 0 && end > start, 'rename segment markers are missing');
  return sql.slice(start, end);
};

/** 改名前平台对象名的前缀：旧名库与按旧名生成的升级包里用它 */
const LEGACY_PREFIX = 'rxdb_';

test('030 的改名段与平台的 rx-rename-upgrade.sql 逐字节相同', async () => {
  const product = await readFile(resolve(application, 'infra/supabase/migrations/030-rx-rename-upgrade.sql'), 'utf8');
  const platform = await readFile(resolve(application, 'docker/sql/production/rx-rename-upgrade.sql'), 'utf8');
  assert.equal(renameSegment(product), renameSegment(platform));
});

test('schema 30 之前的升级包按改名前的旧名生成，改名包与新装包用新名', async () => {
  const configSync = await productionUpgrade('config-rx-sync');
  assert.ok(configSync.sql.includes(toLegacySystemNames("public.rx_enable_sync_for_table('media_prompt_templates'")));
  assert.ok(configSync.sql.includes(toLegacySystemNames('CREATE OR REPLACE TRIGGER rx_timestamp_trigger')));
  assert.doesNotMatch(configSync.sql, /public\.rx_/);
  const imageLifecycle = await productionUpgrade('image-lifecycle');
  assert.ok(imageLifecycle.sql.includes(toLegacySystemNames('FROM public.rx_change')));
  assert.doesNotMatch(imageLifecycle.sql, /public\.rx_change/);

  const rename = await productionUpgrade('rx-rename');
  assert.deepEqual(
    rename.sources.map(source => source.relativePath),
    [
      'infra/supabase/migrations/030-rx-rename-upgrade.sql',
      'docker/sql/production/rx-sync-access-upgrade.sql',
      'docker/sql/02-rx-sync-functions.sql',
      'docker/sql/04-rx-utils-functions.sql',
      'docker/sql/production/rx-change-grants.sql',
      'infra/supabase/migrations/003-rx-product-permissions.sql'
    ]
  );
  assert.match(rename.sql, /CREATE OR REPLACE FUNCTION public\.rx_enable_sync_for_branch/);
  assert.equal(rename.toVersion, renameSchemaVersion);
});

/**
 * 平台与产品对象的目录快照：名字、权限、RLS、策略、触发器、约束与函数定义，用来比对升级库与新装库。
 * 权限项按文本排序再比：授权与收回的先后不同，aclitem 数组的顺序就不同，权限本身一样
 */
async function platformCatalog(db) {
  const query = async sql => (await db.query(sql)).rows;
  const sortedAcl = column => `(SELECT string_agg(item, ',' ORDER BY item) FROM unnest(${column}::text[]) AS item)`;
  return {
    relations: await query(
      `SELECT n.nspname || '.' || c.relname AS name, c.relkind, ${sortedAcl('c.relacl')} AS acl, c.relrowsecurity, c.relforcerowsecurity
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname IN ('public', 'media_private') AND c.relkind IN ('r', 'p', 'v', 'S', 'i') ORDER BY 1`
    ),
    columns: await query(
      `SELECT a.attrelid::regclass::text AS relation, a.attname, format_type(a.atttypid, a.atttypmod) AS type, a.attnotnull,
              pg_get_expr(d.adbin, d.adrelid) AS initial
       FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
       WHERE c.relnamespace IN ('public'::regnamespace, 'media_private'::regnamespace) AND c.relkind IN ('r', 'p', 'v')
         AND a.attnum > 0 AND NOT a.attisdropped ORDER BY 1, 2`
    ),
    constraints: await query(
      `SELECT conrelid::regclass::text AS relation, conname, contype FROM pg_constraint
       WHERE connamespace = 'public'::regnamespace ORDER BY 1, 2`
    ),
    policies: await query(
      `SELECT schemaname || '.' || tablename AS relation, policyname, permissive, roles::text, qual, with_check
       FROM pg_policies WHERE schemaname IN ('public', 'media_private', 'realtime', 'storage') ORDER BY 1, 2`
    ),
    triggers: await query(
      `SELECT tgrelid::regclass::text AS relation, tgname, tgfoid::regprocedure::text AS function
       FROM pg_trigger WHERE NOT tgisinternal ORDER BY 1, 2`
    ),
    functions: await query(
      `SELECT p.oid::regprocedure::text AS signature, md5(p.prosrc) AS body, ${sortedAcl('p.proacl')} AS acl, p.prosecdef,
              p.proconfig::text AS config
       FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
       WHERE n.nspname IN ('public', 'media_private') ORDER BY 1`
    )
  };
}

test('已有 schema 29 的旧名库经 rx-rename 升到 30：旧名全无，数据与产品授权保留，目录与新装库一致，重放无副作用', async () => {
  const db = await historicalProject(29);
  const fresh = await supabaseProject();
  const directory = await mkdtemp(join(tmpdir(), 'aiao-media-rx-rename-'));
  try {
    const { userId, workspaceId } = await seedAdmin(db, { admin: false });
    await actAs(db, userId);
    const draft = JSON.stringify({
      version: 1,
      state: { document: { type: 'doc', content: [{ type: 'paragraph' }] }, fields: [], values: {} }
    });
    await db.query(
      `INSERT INTO public.media_sync_records ("workspaceId", "sourceId", kind, payload) VALUES ($1, 'main', 'draft', $2)`,
      [workspaceId, draft]
    );
    await db.exec('RESET ROLE');
    const changeLog = `SELECT id, entity, "entityId", type FROM public.%s ORDER BY id`;
    const legacyChanges = (await db.query(changeLog.replace('%s', `${LEGACY_PREFIX}change`))).rows;
    assert.equal(legacyChanges.length, 1);
    const records = (await db.query('SELECT * FROM public.media_sync_records ORDER BY id')).rows;

    const { sql } = await productionUpgrade('rx-rename');
    await apply(db, sql);
    assert.equal(await schemaComment(db), 'aiao-media schema 30');

    // 旧名对象一个不剩：表、序列、索引、函数、触发器、策略
    const legacyLike = LEGACY_PREFIX.replace('_', '\\_');
    assert.deepEqual(
      (
        await db.query(
          `SELECT relname FROM pg_class WHERE relnamespace = 'public'::regnamespace AND relname LIKE '%${legacyLike}%'
           UNION ALL SELECT proname FROM pg_proc WHERE proname LIKE '${legacyLike}%'
           UNION ALL SELECT tgname FROM pg_trigger WHERE tgname LIKE '%${legacyLike}%'
           UNION ALL SELECT polname FROM pg_policy WHERE polname LIKE '${legacyLike}%'`
        )
      ).rows,
      []
    );
    assert.deepEqual((await db.query(changeLog.replace('%s', 'rx_change'))).rows, legacyChanges);
    assert.deepEqual((await db.query('SELECT * FROM public.media_sync_records ORDER BY id')).rows, records);

    // 产品覆盖与按名引用日志表的产品函数都跟上了新名
    const enableBranch = (
      await db.query(
        `SELECT prosecdef, prosrc FROM pg_proc WHERE oid = 'public.rx_enable_sync_for_branch(jsonb)'::regprocedure`
      )
    ).rows[0];
    assert.equal(enableBranch.prosecdef, false);
    assert.match(enableBranch.prosrc, /media_private\.account_enabled\(\)/);
    const deleteReview = (
      await db.query(`SELECT prosrc FROM pg_proc WHERE oid = 'media_private.image_delete_review(uuid)'::regprocedure`)
    ).rows[0].prosrc;
    assert.match(deleteReview, /FROM public\.rx_change WHERE/);
    assert.ok(!deleteReview.includes(LEGACY_PREFIX));

    // 同步触发器照常写进新名的日志
    await actAs(db, userId);
    await db.query(
      `INSERT INTO public.media_sync_records ("workspaceId", "sourceId", kind, payload) VALUES ($1, 'second', 'draft', $2)`,
      [workspaceId, draft]
    );
    await db.exec('RESET ROLE');
    assert.equal((await db.query('SELECT count(*)::int AS count FROM public.rx_change')).rows[0].count, 2);

    // 同版本允许重放：改名段是空操作，其余是幂等的重放
    const settled = await platformCatalog(db);
    await apply(db, sql);
    assert.equal(await schemaComment(db), 'aiao-media schema 30');
    assert.deepEqual(await platformCatalog(db), settled);

    // 接着升到最新版，目录与新装库一致：同样的对象、名字、权限、策略、触发器与函数定义
    await upgradeToLatest(db, 30);
    await apply(fresh, (await buildProductionBundle(join(directory, 'bootstrap.sql'))).sql);
    assert.deepEqual(await platformCatalog(db), await platformCatalog(fresh));
  } finally {
    await db.close();
    await fresh.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('305 只读诊断可区分旧名、改名和混合布局，增量链保留远端身份', async () => {
  const db = await historicalProject(16);
  const sql = await readFile(resolve(application, 'requirements/plans/desktop-sync-schema-check.sql'), 'utf8');
  const inspect = async () => (await db.query(sql)).rows[0];
  try {
    await db.exec('BEGIN; ALTER TABLE public.rxdb_change RENAME TO absent_log');
    const missing = await inspect();
    assert.equal(missing.layout, 'missing');
    assert.equal(missing.identity_rpc, null);
    await db.exec('ROLLBACK');
    const before = await inspect();
    assert.equal(before.change_log, 'rxdb_change');
    assert.equal(before.identity_rpc, 'rxdb_backend_id()');
    assert.equal(before.can_execute, true);
    assert.equal(before.layout, 'legacy');
    assert.equal(before.log_rls, true);
    const id = (await db.query('SELECT public.rxdb_backend_id() AS id')).rows[0].id;
    await db.exec('BEGIN; CREATE TABLE public.rx_change(id integer)');
    assert.equal((await inspect()).layout, 'mixed');
    await db.exec('ROLLBACK');
    for (const step of [
      'supabase-first-admin-rx',
      'admin-account-profile',
      'config-rx-sync',
      'platform-configuration',
      'template-publication',
      'template-attribution',
      'template-release-audit',
      'partial-platform-configuration',
      'platform-capability',
      'rx-rename'
    ])
      await apply(db, (await productionUpgrade(step)).sql);
    const after = await inspect();
    assert.equal(after.app_schema, 'aiao-media schema 30');
    assert.equal(after.layout, 'current');
    assert.equal(after.change_log, 'rx_change');
    assert.equal(after.identity_rpc, 'rx_backend_id()');
    assert.equal(after.can_execute, true);
    assert.equal(after.log_rls, true);
    assert.equal((await db.query('SELECT public.rx_backend_id() AS id')).rows[0].id, id);
  } finally {
    await db.close();
  }
});
