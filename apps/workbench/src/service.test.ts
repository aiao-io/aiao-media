import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import { fixture, serveDatabase, type TestDatabase } from '../test/database.ts';
import { anonToken, serveRest, type TestRest } from '../test/rest.ts';
import { listenAddress, workbenchService } from './service.ts';
import type { Environment } from './settings.ts';

const encoded = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
/** 只看声明，签名是假的：服务不验它，网关才验。 */
const key = (role: string) => `${encoded({ alg: 'HS256' })}.${encoded({ role })}.x`;

const settings = (database: TestDatabase, rest: { url: string }): Environment => ({
  SUPABASE_URL: rest.url,
  SUPABASE_ANON_KEY: key('anon'),
  ADMIN_DATABASE_URL: database.url('admin_collaboration'),
  ADMIN_ALLOWED_ORIGINS: 'https://media.example.test'
});

async function withStack(work: (stack: { database: TestDatabase; rest: TestRest; env: Environment }) => Promise<void>) {
  const database = await serveDatabase(await fixture.installedProject());
  const rest = await serveRest(database);
  try {
    await work({ database, rest, env: settings(database, rest) });
  } finally {
    await rest.close();
    await database.close();
  }
}

async function withService(env: Environment, work: (base: string) => Promise<void>) {
  const { server, close } = await workbenchService(env);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    await work(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
  } finally {
    await close();
  }
}

test('默认只监听本机的 8790，不用协作包的 8088', () => {
  assert.deepEqual(listenAddress({}), { host: '127.0.0.1', port: 8790 });
  assert.deepEqual(listenAddress({ ADMIN_API_HOST: '0.0.0.0', ADMIN_API_PORT: '9000' }), {
    host: '0.0.0.0',
    port: 9000
  });
  assert.throws(() => listenAddress({ ADMIN_API_PORT: 'http' }));
});

test('两半命令都分清令牌无效、没有后台资格和暂时判断不了', () =>
  withStack(async ({ database, rest, env }) => {
    const { admin, visitor, disabled } = await database.exclusive(async db => ({
      admin: await fixture.account(db, 'admin', { admin: true }),
      visitor: await fixture.account(db, 'visitor'),
      disabled: await fixture.account(db, 'disabled', { admin: true, disabled: true })
    }));
    await withService(env, async base => {
      const statuses = async (token: string | undefined) => {
        const headers: Record<string, string> = {
          'content-type': 'application/json',
          ...(token ? { authorization: `Bearer ${token}` } : {})
        };
        const team = await fetch(`${base}/collaboration-api/teams/aiao-media/apps/media/workbench`, { headers });
        const command = await fetch(`${base}/collaboration-api/workspaces/aiao-media/media/commands`, {
          method: 'POST',
          headers,
          body: JSON.stringify({ type: 'read_notice', operationId: 'op-1', id: 'n-1' })
        });
        return [team.status, command.status];
      };
      assert.deepEqual(await statuses(undefined), [401, 401]);
      assert.deepEqual(await statuses('expired'), [401, 401]);
      assert.deepEqual(await statuses(anonToken), [401, 401]);
      assert.deepEqual(await statuses(visitor), [403, 403]);
      assert.deepEqual(await statuses(disabled), [403, 403]);
      // 过了令牌这一关：工作台还没建，两边各按自己的规则回答，但都不是上面三种
      for (const status of await statuses(admin)) assert.ok(![401, 503].includes(status), String(status));

      await rest.close();
      assert.deepEqual(await statuses(admin), [503, 503]);
      assert.deepEqual(await statuses(visitor), [503, 503]);
    });
  }));

