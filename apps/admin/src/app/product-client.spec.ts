import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ProductClient, type ProductAuthorization } from './product-client';

const userId = '10000000-0000-4000-8000-000000000001';
const access = {
  config: { url: 'https://account.example', anonKey: 'fixture-public-key' },
  userId,
  session: { access_token: 'fixture-session' }
} as ProductAuthorization;
const respond = (value: unknown, status = 200) =>
  vi.mocked(fetch).mockResolvedValue(new Response(JSON.stringify(value), { status }));
const rpc = (name: string) => `https://account.example/rest/v1/rpc/${name}`;
const requestId = '10000000-0000-4000-8000-000000000009';
const change = { action: 'update', entry: { target: { modelId: 'voice' }, changes: { credits: 3 } } } as const;
beforeEach(() => vi.stubGlobal('fetch', vi.fn()));
afterEach(() => vi.unstubAllGlobals());

describe('请求的授权和失败说明', () => {
  it('每次请求都重新取当前会话，不带 Cookie、不缓存、不跟随跳转', async () => {
    const authorize = vi.fn(async () => access);
    const client = new ProductClient(authorize);
    respond({ revision: 1, models: [], capabilities: [] });
    expect(await client.authorization()).toBe(access);
    await client.platformConfiguration();
    expect(authorize).toHaveBeenCalledTimes(2);
    expect(fetch).toHaveBeenCalledExactlyOnceWith(
      rpc('media_admin_platform_configuration_self_read'),
      expect.objectContaining({
        method: 'POST',
        headers: {
          apikey: 'fixture-public-key',
          authorization: 'Bearer fixture-session',
          'content-type': 'application/json'
        },
        body: '{}',
        credentials: 'omit',
        referrerPolicy: 'no-referrer',
        redirect: 'error',
        cache: 'no-store'
      })
    );
  });

  it.each([
    [401, '账号或权限已失效'],
    [403, '账号或权限已失效'],
    [402, '可用积分不足'],
    [409, '数据版本已变化'],
    [500, '产品服务暂不可用']
  ] as const)('HTTP %i 只显示说明，不带出上游原文', async (status, message) => {
    respond({ secret: 'private-upstream' }, status);
    const failure = new ProductClient(async () => access).platformConfiguration();
    await expect(failure).rejects.toMatchObject({ status, message: expect.stringContaining(message) });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it.each(['40001', '23505', '23514', 'PT409'])('数据库冲突码 %s 按版本冲突报告，不显示成服务不可用', async code => {
    respond({ code, message: 'Config revision conflict', details: 'private-upstream' }, code === 'PT409' ? 409 : 500);
    const failure = new ProductClient(async () => access).savePlatformCapability(1, requestId, change);
    await expect(failure).rejects.toMatchObject({ status: 409, message: '数据版本已变化，请重试。' });
  });

  it('请求被数据库拒绝（400）时说明内容或状态不允许，不泄露上游原文', async () => {
    respond({ code: '22023', message: 'Invalid catalog', details: 'private-upstream' }, 400);
    const failure = new ProductClient(async () => access).savePlatformCapability(1, requestId, change);
    await expect(failure).rejects.toMatchObject({
      status: 400,
      message: '请求被拒绝：内容无效，或当前状态不允许该操作。'
    });
  });
});

describe('媒体平台配置', () => {
  it('单条操作直接提交给已登录管理员 RPC', async () => {
    respond({ revision: 2 });
    await new ProductClient(async () => access).savePlatformCapability(1, requestId, change);
    expect(fetch).toHaveBeenCalledWith(
      rpc('media_admin_platform_configuration_self_write'),
      expect.objectContaining({ body: JSON.stringify({ p_revision: 1, p_request_id: requestId, p_change: change }) })
    );
  });

  it('单独保存媒体目录时向数据库传递留空标记', async () => {
    respond({ revision: 2 });
    await new ProductClient(async () => access).savePlatformCatalog(1, requestId, { models: null, capabilities: [] });
    expect(fetch).toHaveBeenCalledWith(
      rpc('media_admin_platform_configuration_self_write'),
      expect.objectContaining({
        body: JSON.stringify({ p_revision: 1, p_request_id: requestId, p_models: null, p_capabilities: [] })
      })
    );
  });
});

describe('管理员自己的资料', () => {
  it.each([
    [undefined, 'media_console_account'],
    ['platform-sso', 'media_sso_admin_account']
  ] as const)('账号身份：登录方式 %s 用 %s', async (mode, name) => {
    const identity = {
      userId,
      email: 'owner@example.test',
      createdAt: '2026-12-01T00:00:00Z',
      lastSignInAt: null,
      role: 'admin',
      workbench: true
    };
    const client = new ProductClient(async () => ({ ...access, config: { ...access.config, mode } }));
    respond(identity);
    expect(await client.adminAccountIdentity()).toEqual(identity);
    expect(fetch).toHaveBeenCalledWith(rpc(name), expect.objectContaining({ method: 'POST', body: '{}' }));
    respond({ ...identity, userId: 'other' });
    await expect(client.adminAccountIdentity()).rejects.toThrow('账号身份回执无效');
  });

  const profile = {
    userId,
    displayName: '管理员',
    revision: 1,
    updatedAt: '2026-11-15T00:00:00Z',
    adminEnabled: true,
    accessDisabled: false
  };
  it('普通 JWT 通过受保护 RPC 读取和保存名称，携带 CAS 与幂等标识', async () => {
    const client = new ProductClient(async () => access);
    respond(profile);
    expect(await client.adminProfile()).toEqual(profile);
    expect(fetch).toHaveBeenLastCalledWith(
      'https://account.example/rest/v1/rpc/media_admin_profile',
      expect.objectContaining({ method: 'POST', body: '{}' })
    );
    respond(profile);
    expect(await client.saveAdminProfile(' 管理员 ', 0, requestId)).toEqual(profile);
    expect(fetch).toHaveBeenLastCalledWith(
      'https://account.example/rest/v1/rpc/media_admin_update_profile',
      expect.objectContaining({
        body: JSON.stringify({ p_display_name: '管理员', p_expected_revision: 0, p_request_id: requestId })
      })
    );
  });

  it('拒绝串号保存回执及无效名称', async () => {
    const client = new ProductClient(async () => access);
    await expect(client.saveAdminProfile(' ', 0, 'operation')).rejects.toThrow();
    expect(fetch).not.toHaveBeenCalled();
    respond({ ...profile, userId: 'other' });
    await expect(client.adminProfile()).rejects.toThrow();
  });
});

it('授权期间切换账号会停止测试账本写入，同一账号只请求本机同源 API', async () => {
  const client = new ProductClient(async () => access);
  respond({ ok: true });
  await expect(client.billing('previous-user', 'admin/refund', {})).rejects.toThrow('账号');
  expect(fetch).not.toHaveBeenCalled();
  await client.billing(userId, 'admin/refund', {});
  expect(fetch).toHaveBeenCalledWith('/api/platform/admin/refund', expect.objectContaining({ method: 'POST' }));
});
