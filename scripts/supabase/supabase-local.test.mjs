import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { basename, resolve } from 'node:path';
import { test } from 'node:test';
import { parse } from 'yaml';
import { migrationFiles, migrationSql, supabaseRolePasswordSql, workbenchInstaller } from './supabase-local.mjs';
import { emptyProject } from './workbench-fixture.mjs';

test('generates role password synchronization SQL for an existing Supabase database', () => {
  assert.equal(
    supabaseRolePasswordSql('fixture-password'),
    [
      "ALTER ROLE authenticator PASSWORD 'fixture-password';",
      "ALTER ROLE supabase_auth_admin PASSWORD 'fixture-password';",
      "ALTER ROLE supabase_storage_admin PASSWORD 'fixture-password';",
      "ALTER ROLE supabase_admin PASSWORD 'fixture-password';"
    ].join('\n')
  );
});

test('rejects passwords that cannot come from the local environment format', () => {
  assert.throws(() => supabaseRolePasswordSql('password with spaces'), /POSTGRES_PASSWORD/);
});

test('装过工作台的库不再重放 01，其余文件和先后都不变', async () => {
  const fresh = await migrationFiles(false);
  const names = fresh.map(file => basename(file));
  assert.deepEqual(names.slice(0, 6), [
    'rx-rename-upgrade.sql',
    '01-rx-system-tables.sql',
    'rx-sync-access-upgrade.sql',
    '02-rx-sync-functions.sql',
    '04-rx-utils-functions.sql',
    '001-local-account-checks.sql'
  ]);
  // 重做变更日志照业务表写，要等产品迁移都跑完；生产权限脚本会放宽日志表，后面再收紧一遍
  assert.deepEqual(names.slice(-5), [
    '040-public-users.sql',
    '041-rx-change-log.sql',
    'rx-change-log-rebuild.sql',
    'rx-change-grants.sql',
    '003-rx-product-permissions.sql'
  ]);
  const system = resolve(import.meta.dirname, '../../docker/sql/01-rx-system-tables.sql');
  assert.deepEqual(
    await migrationFiles(true),
    fresh.filter(file => file !== system)
  );

  // 跳过 01 的原因：它把 public 里全部的表授给访客和登录账号。别的文件要是也这么写，同样不能重放
  const grantsEverything = /^GRANT ALL ON ALL TABLES IN SCHEMA public TO (?:anon|authenticated)/m;
  const opening = [];
  for (const file of fresh) if (grantsEverything.test(await readFile(file, 'utf8'))) opening.push(file);
  assert.deepEqual(opening, [system]);
});