test('公开配置不含服务端的东西，没有商品目录接口，健康检查看得到数据库', () =>
  withStack(async ({ database, env }) => {
    const admin = await database.exclusive(db => fixture.account(db, 'admin', { admin: true }));
    await withService(env, async base => {
      const config = await (await fetch(`${base}/collaboration-api/config`)).text();
      assert.match(config, /supabaseUrl/);
      assert.doesNotMatch(config, /admin_collaboration|postgres:/);
      for (const path of ['manifest', 'snapshot']) {
        const response = await fetch(`${base}/collaboration-api/catalog/${path}`, {
          headers: { authorization: `Bearer ${admin}` }
        });
        // 协作包把「没有这个接口」归到 409
        assert.equal(((await response.json()) as { error: string }).error, 'not_found');
      }
      const health = await fetch(`${base}/health`);
      assert.equal(health.status, 200, await health.text());
    });
  }));

test('权限函数被换回默认，或者角色多了权限，服务不启动并说明是哪一条', () =>
  withStack(async ({ database, env }) => {
    await database.exclusive(db => db.exec('GRANT SELECT ON public.media_accounts TO admin_collaboration'));
    await assert.rejects(workbenchService(env), (error: Error & { problems: string[] }) => {
      assert.match(error.message, /命令服务不启动/);
      assert.ok(error.problems.includes('admin_collaboration 多了一项权限：public.media_accounts SELECT'));
      return true;
    });
    await database.exclusive(async db => {
      await db.exec('REVOKE SELECT ON public.media_accounts FROM admin_collaboration');
      await fixture.run(db, await fixture.packageMigration('_team_grants'));
    });
    await assert.rejects(workbenchService(env), (error: Error & { problems: string[] }) => {
      assert.ok(error.problems.includes('public.rx_caller_grants() 不是媒体版本'));
      return true;
    });
  }));

test('还没装工作台、连不上数据库时不启动', async () => {
  const database = await serveDatabase(await fixture.mediaProject());
  const env = settings(database, { url: 'http://127.0.0.1:1' });
  // 真的数据库里这时连角色都没有；这里先建出来，走到查函数的那一步
  await database.exclusive(db => db.exec('CREATE ROLE admin_collaboration'));
  await assert.rejects(workbenchService(env), { message: '数据库里没有工作台，或者版本太旧：先运行 install' });
  await database.close();
  await assert.rejects(workbenchService(env), { code: 'ECONNREFUSED' });
});

test('数据库用户、公开 key 不对或缺设置时不启动，说明里没有口令', async () => {
  const env: Environment = {
    SUPABASE_URL: 'http://127.0.0.1:1',
    SUPABASE_ANON_KEY: key('anon'),
    ADMIN_DATABASE_URL: 'postgres://admin_collaboration:hidden@127.0.0.1:1/postgres',
    ADMIN_ALLOWED_ORIGINS: 'https://media.example.test'
  };
  const refused: [Environment, RegExp][] = [
    [{ ADMIN_DATABASE_URL: 'postgres://postgres:hidden@127.0.0.1:1/postgres' }, /必须使用协作专用数据库角色/],
    [{ ADMIN_DATABASE_URL: 'postgres://supabase_admin:hidden@127.0.0.1:1/postgres' }, /必须使用协作专用数据库角色/],
    [{ SUPABASE_ANON_KEY: key('service_role') }, /必须是公开 anon 或 publishable key/],
    [{ SUPABASE_ANON_KEY: 'sb_secret_hidden' }, /必须是公开 anon 或 publishable key/],
    [{ SUPABASE_URL: '' }, /SUPABASE_URL/],
    [{ SUPABASE_ANON_KEY: undefined }, /SUPABASE_ANON_KEY/],
    [{ ADMIN_DATABASE_URL: undefined }, /ADMIN_DATABASE_URL/],
    [{ ADMIN_ALLOWED_ORIGINS: undefined }, /ADMIN_ALLOWED_ORIGINS/]
  ];
  for (const [change, reason] of refused)
    await assert.rejects(workbenchService({ ...env, ...change }), (error: Error) => {
      assert.match(error.message, reason);
      assert.doesNotMatch(error.message, /hidden/);
      return true;
    });
});
