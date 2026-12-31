import assert from 'node:assert/strict';
import { test } from 'node:test';
import { identityOrigin, jointBindings, mediaOrigin } from './joint-fixtures.ts';
import { forwardCommand, WorkbenchContainer, type WorkbenchContainerContext } from './workbench-container.ts';

const connection = 'postgresql://admin_collaboration:private-value@db.example.test:5432/postgres';
const command = (path = '/collaboration-api/teams', init?: RequestInit) =>
  new Request(`${mediaOrigin}${path}`, { headers: { origin: mediaOrigin, authorization: 'Bearer session' }, ...init });

/** 容器的替身：启动后第 `ready` 次探测才开始应答；`exits` 时启动后马上退出；`version` 是已经在跑的那个的版本。 */
function container({ ready = 1, exits = false, version = '' } = {}) {
  const started: ContainerStartupOptions[] = [];
  const requests: Request[] = [];
  let probes = 0;
  let labels: Record<string, string> = { version };
  const instance = {
    running: version !== '',
    images: { service: 'registry.example.test/workbench@sha256:fixture' },
    start(options?: ContainerStartupOptions) {
      assert.equal(instance.running, false, '已经在跑的容器不能再启动');
      started.push(options!);
      labels = options!.labels!;
      instance.running = !exits;
    },
    inspect: async () => (instance.running ? { labels, image: instance.images.service } : null),
    destroy: async () => {
      instance.running = false;
      probes = 0;
    },
    setInactivityTimeout: async () => undefined,
    getTcpPort: (port: number) => {
      assert.equal(port, 8790);
      return {
        fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
          const request = new Request(input, init);
          const { pathname } = new URL(request.url);
          // 健康检查把身份服务也算进去：它断开时回 503，命令服务自己是好的
          if (pathname === '/collaboration-api/health') return Response.json({}, { status: 503 });
          if (pathname === '/collaboration-api/config') {
            if (++probes < ready) throw new Error('connection refused');
            return Response.json({ supabaseUrl: identityOrigin });
          }
          if (!instance.running) throw new Error('the container is not running');
          requests.push(request);
          return Response.json({ path: pathname });
        }
      };
    }
  };
  const ctx: WorkbenchContainerContext = { container: instance };
  return { ctx, instance, started, requests };
}
const workbench = (ctx: WorkbenchContainerContext, changes = {}) =>
  new WorkbenchContainer(
    ctx,
    jointBindings({ MEDIA_WORKBENCH_DATABASE_URL: connection, CF_VERSION_METADATA: { id: 'v2' }, ...changes }),
    { attempts: 5, intervalMs: 0 }
  );

test('第一条命令启动容器，等它就绪再转发，不管身份服务通不通；同时来的几条只启动一次', async () => {
  const { ctx, started, requests } = container({ ready: 3 });
  const service = workbench(ctx);
  const replies = await Promise.all([
    service.fetch(command()),
    service.fetch(command('/collaboration-api/workspaces/w/commands', { method: 'POST', body: '{"a":1}' }))
  ]);
  assert.deepEqual(
    replies.map(reply => reply.status),
    [200, 200]
  );
  assert.equal(started.length, 1);
  assert.deepEqual(started[0], {
    image: 'registry.example.test/workbench@sha256:fixture',
    instance: 'lite',
    enableInternet: true,
    labels: { version: 'v2' },
    env: {
      SUPABASE_URL: identityOrigin,
      SUPABASE_ANON_KEY: 'sb_publishable_test',
      ADMIN_PUBLIC_SUPABASE_URL: identityOrigin,
      ADMIN_DATABASE_URL: connection,
      ADMIN_ALLOWED_ORIGINS: mediaOrigin,
      ADMIN_API_HOST: '0.0.0.0',
      ADMIN_API_PORT: '8790'
    }
  });
  const post = requests.find(request => request.method === 'POST')!;
  assert.equal(await post.text(), '{"a":1}');
  assert.equal(new URL(requests[0].url).protocol, 'http:');
  assert.equal(requests[0].headers.get('authorization'), 'Bearer session');
  assert.equal((await service.fetch(command())).status, 200);
  assert.equal(started.length, 1);
});

test('没有连接串、起不来或一直没有就绪时马上回 502，日志里没有口令；下一条命令重新启动', async t => {
  const logged = t.mock.method(console, 'error', () => undefined);
  const missing = container();
  const unset = await workbench(missing.ctx, { MEDIA_WORKBENCH_DATABASE_URL: undefined }).fetch(command());
  assert.equal(unset.status, 502);
  assert.equal(missing.started.length, 0);

  const broken = container({ exits: true });
  const service = workbench(broken.ctx);
  for (const count of [1, 2]) {
    assert.equal((await service.fetch(command())).status, 502);
    assert.equal(broken.started.length, count);
  }

  assert.equal((await workbench(container({ ready: 99 }).ctx).fetch(command())).status, 502);
  const output = logged.mock.calls.flatMap(call => call.arguments.map(String)).join('\n');
  assert.match(output, /MEDIA_WORKBENCH_DATABASE_URL/);
  assert.match(output, /exited before it was ready/);
  assert.match(output, /did not become ready in time/);
  assert.doesNotMatch(output, /private-value|postgresql:/);
});

test('对象重新载入时，同一个版本启动的容器接着用；发布过新版本或换过连接串就换掉', async () => {
  const same = container({ version: 'v2' });
  assert.equal((await workbench(same.ctx).fetch(command())).status, 200);
  assert.equal(same.started.length, 0);
  const old = container({ version: 'v1' });
  assert.equal((await workbench(old.ctx).fetch(command())).status, 200);
  assert.deepEqual(
    old.started.map(options => options.labels),
    [{ version: 'v2' }]
  );
});

test('容器空闲退出以后，下一条命令重新启动', async () => {
  const { ctx, instance, started } = container();
  const service = workbench(ctx);
  assert.equal((await service.fetch(command())).status, 200);
  await instance.destroy();
  assert.equal((await service.fetch(command())).status, 200);
  assert.equal(started.length, 2);
});

test('一直没有就绪的容器停掉，不留在那里', async t => {
  t.mock.method(console, 'error', () => undefined);
  const { ctx, instance } = container({ ready: 99 });
  assert.equal((await workbench(ctx).fetch(command())).status, 502);
  assert.equal(instance.running, false);
});

test('只转发 config、teams、workspaces 三类路径，健康检查和别的路径外部访问不到', async () => {
  const seen: string[] = [];
  const env = jointBindings({
    MEDIA_WORKBENCH: {
      idFromName: name => name,
      get: id => ({
        fetch: async input => {
          assert.equal(id.toString(), 'workbench');
          seen.push(new URL(new Request(input).url).pathname);
          return Response.json({});
        }
      })
    }
  });
  const allowed = ['config', 'teams', 'teams/t/members', 'workspaces', 'workspaces/w/commands'];
  for (const path of allowed)
    assert.equal((await forwardCommand(command(`/collaboration-api/${path}`), env)).status, 200);
  assert.deepEqual(
    seen,
    allowed.map(path => `/collaboration-api/${path}`)
  );
  for (const path of ['health', 'teamsters', 'config/x', 'teams/../health', '', 'admin'])
    assert.equal((await forwardCommand(command(`/collaboration-api/${path}`), env)).status, 404, path);
  assert.equal(seen.length, allowed.length);
  assert.equal((await forwardCommand(command(), jointBindings())).status, 502);
});
