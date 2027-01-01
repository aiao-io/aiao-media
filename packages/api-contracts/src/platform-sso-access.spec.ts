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
    expect(mediaSsoExchangeFailure('access_denied')).toBe('这个账号用不了这个应用，请换一个账号登录。');
    expect(mediaSsoExchangeFailure('sign_out_before_login')).toBe('现在登录着另一个账号，请先退出它再登录。');
    expect(mediaSsoExchangeFailure('session_revoked')).toBe('登录已过期，请重新登录。');
    expect(mediaSsoExchangeFailure('unauthenticated')).toBe('登录已过期，请重新登录。');
    expect(mediaSsoExchangeFailure('app_unavailable')).toBe('没有此应用权限，或应用已停用，请联系平台管理员。');
    expect(mediaSsoExchangeFailure('app_retired')).toBe('这个应用已经下架。');
    expect(mediaSsoExchangeFailure('network_unavailable')).toBe('现在连不上平台，请稍后重新登录。');
    expect(mediaSsoExchangeFailure('session_error')).toBe('现在连不上平台，请稍后重新登录。');
    expect(mediaSsoExchangeFailure('local_data_not_removed')).toBe(
      '另一个标签页正在处理登录，请稍后再试，或先关掉其他标签页。'
    );
    expect(mediaSsoExchangeFailure('code_expired')).toBe('登录回调已失效，请重新登录。');
  });
});

/** 平台签发的令牌：数据库角色写在里面。 */
function tokenOf(role: string) {
  const part = (value: object) =>
    btoa(JSON.stringify(value)).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
  return `${part({ alg: 'ES256', typ: 'JWT' })}.${part({ sub: tenant, role })}.Zml4dHVyZQ`;
}
describe('普通用户的应用授权', () => {
  const rpc = (name: string) => `${config.url}/rest/v1/rpc/${name}`;
  const opened = rpc('platform_can_enter_app');
  const permitted = rpc('platform_has_customer_permission');
  const member = rpc('media_sso_member_authorized');
  const ask = async (replies: Record<string, () => Response>, access: 'use' | 'admin' = 'use', role = customer) => {
    const send = vi.fn<typeof fetch>(async input => replies[String(input)]());
    const failure = await checkMediaPlatformAccess(config, tokenOf(role), access, send).then(
      () => null,
      (error: unknown) => error as Error
    );
    return { send, failure, asked: send.mock.calls.map(([input]) => String(input)) };
  };
  const customer = 'platform_customer';
  const yes = () => Response.json(true);
  const no = () => Response.json(false);
  const status = (code: number) => () => new Response('{}', { status: code });

  it('不要求有组织：Media 自己认这个账号就能用', async () => {
    const { failure, asked, send } = await ask({ [member]: yes });
    expect(failure).toBeNull();
    expect(asked).toEqual([member]);
    expect(send.mock.calls[0][1]).toMatchObject({ headers: { authorization: `Bearer ${tokenOf(customer)}` } });
  });
  it.each<[string, Record<string, () => Response>, string]>([
    ['应用不对普通用户开放', { [member]: no, [opened]: no }, '这个应用没有对你的账号开放。'],
    ['没有权限', { [member]: no, [opened]: yes, [permitted]: no }, '你的账号没有使用这个应用的权限。'],
    ['在 Media 停用了', { [member]: no, [opened]: yes, [permitted]: yes }, '你的账号在这个应用里已停用。'],
    ['登录过期', { [member]: status(401) }, '登录已过期，请重新登录。'],
    ['核对原因时登录失效', { [member]: no, [opened]: status(403) }, '登录已过期，请重新登录。']
  ])('拒绝时分清原因，不提组织和管理员：%s', async (_name, replies, message) => {
    const { failure } = await ask(replies);
    expect(failure).toBeInstanceOf(MediaAccessRefused);
    expect(failure?.message).toBe(message);
    expect(message).not.toMatch(/组织|管理员/);
  });
  it('问权限时只问使用权限，不带组织', async () => {
    const { send } = await ask({ [member]: no, [opened]: yes, [permitted]: no });
    expect(send.mock.calls.slice(1).map(([, init]) => JSON.parse(String(init?.body)) as unknown)).toEqual([
      { app_id: config.appId },
      { app_id: config.appId, permission: `${config.appId}:workspace:use` }
    ]);
  });
  it('Media 已经拒绝，只是问不到原因：仍然是拒绝，不说成一时连不上', async () => {
    for (const reason of [status(404), status(503)]) {
      const { failure } = await ask({ [member]: no, [opened]: reason });
      expect(failure).toBeInstanceOf(MediaAccessRefused);
      expect(failure?.message).toBe('你的账号现在不能使用这个应用。');
    }
  });
  it('Media 没有答复时是一时连不上，不算拒绝', async () => {
    const { failure, asked } = await ask({ [member]: status(503) });
    expect(failure).not.toBeInstanceOf(MediaAccessRefused);
    expect(failure?.message).toBe('平台授权服务暂不可用。');
    expect(asked).toEqual([member]);
  });
  it('后台一律拒绝，不发请求', async () => {
    const { failure, asked } = await ask({}, 'admin');
    expect(failure).toBeInstanceOf(MediaAccessRefused);
    expect(failure?.message).toBe('后台只给员工使用，请换员工账号登录。');
    expect(asked).toEqual([]);
  });
  it('还没同意协议的令牌什么都用不了：请他重新登录，登录时会再问', async () => {
    for (const access of ['use', 'admin'] as const) {
      const { failure, asked } = await ask({}, access, 'platform_consent_pending');
      expect(failure).toBeInstanceOf(MediaAccessRefused);
      expect(failure?.message).toBe('还没有同意用户协议，请重新登录。');
      expect(asked).toEqual([]);
    }
  });
  it('员工的令牌照旧走组织和应用权限', async () => {
    const replies = {
      [rpc('platform_get_tenant_context')]: () => Response.json({ tenant_id: tenant }),
      [rpc('platform_has_shared_app_permission')]: yes,
      [member]: yes
    };
    const { failure, asked } = await ask(replies, 'use', 'authenticated');
    expect(failure).toBeNull();
    expect(asked).toEqual(Object.keys(replies));
  });
});
