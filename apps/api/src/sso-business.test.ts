import assert from 'node:assert/strict';
import { test } from 'node:test';
import { handleCredits } from './credits-api.ts';
import worker from './local-first-worker.ts';
import { handleRelayTask } from './relay-task-api.ts';
import type { WorkerEnv } from './worker-env.ts';

const origin = 'https://media.example.test';
const identity = 'https://id.example.test';
const owner = '00000000-0000-4000-8000-000000000001';
const task = '00000000-0000-4000-8000-000000000002';
const env: WorkerEnv = {
  MEDIA_PLATFORM_SSO: {
    mode: 'platform-sso',
    appId: 'studio',
    url: identity,
    anonKey: 'sb_publishable_test',
    loginUrl: 'https://login.example.test/',
    exchangeUrl: 'https://api.example.test/v1/apps/studio/exchange',
    oauthClientId: '00000000-0000-4000-8000-000000000003',
    redirectUris: [`${origin}/auth/callback`, `${origin}/admin/auth/callback`]
  },
  MEDIA_SUPABASE_URL: identity,
  MEDIA_SUPABASE_ANON_KEY: 'sb_publishable_test'
};
const request = (path: string, method = 'GET', token = 'current-session') =>
  new Request(origin + path, {
    method,
    headers: { origin, authorization: `Bearer ${token}`, 'x-relay-task-token': 'A'.repeat(43) }
  });

test('SSO 积分 API 以当前用户令牌验证 Media 权限并查询本人，不访问全局密钥', async t => {
  const seen: string[] = [];
  t.mock.method(globalThis, 'fetch', async (input: string, init: RequestInit) => {
    const url = new URL(input);
    const headers = new Headers(init.headers);
    assert.equal(headers.get('apikey'), 'sb_publishable_test');
    assert.match(headers.get('authorization') ?? '', /^Bearer (current-session|other-session)$/);
    seen.push(url.pathname);
    if (url.pathname === '/auth/v1/user') return Response.json({ id: owner });
    if (url.pathname === '/rest/v1/rpc/media_sso_member_authorized')
      return Response.json(headers.get('authorization') === 'Bearer current-session');
    assert.equal(url.searchParams.get('user_id'), `eq.${owner}`);
    return Response.json([]);
  });
  const denied = await handleCredits(request('/api/credits', 'GET', 'other-session'), env);
  assert.equal(denied.status, 403);
  assert.deepEqual(seen.splice(0), ['/auth/v1/user', '/rest/v1/rpc/media_sso_member_authorized']);
  const ok = await handleCredits(request('/api/credits'), env);
  assert.equal(ok.status, 200);
  assert.ok(seen.includes('/rest/v1/media_credit_ledger'));
});

test('普通用户的令牌有效也进不了管理接口，业务接口照 Media 的回答放行', async t => {
  const seen: string[] = [];
  t.mock.method(globalThis, 'fetch', async (input: string, init: RequestInit) => {
    const { pathname } = new URL(input);
    assert.equal(new Headers(init.headers).get('authorization'), 'Bearer customer-session');
    seen.push(pathname);
    if (pathname === '/auth/v1/user') return Response.json({ id: owner });
    if (pathname === '/rest/v1/rpc/media_sso_member_authorized') return Response.json(true);
    // 数据库没有把管理函数授给普通用户的角色
    if (pathname === '/rest/v1/rpc/media_admin_authorized')
      return Response.json({ code: '42501', message: 'permission denied for function' }, { status: 403 });
    return Response.json([]);
  });
  const ask = (path: string, method = 'GET') => worker.fetch(request(path, method, 'customer-session'), env);
  assert.equal((await ask('/api/credits')).status, 200);
  seen.length = 0;
  assert.equal((await ask('/api/admin/session')).status, 403);
  assert.deepEqual(seen.splice(0), ['/auth/v1/user', '/rest/v1/rpc/media_admin_authorized']);
  for (const path of ['users', `users/${owner}/credits`, 'audit', 'tasks', 'usage', 'content', 'platform-config'])
    assert.equal((await ask(`/api/admin/${path}`)).status, 404, path);
  assert.deepEqual(seen, []);
});

test('SSO 安装契约只允许读取，历史密码入口不能调用上游', async t => {
  const fetch = t.mock.method(globalThis, 'fetch', () => {
    throw new Error('unexpected upstream');
  });
  assert.equal((await worker.fetch(request('/api/installation', 'POST'), env)).status, 405);
  assert.equal((await worker.fetch(request('/api/admin/login', 'POST'), env)).status, 404);
  assert.equal(
    (await (await worker.fetch(request('/api/installation'), env)).json<{ auth: { mode: string } }>()).auth.mode,
    'platform-sso'
  );
  assert.equal(fetch.mock.callCount(), 0);
});

test('安装契约带上备案号：联合部署和本机开发都有，没配置就没有这一项', async () => {
  const filing = '京ICP备12345678号-1';
  for (const base of [env, {}]) {
    const read = async (settings: WorkerEnv) =>
      (await worker.fetch(request('/api/installation'), settings)).json<{ icpFiling?: string }>();
    assert.equal((await read({ ...base, MEDIA_ICP_FILING: filing })).icpFiling, filing);
    assert.ok(!('icpFiling' in (await read(base))));
  }
});

test('SSO 领取结果除了设备令牌还要当前 Media 会话，可信用户标识只由服务端注入', async t => {
  t.mock.method(globalThis, 'fetch', async (input: string) =>
    Response.json(input.endsWith('/user') ? { id: owner } : true)
  );
  const forward = t.mock.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
    assert.equal(new Headers(init?.headers).get('x-media-task-owner'), owner);
    return Response.json({ status: 'received' });
  });
  const configured = {
    ...env,
    RELAY_RESULTS: {} as NonNullable<WorkerEnv['RELAY_RESULTS']>,
    RELAY_TASKS: { idFromName: (name: string) => name, get: () => ({ fetch: forward }) }
  };
  const url = `/api/relay/tasks/${task}/result`;
  assert.equal(
    (
      await handleRelayTask(
        new Request(origin + url, {
          headers: { 'x-relay-task-token': 'A'.repeat(43), 'x-media-task-owner': owner }
        }),
        configured
      )
    ).status,
    401
  );
  assert.equal(forward.mock.callCount(), 0);
  assert.equal((await handleRelayTask(request(url), configured)).status, 200);
  assert.equal(forward.mock.callCount(), 1);
});
