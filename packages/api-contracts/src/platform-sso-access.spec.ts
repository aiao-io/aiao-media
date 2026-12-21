import { describe, expect, it, vi } from 'vitest';
import { checkMediaPlatformAccess, type MediaPlatformSso } from './platform-sso.ts';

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
});
