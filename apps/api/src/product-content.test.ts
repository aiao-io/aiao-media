import { starterTemplates } from '@aiao-media/api-contracts/starter-templates';
import assert from 'node:assert/strict';
import { afterEach, mock, test } from 'node:test';
import { handleAdmin } from './admin-api.ts';
import worker from './local-first-worker.ts';
import type { WorkerEnv } from './worker-env.ts';

const origin = 'https://app.example.test';
const actor = '00000000-0000-4000-8000-000000000001';
const env = {
  MEDIA_SUPABASE_URL: 'https://account.example.test',
  MEDIA_SUPABASE_ANON_KEY: 'fixture-public',
  MEDIA_SUPABASE_SERVICE_ROLE_KEY: 'fixture-server-private'
} as WorkerEnv;
const [template] = starterTemplates;

afterEach(() => mock.restoreAll());

/** 替换对账号服务的请求，返回发出过的地址。 */
function stub(answer: (url: URL, init?: RequestInit) => Response | Promise<Response>) {
  const calls: { url: URL; init?: RequestInit }[] = [];
  mock.method(globalThis, 'fetch', async (input: string, init?: RequestInit) => {
    const url = new URL(input);
    calls.push({ url, init });
    return answer(url, init);
  });
  return calls;
}
const templates = (bindings: WorkerEnv) => worker.fetch(new Request(`${origin}/api/templates`), bindings);

test('公开目录返回已发布模板，只用公开 key 读取', async () => {
  const calls = stub(() => Response.json([{ payload: template, revision: 4 }]));
  const response = await templates(env);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { templates: [{ template, revision: 4 }] });
  assert.equal(new Headers(calls[0].init?.headers).get('apikey'), 'fixture-public');
});

test('线上确实没有模板时才返回空目录', async () => {
  stub(() => Response.json([]));
  const response = await templates(env);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { templates: [] });
});

test('没有配置数据库地址或公开 key 时返回 503，不冒充空目录', async () => {
  const calls = stub(() => assert.fail('没有地址时不应该发请求'));
  for (const bindings of [
    {},
    { ...env, MEDIA_SUPABASE_URL: undefined },
    { ...env, MEDIA_SUPABASE_URL: 'http://account.example.test' },
    { ...env, MEDIA_SUPABASE_ANON_KEY: undefined }
  ] as WorkerEnv[]) {
    const response = await templates(bindings);
    assert.equal(response.status, 503);
    assert.deepEqual(await response.json(), { error: '产品服务未配置。' });
  }
  assert.equal(calls.length, 0);
});

for (const [name, answer] of [
  ['连不上数据库', () => Promise.reject(new TypeError('fetch failed'))],
  ['公开 key 不对', () => Response.json({ message: 'Invalid API key' }, { status: 401 })],
  ['没有读权限', () => Response.json({ code: '42501' }, { status: 403 })],
  ['表还没建', () => Response.json({ code: 'PGRST205' }, { status: 404 })],
  ['服务出错', () => Response.json({}, { status: 500 })],
  ['答复不是 JSON', () => new Response('<html>')],
  ['答复不是列表', () => Response.json({})],
  ['有一条模板不合格', () => Response.json([{ payload: { ...template, title: '' }, revision: 1 }])]
] as [string, () => Response | Promise<Response>][])
  test(`读取失败（${name}）返回 503，答复里没有目录`, async () => {
    stub(answer);
    const response = await templates(env);
    assert.equal(response.status, 503);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.deepEqual(await response.json(), { error: '灵感目录暂时读不到，请稍后重试。' });
  });

const admin = (path: string, method = 'GET', payload?: unknown) =>
  handleAdmin(
    new Request(`${origin}/api/admin/${path}`, {
      method,
      headers: { authorization: 'Bearer fixture-user', origin, 'content-type': 'application/json' },
      ...(payload === undefined ? {} : { body: JSON.stringify(payload) })
    }),
    env
  );
/** 通过管理员校验，其余请求交给用例。 */
const asAdmin = (answer: (url: URL) => Response) =>
  stub(url => {
    if (url.pathname === '/auth/v1/user') return Response.json({ id: actor });
    if (url.pathname === '/rest/v1/rpc/media_admin_authorized') return Response.json(true);
    return answer(url);
  });

test('旧版后台的模板保存、发布和撤下照常可用', async () => {
  const calls = asAdmin(url =>
    url.pathname === '/rest/v1/media_content_drafts' ?
      Response.json([{ payload: template, revision: 1 }])
    : Response.json({ revision: 2 })
  );
  const requestId = '10000000-0000-4000-8000-000000000001';
  for (const [path, method, payload, state] of [
    [`content/template/${template.id}`, 'PUT', { revision: 1, requestId, payload: template }, 'draft'],
    [`content/template/${template.id}/publish`, 'POST', { revision: 1, requestId }, 'active'],
    [`content/template/${template.id}/withdraw`, 'POST', { revision: 1, requestId }, 'withdrawn']
  ] as const) {
    const response = await admin(path, method, payload);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { content: { revision: 2 }, state });
    assert.equal(JSON.parse(String(calls.at(-1)?.init?.body)).p_kind, 'template');
  }
});

test('旧版后台改供应商运行策略时说明已停用，不读也不写', async () => {
  const calls = asAdmin(url => assert.fail(`不应该请求 ${url.pathname}`));
  const requestId = '10000000-0000-4000-8000-000000000001';
  for (const [path, method, payload] of [
    ['runtime', 'PUT', { revision: 0, requestId, payload: { version: 1, providers: [] } }],
    ['runtime/publish', 'POST', { revision: 1, requestId }],
    ['runtime/withdraw', 'POST', { revision: 1, requestId }]
  ] as const) {
    const response = await admin(`content/provider-policy/${path}`, method, payload);
    assert.equal(response.status, 410);
    assert.match((await response.json<{ error: string }>()).error, /供应商运行策略已停用.*没有保存.*媒体平台/);
  }
  assert.ok(calls.every(({ url }) => url.pathname.startsWith('/auth/') || url.pathname.includes('/rpc/media_admin_a')));
});

test('旧版后台的内容列表只读模板', async () => {
  const calls = asAdmin(() => Response.json([]));
  assert.deepEqual(await (await admin('content')).json(), { drafts: [], published: [] });
  const reads = calls.filter(({ url }) => url.pathname.startsWith('/rest/v1/media_'));
  assert.equal(reads.length, 2);
  assert.ok(reads.every(({ url }) => url.searchParams.get('kind') === 'eq.template'));
});
