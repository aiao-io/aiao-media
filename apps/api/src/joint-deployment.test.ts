import type { PGlite } from '@electric-sql/pglite';
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { jointDeployment, type Connect } from './joint-deployment.ts';
import { identityOrigin, jointBindings, mediaOrigin, settings } from './joint-fixtures.ts';
import { readPlatformConfiguration } from './platform-config.ts';
import { ProductApiError } from './product-http.ts';
import { BackendRelayCredits, concurrentImages } from './relay-credits.ts';

const unused: Connect = () => assert.fail('不该连接数据库');

const supabaseScript = (name: string) => import(new URL(`../../../scripts/supabase/${name}`, import.meta.url).href);
const { emptyProject, jointProject } = (await supabaseScript('workbench-fixture.mjs')) as Record<
  'emptyProject' | 'jointProject',
  () => Promise<PGlite>
>;
/** 部署时建的运行时登录，每次调用都用它连接。 */
const runtimeLogin = `
  CREATE ROLE media_sso_login LOGIN INHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
  GRANT media_sso_runtime TO media_sso_login;`;

/** 装好联合部署授权的数据库，加上运行时登录和一个没有媒体角色的登录。 */
let db: PGlite;
before(async () => {
  db = await jointProject();
  await db.exec(`${runtimeLogin} CREATE ROLE stranger LOGIN NOSUPERUSER;`);
});
after(() => db.close());

/** 以某个登录账号连接，记下开了几个、关了几个。 */
function connection(user: string, target = db) {
  const count = { opened: 0, closed: 0 };
  const connect: Connect = async (_binding, work) => {
    count.opened++;
    await target.exec(`SET SESSION AUTHORIZATION "${user}"`);
    try {
      return await work(target);
    } finally {
      // PGlite 的 RESET 换不回属主，要写明
      await target.exec('SET SESSION AUTHORIZATION postgres');
      count.closed++;
    }
  };
  return { connect, count };
}

test('设置只有一半、格式不对，或者带着高权限凭据时直接报错，不会退回自己的账号服务', () => {
  const cases: [Parameters<typeof jointBindings>[0], RegExp][] = [
    [{ HYPERDRIVE: undefined }, /HYPERDRIVE/],
    [{ MEDIA_SSO_SETTINGS: undefined }, /MEDIA_SSO_SETTINGS/],
    [{ MEDIA_SSO_SETTINGS: undefined, HYPERDRIVE: undefined }, /MEDIA_SSO_SETTINGS/],
    [{ MEDIA_SSO_SETTINGS: JSON.stringify(settings) }, /MEDIA_SSO_SETTINGS/],
    [{ MEDIA_SSO_SETTINGS: { ...settings, mode: 'password' } }, /不支持的账号模式/],
    [{ MEDIA_SSO_SETTINGS: { ...settings, url: 'http://id.example.test' } }, /地址无效/],
    ...[
      'MEDIA_SUPABASE_SERVICE_ROLE_KEY',
      'SUPABASE_SECRET_KEY',
      'SERVICE_ROLE_KEY',
      'MEDIA_INSTALLATION_BOOTSTRAP_SECRET'
    ].map((name): [Parameters<typeof jointBindings>[0], RegExp] => [{ [name]: 'private-value' }, /forbids privileged/])
  ];
  for (const [changes, message] of cases)
    assert.throws(
      () => jointDeployment(jointBindings(changes), unused),
      (error: Error) => message.test(error.message) && !error.message.includes('private-value')
    );
});

test('环境和 Node 的联合部署一致：身份走公开的 https 来源，安装、计费和桌面来源都关着', () => {
  const legacy = { fetch: () => assert.fail('不该问安装服务') };
  const { environment, origin } = jointDeployment(
    jointBindings({
      MEDIA_SUPABASE_URL: 'https://old.example.test',
      MEDIA_SUPABASE_ANON_KEY: 'sb_publishable_old',
      MEDIA_ALLOW_DESKTOP_ORIGIN: 'true',
      MEDIA_BILLING_MODE: 'test',
      MEDIA_INSTALLATION: { idFromName: name => name, get: () => legacy as never },
      MEDIA_WORKBENCH_DATABASE_URL: 'postgresql://private-value'
    }),
    unused
  );
  assert.equal(origin, mediaOrigin);
  assert.deepEqual(
    [
      environment.MEDIA_SUPABASE_URL,
      environment.MEDIA_SUPABASE_ANON_KEY,
      environment.MEDIA_ALLOW_DESKTOP_ORIGIN,
      environment.MEDIA_BILLING_MODE,
      environment.MEDIA_INSTALLATION,
      environment.MEDIA_PLATFORM_SSO?.appId
    ],
    [identityOrigin, 'sb_publishable_test', 'false', undefined, undefined, 'media-fixture']
  );
  // 业务代码用不到的连接不往下传
  for (const name of ['HYPERDRIVE', 'MEDIA_SSO_SETTINGS', 'MEDIA_WORKBENCH_DATABASE_URL'])
    assert.equal(environment[name], undefined, name);
});

