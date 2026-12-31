import { relayTaskTokenHeader } from '@aiao-media/api-contracts';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { jointBindings, mediaOrigin } from './joint-fixtures.ts';
import * as entry from './joint-worker.ts';
import worker, { RelayTask } from './joint-worker.ts';

const open = (path: string, env = jointBindings(), init?: RequestInit) =>
  worker.fetch(new Request(path.startsWith('http') ? path : `${mediaOrigin}${path}`, init), env);
const pages = {
  fetch: async (input: RequestInfo | URL) =>
    new URL(new Request(input).url).pathname.endsWith('/index.html') ?
      new Response('页面')
    : new Response(null, { status: 404 })
};

test('入口只有联合部署用得到的持久对象，没有安装服务', () => {
  assert.deepEqual(Object.keys(entry).sort(), ['RelayTask', 'WorkbenchContainer', 'default']);
});

test('配置不全时接口和页面都回 503，不说缺的是什么；日志写明原因', async t => {
  const logged = t.mock.method(console, 'error', () => undefined);
  const upstream = t.mock.method(globalThis, 'fetch', () => assert.fail('不该访问上游'));
  for (const changes of [
    { HYPERDRIVE: undefined },
    { MEDIA_SSO_SETTINGS: undefined },
    { MEDIA_SUPABASE_SERVICE_ROLE_KEY: 'private-value' }
  ])
    for (const path of ['/api/health', '/api/installation', '/api/credits', '/', '/admin/']) {
      const response = await open(path, jointBindings({ ...changes, ASSETS: pages }));
      assert.equal(response.status, 503, path);
      assert.doesNotMatch(await response.text(), /HYPERDRIVE|SETTINGS|private-value/);
    }
  const output = logged.mock.calls.map(call => String(call.arguments[0])).join('\n');
  assert.match(output, /HYPERDRIVE/);
  assert.match(output, /MEDIA_SSO_SETTINGS/);
  assert.doesNotMatch(output, /private-value/);
  assert.equal(upstream.mock.callCount(), 0);
});

test('只认登记过的来源；http 转到 https', async () => {
  for (const url of ['https://preview.example.test/api/health', 'https://media.example.test:8443/'])
    assert.equal((await open(url)).status, 400, url);
  const redirected = await open('http://media.example.test/create?x=1');
  assert.deepEqual([redirected.status, redirected.headers.get('location')], [308, `${mediaOrigin}/create?x=1`]);
  assert.equal((await open('http://media.example.test/api/credits', undefined, { method: 'POST' })).status, 400);
});

test('安装关着，读到的是统一登录设置；旧后台接口不开放', async () => {
  assert.equal((await open('/api/installation', undefined, { method: 'POST' })).status, 405);
  const state = await (await open('/api/installation')).json<{ initialized: boolean; auth: { mode: string } }>();
  assert.deepEqual([state.initialized, state.auth.mode], [true, 'platform-sso']);
  assert.equal((await open('/api/admin/login', undefined, { method: 'POST' })).status, 404);
});

test('数据库连不上时健康检查回 503，不缓存；命令和页面照样分开', async t => {
  t.mock.method(console, 'error', () => undefined);
  const env = jointBindings({
    HYPERDRIVE: { connectionString: 'postgresql://fixture:fixture@127.0.0.1:1/postgres' },
    ASSETS: pages
  });
  const health = await open('/api/health', env);
  assert.deepEqual([health.status, health.headers.get('cache-control')], [503, 'no-store']);
  assert.deepEqual(await health.json(), { ok: false });
  assert.equal((await open('/collaboration-api/health', env)).status, 404);
  assert.equal((await open('/collaboration-api/config', env)).status, 502);
  assert.equal(await (await open('/admin/users', env)).text(), '页面');
});

/** 一个持久对象的存储：SQL 是真的，闹钟只记时间。 */
function storage() {
  const db = new DatabaseSync(':memory:');
  const alarms: number[] = [];
  const sql = {
    exec: (query: string, ...values: (string | number | null)[]) => {
      const statement = db.prepare(query);
      return statement.columns().length ? statement.all(...values) : (statement.run(...values), []);
    }
  };
  const ctx = {
    storage: {
      sql,
      getAlarm: async () => alarms.at(-1) ?? null,
      setAlarm: async (time: number) => void alarms.push(time),
      deleteAlarm: async () => undefined,
      deleteAll: async () => undefined
    },
    waitUntil: () => undefined
  } as unknown as DurableObjectState;
  return { ctx, alarms, db };
}
const task = (env = jointBindings()) => {
  const state = storage();
  return { ...state, object: new RelayTask(state.ctx, env) };
};

test('任务对象从自己的绑定认出联合部署：没有账号标识的请求当作任务不存在', async () => {
  const { object } = task();
  const response = await object.fetch(
    new Request('https://relay-task.internal/', { headers: { [relayTaskTokenHeader]: 'A'.repeat(43) } })
  );
  assert.equal(response.status, 404);
});

test('配置有问题时任务对象不接请求，闹钟推迟再试，不会丢', async t => {
  t.mock.method(console, 'error', () => undefined);
  const { object, alarms } = task(jointBindings({ HYPERDRIVE: undefined }));
  const response = await object.fetch(new Request('https://relay-task.internal/', { method: 'PUT', body: '{}' }));
  assert.equal(response.status, 503);
  const before = Date.now();
  await object.alarm();
  assert.equal(alarms.length, 1);
  assert.ok(alarms[0] >= before + 30_000);
});
