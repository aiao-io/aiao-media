import type { TaskReport } from '@aiao-media/api-contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ProductClient } from './product-client';
import type { ProductAuthorization } from './supabase-auth';

const userId = '10000000-0000-4000-8000-000000000001';
const access = {
  config: { url: 'https://account.example', anonKey: 'fixture-public-key' },
  userId,
  session: { access_token: 'fixture-session' }
} as ProductAuthorization;
const workspace = { id: 'workspace', owner_id: userId, request_id: 'operation', created: true };
const report: TaskReport = {
  id: '10000000-0000-4000-8000-000000000002',
  taskId: '10000000-0000-4000-8000-000000000003',
  workspaceId: userId,
  model: 'fixture-model',
  providerId: '10000000-0000-4000-8000-000000000004',
  channel: 'direct',
  status: 'completed',
  startedAt: '2026-10-25T00:00:00Z',
  source: 'application',
  requestCount: 1,
  providerUnits: null,
  verifiedCost: null,
  currency: null
};
const respond = (value: unknown, status = 200) =>
  vi.mocked(fetch).mockResolvedValue(new Response(JSON.stringify(value), { status }));
beforeEach(() => vi.stubGlobal('fetch', vi.fn()));
afterEach(() => vi.unstubAllGlobals());

describe('product authorization and response boundaries', () => {
  it('uses the current verified session for each administrative request', async () => {
    const authorize = vi.fn(async () => access);
    const client = new ProductClient(authorize);
    respond({ allowed: true });
    expect(await client.authorization()).toBe(access);
    await client.admin('users?page=1', 'PATCH', { revision: 2 });
    expect(authorize).toHaveBeenCalledTimes(2);
    expect(fetch).toHaveBeenCalledWith(
      '/api/admin/users?page=1',
      expect.objectContaining({
        method: 'PATCH',
        headers: { authorization: 'Bearer fixture-session', 'content-type': 'application/json' },
        body: '{"revision":2}',
        credentials: 'omit',
        referrerPolicy: 'no-referrer',
        redirect: 'error',
        cache: 'no-store'
      })
    );
  });

  it.each(['/session', 'session<script>', 'users#fragment', 'users\nheader'])(
    'rejects invalid administrative path %s before requesting authorization',
    async path => {
      const authorize = vi.fn(async () => access);
      await expect(new ProductClient(authorize).admin(path)).rejects.toThrow('路径无效');
      expect(authorize).not.toHaveBeenCalled();
      expect(fetch).not.toHaveBeenCalled();
    }
  );

  it('does not send an administrative request if verification fails', async () => {
    const client = new ProductClient(async () => {
      throw new Error('unverified');
    });
    await expect(client.admin('session')).rejects.toThrow('unverified');
    expect(fetch).not.toHaveBeenCalled();
  });

  it('reads only the authorized owner workspace and allowlists receipt fields', async () => {
    respond([{ ...workspace, private: 'omitted' }]);
    const client = new ProductClient(async () => access);
    expect(await client.ownWorkspace(access)).toEqual(workspace);
    expect(fetch).toHaveBeenCalledWith(
      `https://account.example/rest/v1/media_workspaces?select=id,owner_id,request_id&owner_id=eq.${userId}`,
      expect.objectContaining({
        method: 'GET',
        headers: {
          apikey: 'fixture-public-key',
          authorization: 'Bearer fixture-session',
          'content-type': 'application/json'
        }
      })
    );
    respond([]);
    expect(await client.ownWorkspace(access)).toBeNull();
  });

  it.each([{}, [workspace, workspace], [null], [{ ...workspace, owner_id: 'other-user' }], [{ owner_id: userId }]])(
    'rejects ambiguous or mismatched workspace receipts',
    async value => {
      respond(value);
      await expect(new ProductClient(async () => access).ownWorkspace(access)).rejects.toThrow();
    }
  );

  it('sends the same explicit operation ID when ensuring a remote workspace', async () => {
    respond(workspace);
    const client = new ProductClient(async () => access);
    expect(await client.ensureWorkspace(access, 'operation')).toEqual(workspace);
    expect(fetch).toHaveBeenCalledWith(
      'https://account.example/rest/v1/rpc/media_ensure_workspace',
      expect.objectContaining({
        method: 'POST',
        body: '{"p_request_id":"operation"}'
      })
    );
  });

  it('validates task reports before dispatch and checks the returned IDs', async () => {
    const client = new ProductClient(async () => access);
    respond([report.id]);
    expect(await client.submitReports(access, [report])).toEqual([report.id]);
    expect(fetch).toHaveBeenCalledWith(
      'https://account.example/rest/v1/rpc/media_submit_task_reports',
      expect.objectContaining({ method: 'POST' })
    );
    respond({ unexpected: true });
    await expect(client.submitReports(access, [report])).rejects.toThrow('回执无效');
    respond([12]);
    await expect(client.submitReports(access, [report])).rejects.toThrow('回执无效');
    vi.mocked(fetch).mockClear();
    await expect(client.submitReports(access, [{ ...report, requestCount: -1 }])).rejects.toThrow();
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each([
    [401, '账号或权限已失效'],
    [403, '账号或权限已失效'],
    [402, '可用积分不足'],
    [409, '数据版本已变化'],
    [500, '产品服务暂不可用']
  ] as const)('redacts HTTP %i failures and preserves the local copy', async (status, message) => {
    respond({ secret: 'private-upstream' }, status);
    await expect(new ProductClient(async () => access).admin('session')).rejects.toThrow(message);
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});

it.each<[string, () => Promise<Response>]>([
  ['断网', () => Promise.reject(new TypeError('Failed to fetch'))],
  ['超时', () => Promise.reject(new DOMException('signal timed out', 'TimeoutError'))],
  ['回答的不是数据', async () => new Response('<html>', { status: 200 })]
])('产品服务%s时说中文原因', async (_name, broken) => {
  vi.mocked(fetch).mockImplementation(broken);
  await expect(new ProductClient(async () => access).credits()).rejects.toThrow('产品服务暂不可用，原数据保留。');
});

it('积分查询逐次验证当前会话，只传流水游标并禁止缓存', async () => {
  const authorize = vi.fn(async () => access);
  const client = new ProductClient(authorize);
  respond({ account: { balance: 8, reserved: 1, available: 7 }, entries: [] });
  await client.credits();
  respond({ account: { balance: 8, reserved: 1, available: 7 }, entries: [] });
  await client.credits(71);
  expect(authorize).toHaveBeenCalledTimes(2);
  expect(fetch).toHaveBeenLastCalledWith(
    '/api/credits?before=71',
    expect.objectContaining({
      method: 'GET',
      headers: { authorization: 'Bearer fixture-session' },
      cache: 'no-store',
      redirect: 'error',
      credentials: 'omit'
    })
  );
});

it('授权期间切换账号会停止测试账本写入，同一账号只请求本机同源 API', async () => {
  const client = new ProductClient(async () => access);
  respond({ ok: true });
  await expect(client.billing('previous-user', 'checkout', {})).rejects.toThrow('账号');
  expect(fetch).not.toHaveBeenCalled();
  await client.billing(userId, 'checkout', {});
  expect(fetch).toHaveBeenCalledWith('/api/platform/checkout', expect.objectContaining({ method: 'POST' }));
});

describe('带账号令牌的请求因为没有权限被拒', () => {
  const storageDenied = () => Response.json({ statusCode: '403', code: 'AccessDenied' }, { status: 400 });

  it.each<[string, () => Response]>([
    ['401', () => new Response('{}', { status: 401 })],
    ['403', () => new Response('{}', { status: 403 })],
    ['存储服务用 400 答的没有权限', storageDenied]
  ])('%s：说一声，答复原样交给调用方', async (_name, answer) => {
    const denied = vi.fn();
    const client = new ProductClient(async () => access, denied);
    vi.mocked(fetch).mockImplementation(async () => answer());
    const response = await client.send('https://account.example/storage/v1/object', { method: 'POST' });
    expect(fetch).toHaveBeenCalledWith('https://account.example/storage/v1/object', { method: 'POST' });
    expect(await response.text()).toBe(await answer().text());
    expect(denied).toHaveBeenCalledOnce();
    await expect(client.credits()).rejects.toThrow();
    expect(denied).toHaveBeenCalledTimes(2);
  });

  it.each([200, 400, 402, 404, 409, 429, 500, 503])('HTTP %i 不是没有权限，不说', async status => {
    const denied = vi.fn();
    respond({}, status);
    await new ProductClient(async () => access, denied).credits().catch(() => undefined);
    expect(fetch).toHaveBeenCalledOnce();
    expect(denied).not.toHaveBeenCalled();
  });

  it('断网不是没有权限，不说', async () => {
    const denied = vi.fn();
    vi.mocked(fetch).mockRejectedValue(new TypeError('Failed to fetch'));
    await expect(new ProductClient(async () => access, denied).credits()).rejects.toThrow('产品服务暂不可用');
    expect(denied).not.toHaveBeenCalled();
  });
});