test('每次调用各开一个连接，用完就关；第一次先核对数据库', async () => {
  const { connect, count } = connection('media_sso_login');
  const { environment, ready } = jointDeployment(jointBindings(), connect);
  assert.equal(await ready(), true);
  assert.equal(await concurrentImages(environment), 3);
  assert.deepEqual(await readPlatformConfiguration(environment), { revision: 0, models: [], capabilities: [] });
  assert.deepEqual(count, { opened: 3, closed: 3 });
  await assert.rejects(
    environment.MEDIA_SSO_SERVICE!.relay('media_finish_generation', { p_task: crypto.randomUUID() }),
    (error: unknown) => error instanceof ProductApiError && error.status === 404
  );
  assert.deepEqual(count, { opened: 4, closed: 4 });
});

test('连接用的是属主或没有媒体角色的账号时不处理业务，健康检查也不通过', async t => {
  const logged = t.mock.method(console, 'error', () => undefined);
  for (const user of ['postgres', 'stranger']) {
    const { connect, count } = connection(user);
    const { environment, ready } = jointDeployment(jointBindings(), connect);
    assert.equal(await ready(), false);
    await assert.rejects(
      concurrentImages(environment),
      (error: unknown) => error instanceof ProductApiError && error.status === 503
    );
    assert.deepEqual(count, { opened: 2, closed: 2 }, user);
  }
  assert.match(String(logged.mock.calls.at(-1)?.arguments[0]), /policy or connection is not ready/);
});

test('连不上数据库时健康检查不通过，业务请求回 503', async t => {
  t.mock.method(console, 'error', () => undefined);
  const { environment, ready } = jointDeployment(jointBindings(), () => Promise.reject(new Error('refused')));
  assert.equal(await ready(), false);
  await assert.rejects(
    concurrentImages(environment),
    (error: unknown) => error instanceof ProductApiError && error.status === 503
  );
});

test('0.0.33 建的库升级以后，一直开着的 Worker 不用重新发布就照常处理业务，升级之前占的积分照样结算', async () => {
  const { historicalMediaSso, historicalSql } = (await supabaseScript('historical-database.mjs')) as Record<
    'historicalMediaSso' | 'historicalSql',
    (version: number) => Promise<string>
  >;
  const { buildJointUpgrade, schemaVersion } = (await supabaseScript('build-production-supabase-bundle.mjs')) as {
    buildJointUpgrade(): Promise<{ sql: string }>;
    schemaVersion: number;
  };
  const { bindVariables, platformSchema } = (await supabaseScript('platform-standin.mjs')) as {
    bindVariables(sql: string): string;
    platformSchema: string;
  };
  const old = await emptyProject();
  const owner = '00000000-0000-4000-8000-000000000002';
  const schema = async () =>
    (await old.query(`SELECT obj_description('media_private'::regnamespace, 'pg_namespace') AS marker`)).rows;
  try {
    for (const sql of [await historicalSql(40), platformSchema, await historicalMediaSso(40), runtimeLogin])
      await old.exec(sql);
    await old.query('INSERT INTO auth.users (id, email) VALUES ($1, $2)', [owner, 'artist@example.test']);
    await old.query('INSERT INTO public.media_credit_accounts (user_id, balance) VALUES ($1, 5)', [owner]);
    const { connect } = connection('media_sso_login', old);
    const { environment, ready } = jointDeployment(jointBindings(), connect);
    const ledger = new BackendRelayCredits(environment);
    const task = (cost: number) => ({
      taskId: crypto.randomUUID(),
      ownerId: owner,
      cost,
      fingerprint: 'a'.repeat(64),
      tokenHash: 'b'.repeat(64),
      usage: { operation: 'text-to-image', modelId: 'poster', modelLabel: '海报' } as const
    });
    const [before, after] = [task(2), task(1)];
    assert.equal(await ready(), true);
    assert.equal(await ledger.reserve(before), 'reserved');
    assert.deepEqual(await schema(), [{ marker: 'aiao-media schema 40' }]);

    await old.exec(bindVariables((await buildJointUpgrade()).sql));
    assert.deepEqual(await schema(), [{ marker: `aiao-media schema ${schemaVersion}` }]);
    assert.equal(await ledger.complete(before.taskId), 'charged');
    assert.equal(await ledger.reserve(after), 'reserved');
    assert.equal(await ledger.release(after), 'released');
    assert.equal(await concurrentImages(environment), 3);
    assert.equal(await ready(), true);
    const { rows } = await old.query('SELECT balance FROM public.media_credit_accounts WHERE user_id = $1', [owner]);
    assert.deepEqual(rows, [{ balance: 3 }]);
  } finally {
    await old.close();
  }
});
