import assert from 'node:assert/strict';
import test from 'node:test';
import { fixture, serveDatabase } from '../test/database.ts';
import { anonToken, customerToken } from '../test/rest.ts';
import { editorOf, publicKey, serviceSettings, withService, withStack } from '../test/stack.ts';
import { EditorClient, type Fields } from './editor-client.ts';
import { listenAddress, workbenchService } from './service.ts';
import type { Environment } from './settings.ts';

test('默认只监听本机的 8790，不用协作包的 8088', () => {
  assert.deepEqual(listenAddress({}), { host: '127.0.0.1', port: 8790 });
  assert.deepEqual(listenAddress({ ADMIN_API_HOST: '0.0.0.0', ADMIN_API_PORT: '9000' }), {
    host: '0.0.0.0',
    port: 9000
  });
  assert.throws(() => listenAddress({ ADMIN_API_PORT: 'http' }));
});

/** 拿这个令牌去调两半命令，各答什么状态。 */
async function statusesAt(base: string, token: string | undefined) {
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
}

test('联合部署：普通用户的令牌有效也进不了工作台，两半命令都答没有后台资格', () =>
  withStack(async ({ database, env }) => {
    const customer = await database.exclusive(db => fixture.account(db, 'customer'));
    await withService(env, async base => {
      assert.deepEqual(await statusesAt(base, customerToken(customer)), [403, 403]);
    });
  }, fixture.jointProject));

test('两半命令都分清令牌无效、没有后台资格和暂时判断不了', () =>
  withStack(async ({ database, rest, env }) => {
    const { admin, visitor, disabled } = await database.exclusive(async db => ({
      admin: await fixture.account(db, 'admin', { admin: true }),
      visitor: await fixture.account(db, 'visitor'),
      disabled: await fixture.account(db, 'disabled', { admin: true, disabled: true })
    }));
    await withService(env, async base => {
      const statuses = (token: string | undefined) => statusesAt(base, token);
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

const bodyLimit = 4 * 1024 * 1024;

test('推送：接近 4 MiB 的照常收下，超过的回 413，什么都不留下', () =>
  withStack(async stack => {
    const admin = await stack.database.exclusive(async db => {
      const user = await fixture.account(db, 'admin');
      await fixture.initialize(db, user);
      return user;
    });
    await withService(stack.env, async base => {
      let sent = 0;
      const client = new EditorClient({
        commands: `${base}/collaboration-api`,
        teamId: 'aiao-media',
        userId: admin,
        token: admin,
        fetch: (url, init) => {
          sent = Buffer.byteLength(String(init?.body));
          return fetch(url, init);
        }
      });
      const start = await editorOf(stack, base, admin).latest();
      /** 一次新建 `count` 条正文写满一万字的模板，每条约 31 KB。 */
      const push = (name: string, count: number) => {
        const records = Array.from({ length: count }, (_, index) => {
          const key = `${name}-${index}`;
          return [key, fixture.template(key, { prompt: '杯'.repeat(10_000) }) as Fields] as const;
        });
        return client.push(client.branch(name, start), new Map(records), name);
      };
      const pushed = () =>
        stack.database.exclusive(async db =>
          (await fixture.rows(db, "SELECT message FROM rx_team.commits WHERE parent_ids <> '{}'")).map(
            row => row['message']
          )
        );

      await push('under', 135);
      assert.ok(sent > bodyLimit * 0.98 && sent < bodyLimit, String(sent));
      await assert.rejects(push('over', 140), { name: 'CommandRefused', status: 413, code: 'limit' });
      // 入口放行到 5 MiB，所以这一段到得了服务
      assert.ok(sent > bodyLimit && sent < 5 * 1024 * 1024, String(sent));
      assert.deepEqual(await pushed(), ['under']);
    });
  }));

test('其余命令：正好 4 MiB 的请求体整个收下，多一个字节就拒绝', () =>
  withStack(async ({ database, env }) => {
    const admin = await database.exclusive(db => fixture.account(db, 'admin', { admin: true }));
    await withService(env, async base => {
      const post = async (size: number) => {
        const [head, tail] = ['{"type":"', '"}'];
        const response = await fetch(`${base}/collaboration-api/workspaces/aiao-media/media/commands`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${admin}` },
          body: head + 'x'.repeat(size - head.length - tail.length) + tail
        });
        return ((await response.json()) as { message: string }).message;
      };
      // 解析完才知道没有这个命令
      assert.equal(await post(bodyLimit), '操作不受支持');
      assert.equal(await post(bodyLimit + 1), '请求不能超过 4 MiB');
    });
  }));

test('授权函数被换回默认，或者角色多了权限，服务不启动并说明是哪一条', () =>
  withStack(async ({ database, env }) => {
    await database.exclusive(db => db.exec('GRANT SELECT ON public.media_accounts TO admin_collaboration'));
    await assert.rejects(workbenchService(env), (error: Error & { problems: string[] }) => {
      assert.match(error.message, /命令服务不启动/);
      assert.ok(error.problems.includes('admin_collaboration 多了一项权限：public.media_accounts SELECT'));
      return true;
    });
    await database.exclusive(async db => {
      await db.exec('REVOKE SELECT ON public.media_accounts FROM admin_collaboration');
      await fixture.resetCallerGrants(db);
    });
    await assert.rejects(workbenchService(env), (error: Error & { problems: string[] }) => {
      assert.ok(error.problems.some(problem => problem.startsWith('public.rx_caller_grants() 不是协作包的版本')));
      return true;
    });
  }));

test('还没装工作台、连不上数据库时不启动', async () => {
  const database = await serveDatabase(await fixture.mediaProject());
  const env = serviceSettings(database, 'http://127.0.0.1:1');
  try {
    await assert.rejects(workbenchService(env), { code: '28P01' });
    // 角色有了、媒体的 SQL 还没装
    await database.exclusive(db => db.exec('CREATE ROLE admin_collaboration LOGIN'));
    await assert.rejects(workbenchService(env), { message: '数据库里没有工作台，或者版本太旧：先运行 install' });
  } finally {
    await database.close();
  }
  await assert.rejects(workbenchService(env), { code: 'ECONNREFUSED' });
});

test('数据库用户、公开 key 不对或缺设置时不启动，说明里没有口令', async () => {
  const env: Environment = {
    SUPABASE_URL: 'http://127.0.0.1:1',
    SUPABASE_ANON_KEY: publicKey(),
    ADMIN_DATABASE_URL: 'postgres://admin_collaboration:hidden@127.0.0.1:1/postgres',
    ADMIN_ALLOWED_ORIGINS: 'https://media.example.test'
  };
  const refused: [Environment, RegExp][] = [
    [{ ADMIN_DATABASE_URL: 'postgres://postgres:hidden@127.0.0.1:1/postgres' }, /必须使用协作专用数据库角色/],
    [{ ADMIN_DATABASE_URL: 'postgres://supabase_admin:hidden@127.0.0.1:1/postgres' }, /必须使用协作专用数据库角色/],
    [{ SUPABASE_ANON_KEY: publicKey('service_role') }, /必须是公开 anon 或 publishable key/],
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
