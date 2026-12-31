import type { PGlite } from '@electric-sql/pglite';
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { jointDeployment, type Connect } from './joint-deployment.ts';
import { identityOrigin, jointBindings, mediaOrigin, settings } from './joint-fixtures.ts';
import { readPlatformConfiguration } from './platform-config.ts';
import { ProductApiError } from './product-http.ts';
import { concurrentImages } from './relay-credits.ts';

const unused: Connect = () => assert.fail('不该连接数据库');

/** 装好联合部署授权的数据库，加上运行时登录和一个没有媒体角色的登录。 */
let db: PGlite;
before(async () => {
  const fixture = (await import(new URL('../../../scripts/supabase/workbench-fixture.mjs', import.meta.url).href)) as {
    jointProject(): Promise<PGlite>;
  };
  db = await fixture.jointProject();
  await db.exec(`
    CREATE ROLE media_sso_login LOGIN INHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
    GRANT media_sso_runtime TO media_sso_login;
    CREATE ROLE stranger LOGIN NOSUPERUSER;
  `);
});
after(() => db.close());

/** 以某个登录账号连接，记下开了几个、关了几个。 */
function connection(user: string) {
  const count = { opened: 0, closed: 0 };
  const connect: Connect = async (_binding, work) => {
    count.opened++;
    await db.exec(`SET SESSION AUTHORIZATION "${user}"`);
    try {
      return await work(db);
    } finally {
      await db.exec('RESET SESSION AUTHORIZATION');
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
