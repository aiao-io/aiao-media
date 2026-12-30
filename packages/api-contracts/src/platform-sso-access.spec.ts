import { describe, expect, it, vi } from 'vitest';
import {
  checkMediaPlatformAccess,
  MediaAccessRefused,
  mediaSsoExchangeFailure,
  type MediaPlatformSso
} from './platform-sso.ts';

const config: MediaPlatformSso = {
  mode: 'platform-sso',
  appId: 'studio-app',
  oauthClientId: '00000000-0000-4000-8000-000000000001',
  loginUrl: 'https://login.example.test/',
  exchangeUrl: 'https://api.example.test/v1/apps/studio-app/exchange',
  url: 'https://identity.example.test',
  anonKey: 'sb_publishable_fixture',
  redirectUris: ['https://media.example.test/auth/callback', 'https://media.example.test/admin/auth/callback']
};
const tenant = '00000000-0000-4000-8000-000000000002';

describe('Media 子应用授权', () => {
  it('从平台确认当前租户并检查对应的实时应用权限', async () => {
    const send = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ tenant_id: tenant }))
      .mockResolvedValueOnce(Response.json(true));
    await expect(checkMediaPlatformAccess(config, 'user-session', 'admin', send)).resolves.toBeUndefined();
    expect(send).toHaveBeenNthCalledWith(
      1,
      `${config.url}/rest/v1/rpc/platform_get_tenant_context`,
      expect.objectContaining({
        headers: expect.objectContaining({ authorization: 'Bearer user-session' }),
        redirect: 'error'
      })
    );
    expect(send).toHaveBeenNthCalledWith(
      2,
      `${config.url}/rest/v1/rpc/platform_has_shared_app_permission`,
      expect.objectContaining({
        body: JSON.stringify({ app_id: config.appId, tenant_id: tenant, permission: `${config.appId}:workspace:admin` })
      })
    );
  });
  it('没有组织、不具备子应用权限或上游故障时拒绝，不改用旧接口', async () => {
    for (const context of [Response.json({ tenant_id: null }), Response.json({}, { status: 503 })]) {
      const send = vi.fn<typeof fetch>().mockResolvedValueOnce(context);
      await expect(checkMediaPlatformAccess(config, 'user-session', 'use', send)).rejects.toThrow();
      expect(send).toHaveBeenCalledTimes(1);
    }
    const send = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ tenant_id: tenant }))
      .mockResolvedValueOnce(Response.json(false));
    await expect(checkMediaPlatformAccess(config, 'user-session', 'admin', send)).rejects.toThrow('此应用权限');
    expect(send).toHaveBeenCalledTimes(2);
  });
  it.each<[string, Response[], string]>([
    ['会话失效', [new Response('{}', { status: 401 })], '已失去此应用权限，请重新登录。'],
    ['接口拒绝', [new Response('{}', { status: 403 })], '已失去此应用权限，请重新登录。'],
    ['没有组织', [Response.json({ tenant_id: null })], '请先在平台选择有效组织。'],
    ['没有权限', [Response.json({ tenant_id: tenant }), Response.json(false)], '没有此应用权限，请联系平台管理员。']
  ])('平台明确拒绝时给出专门的错误类型：%s', async (_name, replies, message) => {
    const send = vi.fn<typeof fetch>(async () => replies.shift()!);
    const failure = await checkMediaPlatformAccess(config, 'user-session', 'use', send).catch(error => error);
    expect(failure).toBeInstanceOf(MediaAccessRefused);
    expect(failure.message).toBe(message);
  });
  it('用户端还要问 Media 自己：账号停用了，平台权限还在也算拒绝', async () => {
    const send = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ tenant_id: tenant }))
      .mockResolvedValueOnce(Response.json(true))
      .mockResolvedValueOnce(Response.json(false));
    const failure = await checkMediaPlatformAccess(config, 'user-session', 'use', send).catch(error => error);
    expect(failure).toBeInstanceOf(MediaAccessRefused);
    expect(failure.message).toBe('账号已停用或没有此应用权限，请联系平台管理员。');
    expect(send).toHaveBeenNthCalledWith(3, `${config.url}/rest/v1/rpc/media_sso_member_authorized`, expect.anything());
  });
  it.each<[string, typeof fetch]>([
    ['断网', async () => Promise.reject(new TypeError('Failed to fetch'))],
    ['平台出错', async () => new Response('{}', { status: 503 })]
  ])('只是一时连不上时不算拒绝：%s', async (_name, send) => {
    const failure = await checkMediaPlatformAccess(config, 'user-session', 'use', send).catch(error => error);
    expect(failure).toBeInstanceOf(Error);
    expect(failure).not.toBeInstanceOf(MediaAccessRefused);
  });
  it('调用方自己已经说明过的错误原样抛出，它还要按类型显示', async () => {
    const translated = new RangeError('连接不上服务，请检查网络后重试。');
    const failure = await checkMediaPlatformAccess(config, 'user-session', 'use', async () => {
      throw translated;
    }).catch(error => error);
    expect(failure).toBe(translated);
  });
  it('换会话没成的原因有固定说法，没列出来的都是回调失效', () => {
    expect(mediaSsoExchangeFailure('app_unavailable')).toBe('没有此应用权限，或应用已停用，请联系平台管理员。');
    expect(mediaSsoExchangeFailure('app_retired')).toBe('这个应用已经下架。');
    expect(mediaSsoExchangeFailure('network_unavailable')).toBe('现在连不上平台，请稍后重新登录。');
    expect(mediaSsoExchangeFailure('session_error')).toBe('现在连不上平台，请稍后重新登录。');
    expect(mediaSsoExchangeFailure('code_expired')).toBe('登录回调已失效，请重新登录。');
  });
});