test('本地库的迁移：空库、停在 0.0.33 的旧库都装成一样的，重跑不改数据也不重写日志；装过工作台、不重放 01 的旧库也一样', async () => {
  const directory = resolve(import.meta.dirname, '../../infra/supabase/migrations');
  const frozen = resolve(import.meta.dirname, 'fixtures/platform-0.0.33');
  const project = async () => {
    const db = await emptyProject();
    await db.exec('CREATE PUBLICATION supabase_realtime');
    return db;
  };
  const migrate = async (db, workbenchInstalled) => {
    const warnings = [];
    await db.exec(await migrationSql(workbenchInstalled), {
      onNotice: ({ severity, message }) => severity === 'WARNING' && warnings.push(message)
    });
    return warnings;
  };
  const catalog = async db =>
    (
      await db.query(`
        SELECT p.oid::regprocedure::text AS name, md5(p.prosrc) AS body,
          (SELECT string_agg(item, ',' ORDER BY item) FROM unnest(p.proacl::text[]) AS item) AS acl
          FROM pg_proc p WHERE p.pronamespace IN ('public'::regnamespace, 'media_private'::regnamespace)
        UNION ALL
        SELECT c.oid::regclass::text, c.relkind::text,
          (SELECT string_agg(item, ',' ORDER BY item) FROM unnest(c.relacl::text[]) AS item)
          FROM pg_class c WHERE c.relnamespace IN ('public'::regnamespace, 'media_private'::regnamespace)
        UNION ALL
        SELECT tablename || '.' || policyname, concat_ws(' ', permissive, cmd, qual, with_check), roles::text FROM pg_policies
        ORDER BY 1, 2`)
    ).rows;
  const rows = async (db, table) =>
    (await db.query(`SELECT to_jsonb(t.*) AS row FROM public.${table} t ORDER BY id::text`)).rows;

  /** 换新之前的本地库：01、02、04、生产权限脚本，再是到 040 为止的全部迁移；里面有一条记录和它的日志。 */
  const formerProject = async () => {
    const db = await project();
    for (const name of ['01-rx-system-tables', '02-rx-sync-functions', '04-rx-utils-functions', 'rx-change-grants'])
      await db.exec(await readFile(resolve(frozen, `${name}.sql`), 'utf8'));
    for (const name of (await readdir(directory)).sort())
      if (name < '041') await db.exec(await readFile(resolve(directory, name), 'utf8'));
    const [user, workspace] = ['00000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000002'];
    await db.query('INSERT INTO auth.users (id) VALUES ($1)', [user]);
    await db.query('INSERT INTO public.media_workspaces (id, owner_id, request_id) VALUES ($1, $2, $1)', [
      workspace,
      user
    ]);
    await db.query(
      `INSERT INTO public.media_sync_records ("workspaceId", "sourceId", kind, payload, "createdBy", "updatedBy")
       VALUES ($1, 'before', 'provider', $2, $3, $3)`,
      [
        workspace,
        JSON.stringify({
          version: 1,
          name: '升级前',
          baseUrl: 'https://provider.example/v1',
          model: 'fixture',
          mode: 'direct'
        }),
        user
      ]
    );
    return db;
  };

  const fresh = await project();
  try {
    assert.deepEqual(await migrate(fresh, false), []);
    const expected = await catalog(fresh);
    for (const workbenchInstalled of [false, true]) {
      const old = await formerProject();
      try {
        const [records, log] = [await rows(old, 'media_sync_records'), await rows(old, 'rx_change')];
        assert.equal(log.length, 1);

        assert.deepEqual(await migrate(old, workbenchInstalled), []);
        assert.deepEqual(await rows(old, 'media_sync_records'), records);
        assert.equal((await rows(old, 'rx_change_before_rebuild')).length, 1);
        assert.equal((await rows(old, 'rx_change')).length, 1);
        assert.deepEqual(await catalog(old), expected);

        const settled = await rows(old, 'rx_change');
        assert.deepEqual(await migrate(old, workbenchInstalled), []);
        assert.deepEqual(await rows(old, 'rx_change'), settled);
        assert.deepEqual(await rows(old, 'media_sync_records'), records);
        assert.deepEqual(await catalog(old), expected);
      } finally {
        await old.close();
      }
    }
  } finally {
    await fresh.close();
  }
});

test('工作台的安装程序还没构建时，迁移之前就说清楚', () => {
  assert.throws(() => workbenchInstaller(import.meta.dirname), /aiao-media-workbench:build/);
});

test('local gateway permits Supabase browser requests from both product applications', async () => {
  const template = await readFile(new URL('../../infra/supabase/kong.template.yml', import.meta.url), 'utf8');
  const cors = parse(template).plugins.find(plugin => plugin.name === 'cors').config;
  for (const port of [4300, 4302]) {
    for (const host of ['localhost', '127.0.0.1']) {
      const origin = `http://${host}:${port}`;
      assert.ok(cors.origins.includes(origin), `Missing browser CORS origin: ${origin}`);
    }
  }
  assert.ok(!cors.origins.includes('*'), 'Local gateway must allow explicit origins');
});

test('local gateway routes the administrator function to a running private Edge Runtime', async () => {
  const [template, compose] = await Promise.all([
    readFile(new URL('../../infra/supabase/kong.template.yml', import.meta.url), 'utf8'),
    readFile(new URL('../../infra/supabase/docker-compose.yml', import.meta.url), 'utf8')
  ]);
  const gateway = parse(template);
  const services = parse(compose).services;
  const service = gateway.services.find(service =>
    service.routes.some(route => route.paths.includes('/functions/v1/admin-api'))
  );
  assert.ok(service, 'Missing administrator Edge Function route');
  assert.equal(service.url, 'http://functions:9000/');
  assert.ok(services.functions, 'Missing local Edge Runtime service');
  assert.equal(services.functions.environment.SUPABASE_URL, 'http://kong:8000');
  assert.equal(services.functions.environment.SUPABASE_ANON_KEY, '${ANON_KEY}');
  assert.equal(services.functions.environment.SUPABASE_SERVICE_ROLE_KEY, '${SERVICE_ROLE_KEY}');
  assert.equal(services.functions.ports, undefined, 'Privileged function is only exposed through Kong');
  assert.equal(services.kong.depends_on.functions.condition, 'service_healthy');
});
