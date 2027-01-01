import { MediaAccessRefused } from '@aiao-media/api-contracts';
import type { AuthChangeEvent, Session, User } from '@supabase/supabase-js';
import { webcrypto } from 'node:crypto';
import { locks } from 'node:worker_threads';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SupabaseAuthClient, authStorageKey, type SupabaseAuthPort } from './supabase-auth';
import { readSupabaseAuthConfig, validateSupabaseAuthConfig, type SupabaseAuthConfig } from './supabase-auth-config';

const config = {
  url: 'https://project.supabase.co',
  anonKey: 'sb_publishable_fixture'
};
const user = { id: 'account-a', email: 'creator@example.com' } as User;
function session(): Session {
  return {
    access_token: 'fixture-access',
    refresh_token: 'fixture-refresh',
    token_type: 'bearer',
    expires_in: 3600,
    expires_at: Math.floor(Date.now() / 1000) + 3600,
    user
  };
}
function setup(target: SupabaseAuthConfig = config) {
  let notify: (event: AuthChangeEvent, session: Session | null) => void = () => undefined;
  const unsubscribe = vi.fn();
  const port = {
    getSession: vi.fn(async () => ({
      data: { session: session() },
      error: null
    })),
    getUser: vi.fn(async () => ({ data: { user }, error: null })),
    signInWithPassword: vi.fn(async () => ({
      data: { session: session(), user },
      error: null
    })),
    signUp: vi.fn(async () => ({
      data: { session: null as Session | null, user },
      error: null
    })),
    signOut: vi.fn(async () => ({ error: null })),
    stopAutoRefresh: vi.fn(async () => undefined),
    onAuthStateChange: vi.fn((callback: typeof notify) => {
      notify = callback;
      return { data: { subscription: { unsubscribe } } };
    })
  };
  const client = new SupabaseAuthClient(target, async () => port as unknown as SupabaseAuthPort);
  return {
    port,
    client,
    unsubscribe,
    emit: (event: AuthChangeEvent, value = session()) => notify(event, event === 'SIGNED_OUT' ? null : value)
  };
}
const clients: SupabaseAuthClient[] = [];
const settled = () => new Promise(resolve => setTimeout(resolve, 100));
afterEach(() => {
  for (const client of clients.splice(0)) client.dispose();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});
function fixture(target?: SupabaseAuthConfig) {
  const result = setup(target);
  clients.push(result.client);
  return result;
}

describe('optional account configuration', () => {
  it('disables accounts without configuration and rejects unsafe URLs and privileged keys', () => {
    expect(readSupabaseAuthConfig({})).toBeNull();
    expect(readSupabaseAuthConfig({ __AIAO_SUPABASE_CONFIG__: config })).toEqual(config);
    const service = `eyJhbGciOiJIUzI1NiJ9.${btoa(JSON.stringify({ role: 'service_role' }))}.signature`;
    for (const value of [
      { ...config, url: 'http://project.supabase.co' },
      { ...config, url: 'http://localhost.example.com' },
      { ...config, url: 'http://192.168.1.2:54321' },
      { ...config, url: 'https://user:password@project.supabase.co' },
      { ...config, url: 'https://project.supabase.co/path' },
      { ...config, anonKey: service },
      { ...config, anonKey: 'sb_secret_fixture' }
    ])
      expect(() => validateSupabaseAuthConfig(value)).toThrow();
    expect(authStorageKey(config)).not.toBe(authStorageKey({ ...config, url: 'https://other.supabase.co' }));
  });
});

describe('account session boundary', () => {
  it('allows HTTP only for local loopback Supabase origins', () => {
    for (const url of ['http://localhost:54321', 'http://127.0.0.1:54321', 'http://[::1]:54321']) {
      expect(validateSupabaseAuthConfig({ ...config, url }).url).toBe(url);
    }
  });

  it('verifies a persisted session with the server before showing an account', async () => {
    const { client, port } = fixture();
    const restoring = client.restore();
    expect(client.state).toMatchObject({ status: 'checking', user: null });
    await restoring;
    expect(port.getUser).toHaveBeenCalledWith('fixture-access');
    expect(client.state).toEqual({
      status: 'signed-in',
      user: { id: user.id, email: user.email },
      message: ''
    });
    expect(JSON.stringify(client.state)).not.toContain('fixture-access');
    expect(JSON.stringify(client.state)).not.toContain('fixture-refresh');
  });

  it('keeps temporary verification failures unverified and supports retry', async () => {
    const { client, port } = fixture();
    port.getUser.mockRejectedValueOnce(new TypeError('offline'));
    await client.restore();
    expect(client.state.status).toBe('unverified');
    expect(client.state.user).toBeNull();
    expect(port.signOut).not.toHaveBeenCalled();
    await client.restore();
    expect(client.state.status).toBe('signed-in');
  });

  it('does not accept an expired session or a different server identity', async () => {
    const { client, port } = fixture();
    port.getSession.mockResolvedValueOnce({
      data: { session: { ...session(), expires_at: 1 } },
      error: null
    });
    await client.restore();
    expect(client.state.status).toBe('unverified');
    expect(port.getUser).not.toHaveBeenCalled();
    port.getUser.mockResolvedValueOnce({
      data: { user: { ...user, id: 'account-b' } },
      error: null
    });
    await client.restore();
    expect(client.state.user).toBeNull();
  });

  it('rejects a late verification after local logout, even when remote logout fails', async () => {
    const { client, port } = fixture();
    let reply!: (value: { data: { user: User }; error: null }) => void;
    port.getUser.mockImplementationOnce(
      () =>
        new Promise(resolve => {
          reply = resolve;
        })
    );
    const restoring = client.restore();
    await vi.waitFor(() => expect(port.getUser).toHaveBeenCalled());
    port.signOut.mockRejectedValueOnce(new Error('upstream fixture-access'));
    const leaving = client.signOut();
    expect(client.state.status).toBe('signed-out');
    await expect(leaving).rejects.toThrow();
    reply({ data: { user }, error: null });
    await restoring;
    expect(client.state.user).toBeNull();
    expect(port.signOut).toHaveBeenCalledWith({ scope: 'local' });
  });

  it('reacts to a logout from another tab and ignores in-flight verification', async () => {
    const { client, port, emit } = fixture();
    let reply!: (value: { data: { user: User }; error: null }) => void;
    port.getUser.mockImplementationOnce(
      () =>
        new Promise(resolve => {
          reply = resolve;
        })
    );
    const pending = client.restore();
    await vi.waitFor(() => expect(port.getUser).toHaveBeenCalled());
    emit('SIGNED_OUT');
    reply({ data: { user }, error: null });
    await pending;
    expect(client.state.status).toBe('signed-out');
  });

  it('shows email confirmation without inventing a signed-in session', async () => {
    const { client } = fixture();
    await client.signUp('creator@example.com', 'a-strong-password');
    expect(client.state.status).toBe('signed-out');
    expect(client.state.message).toContain('完成确认');
    await client.signIn('creator@example.com', 'a-strong-password');
    expect(client.state.user?.id).toBe('account-a');
  });

  it('sanitizes upstream errors and releases subscriptions on disposal', async () => {
    const { client, port, emit, unsubscribe } = fixture();
    port.signInWithPassword.mockRejectedValueOnce(new Error('fixture-access fixture-refresh'));
    await expect(client.signIn('creator@example.com', 'a-password')).rejects.toThrow('账号服务暂不可用');
    client.dispose();
    emit('SIGNED_IN');
    await Promise.resolve();
    expect(unsubscribe).toHaveBeenCalledOnce();
    expect(client.state.status).toBe('signed-out');
  });
});

describe('verified product session authorization', () => {
  it('requires a verified login and verifies the current server identity again for each product operation', async () => {
    const { client, port } = fixture();
    await expect(client.authorizeProduct()).rejects.toThrow('先验证');
    await client.restore();
    expect(await client.authorizeProduct()).toMatchObject({ userId: user.id, config });
    expect(port.getUser).toHaveBeenCalledTimes(2);
    port.getUser.mockResolvedValueOnce({ data: { user: { ...user, id: 'other' } }, error: null });
    await expect(client.authorizeProduct()).rejects.toThrow('服务端验证');
  });

  it('账号服务明确不认这个账号（例如已经删除）：再核对一次，不再显示已登录，恢复以后能用', async () => {
    const { client, port } = fixture();
    await client.restore();
    port.getUser.mockResolvedValue({ data: { user: null }, error: { status: 403, code: 'user_not_found' } } as never);
    await expect(client.authorizeProduct()).rejects.toBeInstanceOf(MediaAccessRefused);
    await vi.waitFor(() => expect(client.state).toMatchObject({ status: 'unverified', user: null }));
    port.getUser.mockResolvedValue({ data: { user }, error: null });
    await client.restore();
    expect(await client.authorizeProduct()).toMatchObject({ userId: user.id });
  });

  it.each([{ access_token: '' }, { expires_at: 1 }, { expires_at: undefined }, { user: { ...user, id: 'other' } }])(
    'rejects changed or expired local session material before product access',
    async patch => {
      const { client, port } = fixture();
      await client.restore();
      port.getSession.mockResolvedValueOnce({ data: { session: { ...session(), ...patch } }, error: null });
      await expect(client.authorizeProduct()).rejects.toThrow('账号会话已变化');
    }
  );

  it('drops authorization if logout happens during server verification', async () => {
    const { client, port } = fixture();
    await client.restore();
    let release!: () => void;
    port.getUser.mockImplementationOnce(
      () =>
        new Promise(resolve => {
          release = () => resolve({ data: { user }, error: null });
        })
    );
    const authorization = client.authorizeProduct();
    const assertion = expect(authorization).rejects.toThrow('服务端验证');
    await vi.waitFor(() => expect(port.getUser).toHaveBeenCalledTimes(2));
    await client.signOut();
    release();
    await assertion;
  });

  it('deduplicates concurrent restoration and restores an absent persisted session as signed out', async () => {
    const { client, port } = fixture();
    await Promise.all([client.restore(), client.restore()]);
    expect(port.getSession).toHaveBeenCalledTimes(1);
    port.getSession.mockResolvedValueOnce({ data: { session: null as unknown as Session }, error: null });
    await client.restore();
    expect(client.state.status).toBe('signed-out');
    expect(client.state.user).toBeNull();
  });

  it('re-verifies refreshed tokens and notifies subscribers without exposing session tokens', async () => {
    const { client, port, emit } = fixture();
    const listener = vi.fn();
    const unsubscribe = client.subscribe(listener);
    await client.restore();
    emit('TOKEN_REFRESHED');
    await vi.waitFor(() => expect(port.getUser).toHaveBeenCalledTimes(2));
    expect(JSON.stringify(listener.mock.calls)).not.toContain('fixture-access');
    unsubscribe();
    const before = listener.mock.calls.length;
    emit('SIGNED_OUT');
    expect(listener).toHaveBeenCalledTimes(before);
  });

  it('相同有效会话的后台复验不清空已验证身份或重复通知工作区', async () => {
    const { client, port, emit } = fixture();
    await client.restore();
    const listener = vi.fn();
    client.subscribe(listener);
    listener.mockClear();
    let release!: () => void;
    port.getUser.mockImplementationOnce(
      () =>
        new Promise(resolve => {
          release = () => resolve({ data: { user }, error: null });
        })
    );
    emit('SIGNED_IN');
    await vi.waitFor(() => expect(port.getUser).toHaveBeenCalledTimes(2));
    try {
      expect(client.state.status).toBe('signed-in');
      expect(client.state.user?.id).toBe(user.id);
      expect(listener).not.toHaveBeenCalled();
    } finally {
      release();
      await client.restore();
    }
    expect(listener).not.toHaveBeenCalled();
  });

  it('刷新得到不同token时仍通知工作区重新建立授权副本', async () => {
    const { client, port, emit } = fixture();
    await client.restore();
    const listener = vi.fn();
    client.subscribe(listener);
    listener.mockClear();
    port.getSession.mockResolvedValueOnce({
      data: { session: { ...session(), access_token: 'fixture-refreshed-access' } },
      error: null
    });
    emit('TOKEN_REFRESHED');
    await vi.waitFor(() => expect(port.getUser).toHaveBeenCalledWith('fixture-refreshed-access'));
    await vi.waitFor(() => expect(listener).toHaveBeenCalledWith(expect.objectContaining({ status: 'signed-in' })));
    expect(JSON.stringify(listener.mock.calls)).not.toContain('fixture-refreshed-access');
  });

  it.each(['token', 'account', 'verification'] as const)('在%s变化后拒绝迟到的旧会话授权', async change => {
    const { client, port, emit } = fixture();
    await client.restore();
    let release!: () => void;
    port.getUser.mockImplementationOnce(
      () =>
        new Promise(resolve => {
          release = () => resolve({ data: { user }, error: null });
        })
    );
    const pending = client.authorizeProduct();
    const rejected = expect(pending).rejects.toThrow('服务端验证');
    await vi.waitFor(() => expect(port.getUser).toHaveBeenCalledTimes(2));
    if (change === 'verification') {
      port.getUser.mockResolvedValueOnce({ data: { user: null }, error: { status: 403 } } as never);
      emit('SIGNED_IN');
      await vi.waitFor(() => expect(client.state.status).toBe('unverified'));
      expect(client.state.user).toBeNull();
    } else {
      const nextUser = change === 'account' ? { ...user, id: 'account-b' } : user;
      port.getSession.mockResolvedValueOnce({
        data: { session: { ...session(), user: nextUser, access_token: 'fixture-next-access' } },
        error: null
      });
      port.getUser.mockResolvedValueOnce({ data: { user: nextUser }, error: null });
      const listener = vi.fn();
      client.subscribe(listener);
      listener.mockClear();
      emit(change === 'token' ? 'TOKEN_REFRESHED' : 'SIGNED_IN');
      await vi.waitFor(() =>
        expect(listener).toHaveBeenCalledWith(
          expect.objectContaining({
            status: 'signed-in',
            user: { id: nextUser.id, email: nextUser.email }
          })
        )
      );
    }
    release();
    await rejected;
  });

  it('服务端验证返回时已过期的会话不能得到产品授权', async () => {
    vi.useFakeTimers();
    const { client, port } = fixture();
    await client.restore();
    let release!: () => void;
    port.getUser.mockImplementationOnce(
      () =>
        new Promise(resolve => {
          release = () => resolve({ data: { user }, error: null });
        })
    );
    const pending = client.authorizeProduct();
    const rejected = expect(pending).rejects.toThrow('服务端验证');
    await vi.waitFor(() => expect(port.getUser).toHaveBeenCalledTimes(2));
    vi.setSystemTime(Date.now() + 3600001);
    release();
    await rejected;
  });

  it('expires a verified session and retries verification without treating an expired cache as authenticated', async () => {
    vi.useFakeTimers();
    const { client, port } = fixture();
    port.getSession.mockResolvedValue({ data: { session: session() }, error: null });
    await client.restore();
    expect(client.state.status).toBe('signed-in');
    await vi.advanceTimersByTimeAsync(3600000);
    expect(client.state.status).toBe('unverified');
  });

  it.each([
    [{ code: 'invalid_credentials' }, '邮箱或密码不正确'],
    [{ code: 'email_not_confirmed' }, '完成邮箱确认'],
    [{ code: 'weak_password' }, '密码不符合'],
    [{ status: 429 }, '过于频繁'],
    [{ code: 'over_email_send_rate_limit' }, '过于频繁']
  ] as const)('maps known account errors to fixed messages', async (error, text) => {
    const { client, port } = fixture();
    port.signInWithPassword.mockRejectedValue({ ...error, message: 'private-upstream' });
    await expect(client.signIn('fixture@example.test', 'fixture-password')).rejects.toThrow(text);
    expect(client.state.status).toBe('signed-out');
    expect(client.state.message).not.toContain('private-upstream');
  });

  it.each([
    ['invalid-email', 'secret'],
    ['fixture@example.test', '']
  ])('rejects malformed login input before initializing the SDK', async (email, password) => {
    const { client, port } = fixture();
    await expect(client.signIn(email, password)).rejects.toThrow('有效邮箱和密码');
    expect(port.signInWithPassword).not.toHaveBeenCalled();
  });

  it('requires a registration password of at least six characters', async () => {
    const { client, port } = fixture();
    await expect(client.signUp('fixture@example.test', 'short')).rejects.toThrow('至少 6 位');
    expect(port.signUp).not.toHaveBeenCalled();
  });

  it('does not restart authentication or restoration after disposing the account client', async () => {
    const { client, port } = fixture();
    client.dispose();
    await client.restore();
    await client.signIn('fixture@example.test', 'fixture-password');
    expect(port.signInWithPassword).not.toHaveBeenCalled();
    expect(port.getSession).not.toHaveBeenCalled();
  });
});

it('后台重试时保留没通过的说明，不先变成正在验证；用户自己重试才会', async () => {
  const { client, port } = fixture();
  port.getUser.mockRejectedValue(new TypeError('offline'));
  await client.restore();
  const seen: string[] = [];
  client.subscribe(state => seen.push(state.status));
  await client.restore(true);
  expect(new Set(seen)).toEqual(new Set(['unverified']));
  await client.restore();
  expect(seen).toContain('checking');
});

describe('联合部署取授权：明确拒绝和一时连不上要分清', () => {
  const platform = validateSupabaseAuthConfig({
    mode: 'platform-sso',
    appId: 'aiao-media',
    url: 'https://identity.example.test',
    anonKey: 'sb_publishable_fixture',
    loginUrl: 'https://login.example.test/',
    exchangeUrl: 'https://api.example.test/v1/apps/aiao-media/exchange',
    oauthClientId: '00000000-0000-4000-8000-000000000001',
    redirectUris: ['https://media.example.test/auth/callback', 'https://media.example.test/admin/auth/callback']
  });
  const failed = (status?: number) =>
    ({ data: { user: null }, error: { name: 'AuthError', message: 'private-upstream', status } }) as never;

  function joint() {
    const access: { allowed: unknown; member: boolean; online: boolean } = {
      allowed: true,
      member: true,
      online: true
    };
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (!access.online) throw new TypeError('Failed to fetch');
        if (url.endsWith('media_sso_member_authorized')) return Response.json(access.member);
        return Response.json(
          url.endsWith('platform_get_tenant_context') ?
            { tenant_id: '00000000-0000-4000-8000-000000000002' }
          : access.allowed
        );
      })
    );
    return { ...fixture(platform), access };
  }
  type Joint = ReturnType<typeof joint>;
  const failure = (client: SupabaseAuthClient) =>
    client.authorizeProduct().then(
      () => null,
      (error: unknown) => error
    );

  it.each<[string, (r: Joint) => unknown]>([
    ['没有登录', ({ client }) => client.signOut().catch(() => undefined)],
    [
      '本机没有会话了',
      ({ port }) => port.getSession.mockResolvedValue({ data: { session: null }, error: null } as never)
    ],
    [
      '本机换成了另一个账号的会话',
      ({ port }) =>
        port.getSession.mockResolvedValue({
          data: { session: { ...session(), user: { ...user, id: 'account-b' } } },
          error: null
        })
    ],
    ['账号服务答 401', ({ port }) => port.getUser.mockResolvedValue(failed(401))],
    ['账号服务答 403', ({ port }) => port.getUser.mockResolvedValue(failed(403))],
    ['会话已被撤销，SDK 报成 400', ({ port }) => port.getUser.mockResolvedValue(failed(400))],
    ['平台收回了权限', ({ access }) => (access.allowed = false)],
    [
      '重新核对时平台已经拒绝',
      async ({ client, access, port }) => {
        access.allowed = false;
        port.getSession.mockResolvedValue({ data: { session: { ...session(), access_token: 'next' } }, error: null });
        await client.restore();
        expect(client.state.status).toBe('unverified');
      }
    ]
  ])('%s是明确拒绝', async (_name, change) => {
    const r = joint();
    await r.client.restore();
    expect(await failure(r.client)).toBeNull();
    await change(r);
    const error = await failure(r.client);
    expect(error).toBeInstanceOf(MediaAccessRefused);
    expect((error as Error).message).not.toContain('private-upstream');
  });

  it.each<[string, (r: Joint) => unknown]>([
    ['账号服务连不上', ({ port }) => port.getUser.mockRejectedValue(new TypeError('Failed to fetch'))],
    ['账号服务报 500', ({ port }) => port.getUser.mockResolvedValue(failed(500))],
    [
      '续期时断网',
      ({ port }) =>
        port.getSession.mockResolvedValue({ data: { session: null }, error: { name: 'AuthError', status: 0 } } as never)
    ],
    ['平台连不上', ({ access }) => (access.online = false)],
    [
      '续期后的令牌还没核对完',
      ({ port }) =>
        port.getSession.mockResolvedValue({ data: { session: { ...session(), access_token: 'next' } }, error: null })
    ]
  ])('%s只算一时失败', async (_name, change) => {
    const r = joint();
    await r.client.restore();
    await change(r);
    const error = await failure(r.client);
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(MediaAccessRefused);
  });

  it('正在核对时也只算一时失败，核对完就能取到', async () => {
    const { client, port } = joint();
    let answer!: () => void;
    port.getUser.mockReturnValueOnce(
      new Promise(resolve => {
        answer = () => resolve({ data: { user }, error: null });
      })
    );
    const restoring = client.restore();
    expect(client.state.status).toBe('checking');
    expect(await failure(client)).not.toBeInstanceOf(MediaAccessRefused);
    await vi.waitFor(() => expect(port.getUser).toHaveBeenCalledOnce());
    answer();
    await restoring;
    expect(await failure(client)).toBeNull();
  });

  it('断网时没核对成的会话，联网后再取授权就会重新核对，不用等窗口重新获得焦点', async () => {
    const { client, access } = joint();
    access.online = false;
    await client.restore();
    expect(client.state.status).toBe('unverified');
    expect(await failure(client)).not.toBeInstanceOf(MediaAccessRefused);
    access.online = true;
    await vi.waitFor(async () => expect(await failure(client)).toBeNull());
    expect(client.state.status).toBe('signed-in');
  });

  it.each<[string, (r: Joint) => void, (r: Joint) => void]>([
    ['撤了角色或停了应用', r => (r.access.allowed = false), r => (r.access.allowed = true)],
    ['Media 账号停用', r => (r.access.member = false), r => (r.access.member = true)]
  ])('取授权时被拒（%s），马上公布不能用，恢复以后再核对就能用', async (_name, revoke, grant) => {
    const r = joint();
    await r.client.restore();
    const statuses: string[] = [];
    r.client.subscribe(state => statuses.push(state.status));
    revoke(r);
    expect(await failure(r.client)).toBeInstanceOf(MediaAccessRefused);
    expect(r.client.state).toMatchObject({ status: 'unverified', user: null, refused: true });
    expect(statuses).toEqual(['signed-in', 'unverified']);
    grant(r);
    await r.client.restore();
    expect(r.client.state.status).toBe('signed-in');
  });

  it('取授权时只是连不上，仍然是已登录', async () => {
    const r = joint();
    await r.client.restore();
    r.access.online = false;
    expect(await failure(r.client)).not.toBeInstanceOf(MediaAccessRefused);
    expect(r.client.state.status).toBe('signed-in');
  });

  describe('取授权途中续期，旧令牌晚到的拒绝不影响现在的会话', () => {
    const next: Session = { ...session(), access_token: 'next' };

    /** 平台对旧令牌的答复停在半路，`refuse` 让它答没有权限。 */
    async function asking() {
      const r = joint();
      await r.client.restore();
      let refuse!: () => void;
      vi.mocked(fetch).mockReturnValueOnce(
        new Promise(resolve => (refuse = () => resolve(new Response(null, { status: 403 }))))
      );
      const calls = vi.mocked(fetch).mock.calls.length;
      const late = failure(r.client);
      await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(calls + 1));
      return { ...r, refuse, late };
    }
    const renew = ({ port, emit }: Joint) => {
      port.getSession.mockResolvedValue({ data: { session: next }, error: null });
      emit('TOKEN_REFRESHED', next);
    };

    it('新令牌已经核对通过', async () => {
      const r = await asking();
      renew(r);
      await vi.waitFor(async () => expect(await failure(r.client)).toBeNull());
      r.refuse();
      expect(await r.late).toBeInstanceOf(MediaAccessRefused);
      expect(r.client.state.status).toBe('signed-in');
    });

    it('新令牌还在核对', async () => {
      const r = await asking();
      r.port.getUser.mockReturnValue(new Promise(() => undefined));
      void r.client.restore();
      await vi.waitFor(() => expect(r.port.getUser).toHaveBeenCalledTimes(3));
      renew(r);
      await vi.waitFor(() => expect(r.port.getUser).toHaveBeenLastCalledWith('next'));
      r.refuse();
      expect(await r.late).toBeInstanceOf(MediaAccessRefused);
      expect(r.client.state.status).toBe('signed-in');
    });
  });

  it('平台拒绝以后不自动反复核对', async () => {
    const { client, access } = joint();
    access.allowed = false;
    await client.restore();
    const before = vi.mocked(fetch).mock.calls.length;
    expect(await failure(client)).toBeInstanceOf(MediaAccessRefused);
    expect(await failure(client)).toBeInstanceOf(MediaAccessRefused);
    expect(fetch).toHaveBeenCalledTimes(before);
  });

  it.each<[string, (r: Joint) => unknown, string, boolean]>([
    ['没有权限', ({ access }) => (access.allowed = false), '没有此应用权限，请联系平台管理员。', true],
    [
      '没有有效组织',
      () => vi.mocked(fetch).mockImplementation(async () => Response.json({ tenant_id: null })),
      '请先在平台选择有效组织。',
      true
    ],
    ['会话已被撤销', ({ port }) => port.getUser.mockResolvedValue(failed(400)), '账号会话已失效，请重新登录。', true],
    [
      '平台连不上',
      ({ access }) => (access.online = false),
      '账号会话尚未验证，请联网后重试。本机创作仍可继续。',
      false
    ],
    [
      '账号服务报 500',
      ({ port }) => port.getUser.mockResolvedValue(failed(500)),
      '账号会话尚未验证，请联网后重试。本机创作仍可继续。',
      false
    ]
  ])('核对没通过时说明原因，也说明是不是被拒绝：%s', async (_name, change, message, refused) => {
    const r = joint();
    change(r);
    await r.client.restore();
    expect(r.client.state).toEqual({ status: 'unverified', user: null, message, ...(refused && { refused }) });
  });

  describe('普通用户没有组织，照样能用', () => {
    const token = ['{"alg":"ES256"}', '{"role":"platform_customer"}', 'c2ln'].map(btoa).join('.');

    /** `answers.refusal` 是 Media 不让这个账号用的原因；员工的接口不认他的令牌。 */
    function customer() {
      const r = joint();
      const answers: { refusal: string | null } = { refusal: null };
      const replies: Record<string, () => unknown> = {
        media_sso_member_authorized: () => answers.refusal === null,
        media_sso_refusal: () => answers.refusal
      };
      r.port.getSession.mockResolvedValue({ data: { session: { ...session(), access_token: token } }, error: null });
      vi.mocked(fetch).mockImplementation(async input => {
        const reply = replies[String(input).split('/').at(-1)!];
        return reply ? Response.json(reply()) : new Response('{}', { status: 403 });
      });
      return { ...r, answers };
    }

    it('登录以后就能取授权，不问组织', async () => {
      const { client } = customer();
      await client.restore();
      expect(client.state).toEqual({ status: 'signed-in', user: { id: user.id, email: user.email }, message: '' });
      expect((await client.authorizeProduct()).session.access_token).toBe(token);
      const asked = vi.mocked(fetch).mock.calls.map(([input]) => String(input));
      expect(new Set(asked)).toEqual(new Set([`${platform.url}/rest/v1/rpc/media_sso_member_authorized`]));
    });

    it.each([
      ['应用改成只给员工用', 'app_closed', '这个应用没有对你的账号开放。'],
      ['收回了权限', 'no_permission', '你的账号没有使用这个应用的权限。'],
      ['在 Media 被停用', 'disabled', '你的账号在这个应用里已停用。']
    ])('%s：说明是哪一种，恢复以后再核对就能用', async (_name, refusal, message) => {
      const { client, answers } = customer();
      await client.restore();
      answers.refusal = refusal;
      const error = await failure(client);
      expect(error).toBeInstanceOf(MediaAccessRefused);
      expect(client.state).toEqual({ status: 'unverified', user: null, message, refused: true });
      answers.refusal = null;
      await client.restore();
      expect(client.state.status).toBe('signed-in');
    });
  });

  describe('旧会话还没核对完就换了新会话', () => {
    const next = (change: Partial<Session> = {}): Session => ({ ...session(), access_token: 'next', ...change });
    const valid = { data: { user }, error: null };

    /** 旧会话的核对停在半路，`answer` 让它有结果；`replace` 换掉本机保存的会话。 */
    function slow() {
      const r = joint();
      let current = session();
      let answer!: (value: typeof valid) => void;
      r.port.getSession.mockImplementation(async () => ({ data: { session: current }, error: null }));
      r.port.getUser.mockReturnValueOnce(new Promise(resolve => (answer = resolve)));
      return { ...r, answer, replace: (value: Session) => (current = value) };
    }

    it.each([
      ['旧会话还有效', valid, true],
      ['旧会话已经被拒绝', failed(400), true],
      ['SDK 没有通知会话变了', valid, false]
    ])('从统一登录回来：以新会话为准，马上能取授权（%s）', async (_name, old, notified) => {
      const { client, port, emit, answer, replace } = slow();
      const completeLogin = vi.fn(async () => {
        // SDK 启动时先通知本机存着的旧会话
        emit('SIGNED_IN');
        await vi.waitFor(() => expect(port.getUser).toHaveBeenCalledOnce());
        replace(next());
        if (notified) emit('SIGNED_IN', next());
        return { ok: true };
      });
      Object.assign(port, { platform: { completeLogin } });
      const login = client.completePlatformLogin(new URL('https://media.example.test/auth/callback'));
      await vi.waitFor(() => expect(port.getUser).toHaveBeenCalledWith('next'));
      answer(old);
      await login;
      expect(client.state).toMatchObject({ status: 'signed-in', user: { id: user.id } });
      expect(await failure(client)).toBeNull();
    });

    it('在另一个标签页换了账号：不会先登录成旧账号', async () => {
      const { client, port, emit, answer, replace } = slow();
      const other = { ...user, id: 'account-b' };
      const seen: (string | undefined)[] = [];
      client.subscribe(state => seen.push(state.user?.id));
      const restoring = client.restore();
      await vi.waitFor(() => expect(port.getUser).toHaveBeenCalledOnce());
      port.getUser.mockResolvedValue({ data: { user: other }, error: null });
      replace(next({ user: other }));
      emit('SIGNED_IN', next({ user: other }));
      await vi.waitFor(() => expect(client.state.user?.id).toBe('account-b'));
      answer(valid);
      await restoring;
      expect(client.state.user?.id).toBe('account-b');
      expect(seen).not.toContain(user.id);
    });

    it('通知的还是正在核对的会话时不重复核对', async () => {
      const { client, port, emit, answer } = slow();
      const restoring = client.restore();
      await vi.waitFor(() => expect(port.getUser).toHaveBeenCalledOnce());
      emit('SIGNED_IN');
      answer(valid);
      await restoring;
      expect(client.state.status).toBe('signed-in');
      expect(port.getUser).toHaveBeenCalledOnce();
    });

    it('续期的通知没收到时，取授权会补一次核对，不会一直取不到', async () => {
      const { client, port } = joint();
      await client.restore();
      port.getSession.mockResolvedValue({ data: { session: next() }, error: null });
      expect(await failure(client)).not.toBeInstanceOf(MediaAccessRefused);
      await vi.waitFor(async () => expect(await failure(client)).toBeNull());
    });
  });

  it.each([
    ['app_unavailable', '这个应用现在不能使用，请稍后再试。'],
    ['network_unavailable', '现在连不上平台，请稍后重新登录。'],
    ['code_expired', '登录回调已失效，请重新登录。']
  ])('统一登录换会话没成时说明原因：%s', async (error, message) => {
    const { client, port } = joint();
    Object.assign(port, { platform: { completeLogin: vi.fn(async () => ({ ok: false, error })) } });
    await expect(client.completePlatformLogin(new URL('https://media.example.test/auth/callback'))).rejects.toThrow(
      message
    );
  });

  it.each([
    ['没退成', 'session_error', '退出登录失败，请重试。'],
    ['排队等别的标签页没等到', 'local_data_not_removed', false]
  ])('退出时 SDK 说%s', async (_name, error, answer) => {
    const { client, port } = joint();
    localStorage.setItem(authStorageKey(client.config), JSON.stringify(session()));
    const signOut = vi.fn(async () => ({ ok: false, error }));
    Object.assign(port, { platform: { signOut } });
    await client.restore();
    expect(await client.signOut().catch((reason: Error) => reason.message)).toBe(answer);
    expect(signOut).toHaveBeenCalledExactlyOnceWith({ userId: user.id });
    expect([client.state.status, localStorage.getItem(authStorageKey(client.config))]).toEqual(['signed-out', null]);
  });

  it('还没去登录页就被拦下时，也说明原因', async () => {
    const { client, port } = joint();
    const startLogin = vi.fn(() => Promise.reject(new Error('network_unavailable')));
    Object.assign(port, { platform: { startLogin } });
    await expect(client.startPlatformLogin()).rejects.toThrow('现在连不上平台，请稍后重新登录。');
  });
});

describe('核对通过以后再核对，一时没成', () => {
  const next = (change: Partial<Session> = {}): Session => ({ ...session(), access_token: 'next', ...change });
  const unavailable = { data: { user: null }, error: { status: 503 } } as never;

  /** 已经登录，之后账号服务一直答 503；`heard` 是登录状态又公布了几次。 */
  async function down() {
    vi.useFakeTimers();
    const r = fixture();
    await r.client.restore();
    r.port.getUser.mockResolvedValue(unavailable);
    const heard = vi.fn();
    r.client.subscribe(heard);
    heard.mockClear();
    return { ...r, heard };
  }

  it.each<[string, AuthChangeEvent, Session]>([
    ['切回页面', 'SIGNED_IN', session()],
    ['续期以后', 'TOKEN_REFRESHED', next()]
  ])('%s：仍然是已登录，隔一会儿自己再核对，恢复以后能取授权', async (_name, event, current) => {
    const { client, port, emit, heard } = await down();
    port.getSession.mockResolvedValue({ data: { session: current }, error: null });
    emit(event, current);
    await vi.advanceTimersByTimeAsync(0);
    expect(port.getUser).toHaveBeenLastCalledWith(current.access_token);
    await vi.advanceTimersByTimeAsync(15000);
    expect(port.getUser).toHaveBeenCalledTimes(3);
    expect(client.state).toEqual({ status: 'signed-in', user: { id: user.id, email: user.email }, message: '' });
    expect(heard).not.toHaveBeenCalled();
    port.getUser.mockResolvedValue({ data: { user }, error: null });
    await vi.advanceTimersByTimeAsync(15000);
    expect(await client.authorizeProduct()).toMatchObject({ session: { access_token: current.access_token } });
    // 核对成了就不再自己核对
    const calls = port.getUser.mock.calls.length;
    await vi.advanceTimersByTimeAsync(60000);
    expect(port.getUser).toHaveBeenCalledTimes(calls);
  });

  it('续期请求没连上，也算一时没成', async () => {
    const { client, port, emit, heard } = await down();
    port.getSession.mockResolvedValue({ data: { session: null }, error: { status: 0 } } as never);
    emit('SIGNED_IN');
    await vi.advanceTimersByTimeAsync(0);
    expect(client.state.status).toBe('signed-in');
    expect(heard).not.toHaveBeenCalled();
  });

  it('一直连不上，到上次核对通过的令牌到期才算没验证', async () => {
    const { client, port, emit } = await down();
    // 本机换成了续期后的令牌，它一直没核对成
    port.getSession.mockResolvedValue({
      data: { session: next({ expires_at: Math.floor(Date.now() / 1000) + 7200 }) },
      error: null
    });
    emit('TOKEN_REFRESHED', next());
    await vi.advanceTimersByTimeAsync(3590_000);
    expect(client.state.status).toBe('signed-in');
    await vi.advanceTimersByTimeAsync(10_000);
    expect(client.state).toMatchObject({ status: 'unverified', user: null });
  });

  it.each<[string, (r: Awaited<ReturnType<typeof down>>) => void]>([
    [
      '账号服务明确拒绝',
      r => r.port.getUser.mockResolvedValue({ data: { user: null }, error: { status: 403 } } as never)
    ],
    [
      '续期被拒绝',
      r => r.port.getSession.mockResolvedValue({ data: { session: null }, error: { status: 400 } } as never)
    ],
    [
      '换了账号，新账号没核对成',
      r =>
        r.port.getSession.mockResolvedValue({
          data: { session: next({ user: { ...user, id: 'account-b' } }) },
          error: null
        })
    ]
  ])('%s：马上不算已登录', async (_name, change) => {
    const r = await down();
    change(r);
    await r.client.restore();
    expect(r.client.state).toMatchObject({ status: 'unverified', user: null });
  });

  it('退出以后不再自己核对', async () => {
    const { client, port } = await down();
    await client.restore();
    await client.signOut();
    const calls = port.getUser.mock.calls.length;
    await vi.advanceTimersByTimeAsync(60000);
    expect(port.getUser).toHaveBeenCalledTimes(calls);
    expect(client.state.status).toBe('signed-out');
  });
});

it('会话不是在这一页退出的：说明要重新登录；自己退出不说', async () => {
  const { client, port, emit } = fixture();
  await client.restore();
  emit('SIGNED_OUT');
  const ended = { status: 'signed-out', user: null, message: '账号会话已失效，请重新登录。' };
  expect(client.state).toEqual(ended);
  emit('SIGNED_OUT');
  expect(client.state).toEqual(ended);

  await client.restore();
  port.signOut.mockImplementationOnce(async () => {
    emit('SIGNED_OUT');
    return { error: null };
  });
  await client.signOut();
  expect(client.state).toEqual({ status: 'signed-out', user: null, message: '' });
  emit('SIGNED_OUT');
  expect(client.state.message).toBe('');
});

it.each(['读本机会话', '核对', '撤销后的退出'])(
  '独立部署的%s还没回来，别的窗口退出又重新登录：马上核对新的，旧的回来也不影响',
  async waiting => {
    localStorage.clear();
    const { client, port, emit } = fixture();
    let release!: () => void;
    const opened = new Promise<void>(resolve => (release = resolve));
    const revoked = { data: { user: null }, error: { name: 'AuthError', code: 'session_not_found', status: 403 } };
    const next = { ...session(), access_token: 'next-access' };
    // 令牌快过期时 SDK 先去续期，网络不好能等半分钟
    if (waiting === '读本机会话')
      port.getSession.mockReturnValueOnce(opened.then(() => ({ data: { session: session() }, error: null })) as never);
    else if (waiting === '核对') port.getUser.mockReturnValueOnce(opened.then(() => revoked) as never);
    else {
      port.getUser.mockResolvedValueOnce(revoked as never);
      port.signOut.mockImplementationOnce(async () => {
        emit('SIGNED_OUT');
        await opened;
        return { error: null };
      });
    }
    const checking = client.restore();
    await settled();
    if (waiting !== '撤销后的退出') emit('SIGNED_OUT');
    expect(client.state.status).toBe('signed-out');
    port.getSession.mockResolvedValue({ data: { session: next }, error: null });
    emit('SIGNED_IN', next);
    await settled();
    expect(client.state).toMatchObject({ status: 'signed-in', user: { id: user.id } });
    release();
    await checking;
    await settled();
    expect(client.state).toMatchObject({ status: 'signed-in', user: { id: user.id } });
    expect(port.getUser).toHaveBeenLastCalledWith('next-access');
  }
);

describe('联合部署用真的 SDK', () => {
  const identity = 'https://identity.example.test';
  const media = 'https://media.example.test';
  const exchange = 'https://api.example.test/v1/apps/aiao-media/exchange';
  const key = 'aiao.auth.identity.example.test.aiao-media.session';
  const platform = {
    mode: 'platform-sso',
    appId: 'aiao-media',
    url: identity,
    anonKey: 'sb_publishable_fixture',
    loginUrl: 'https://login.example.test/',
    exchangeUrl: exchange,
    oauthClientId: '00000000-0000-4000-8000-000000000001',
    redirectUris: [`${media}/auth/callback`, `${media}/admin/auth/callback`]
  } as const;
  const encode = (value: object) => btoa(JSON.stringify(value)).replace(/=+$/, '');
  const person = '00000000-0000-4000-8000-0000000000a1';
  /** 平台签发的令牌：账号、会话号和数据库角色写在里面，名字不同就是不同的会话。 */
  const token = (name: string, sub = person, role = 'authenticated') => {
    const session_id = `00000000-0000-4000-8000-${Buffer.from(name).toString('hex').padStart(12, '0')}`;
    const claims = { sub, session_id, role, exp: session().expires_at };
    return [encode({ alg: 'HS256', typ: 'JWT' }), encode(claims), 'c2ln'].join('.');
  };
  const user = { id: person, email: 'creator@example.com' } as User;
  const old = token('old'),
    next = token('next');
  const revoked = () => Response.json({ code: 403, error_code: 'session_not_found', msg: 'private' }, { status: 403 });

  const store = (access_token: string, account = user) =>
    localStorage.setItem(key, JSON.stringify({ ...session(), access_token, user: account }));

  /** 本机存着旧会话打开页面；`users` 决定账号服务怎么答每个令牌，`exchanged` 是向平台换到的会话。 */
  function open(users: Record<string, () => Response | Promise<Response>>, exchanged = next) {
    localStorage.clear();
    sessionStorage.clear();
    store(old);
    vi.stubGlobal('crypto', webcrypto);
    // 浏览器都有，jsdom 没有：几个标签页靠它排队登录和退出
    Object.defineProperty(navigator, 'locks', { configurable: true, value: locks });
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = input instanceof Request ? input.url : String(input);
        if (url === exchange) return Response.json({ access_token: exchanged, refresh_token: 'next-refresh' });
        if (url.startsWith(`${identity}/auth/v1/logout`)) return new Response(null, { status: 204 });
        // 平台说本机记着的会话为什么结束：null 是还在用，或者说不清
        if (url.endsWith('/platform_session_ending')) return Response.json(null);
        if (url === `${identity}/auth/v1/user`) {
          const authorization = new Headers(init?.headers).get('authorization') ?? '';
          return users[authorization.replace('Bearer ', '')]();
        }
        if (url.endsWith('/platform_get_tenant_context'))
          return Response.json({ tenant_id: '00000000-0000-4000-8000-000000000002' });
        return Response.json(true);
      })
    );
    const client = new SupabaseAuthClient(validateSupabaseAuthConfig(platform));
    clients.push(client);
    return client;
  }
  // 回调地址按页面自己的来源选
  const { jsdom } = globalThis as unknown as { jsdom: { reconfigure(settings: { url: string }): void } };
  const home = location.href;
  beforeEach(() => jsdom.reconfigure({ url: `${media}/` }));
  afterEach(() => {
    jsdom.reconfigure({ url: home });
    Reflect.deleteProperty(navigator, 'locks');
  });
  const saved = () => (JSON.parse(localStorage.getItem(key) ?? 'null') as Session | null)?.access_token;

  /** 去登录页，再带着授权码回到回调页。 */
  async function comeBack(leaving: SupabaseAuthClient) {
    const login = new URL(await leaving.startPlatformLogin());
    leaving.dispose();
    // 回到回调页是一次新的打开：SDK 启动时先通知本机存着的旧会话，页面就去核对它
    const client = new SupabaseAuthClient(validateSupabaseAuthConfig(platform));
    clients.push(client);
    const callback = new URL(`${media}/auth/callback`);
    callback.search = String(
      new URLSearchParams({ code: `sso.${'a'.repeat(43)}`, state: login.searchParams.get('state')! })
    );
    await client.completePlatformLogin(callback);
    return client;
  }

  it('员工和普通用户从统一登录回来都能登上', async () => {
    const customer = { id: '00000000-0000-4000-8000-0000000000c1', email: 'reader@example.com' } as User;
    for (const [account, role] of [
      [user, 'authenticated'],
      [customer, 'platform_customer']
    ] as const) {
      const exchanged = token('came', account.id, role);
      const leaving = open({ [exchanged]: () => Response.json(account) }, exchanged);
      localStorage.removeItem(key);
      const client = await comeBack(leaving);
      expect(client.state).toMatchObject({ status: 'signed-in', user: { id: account.id } });
      expect(saved()).toBe(exchanged);
      client.dispose();
    }
  });

  it('打开页面时说明会话已失效，不会悄悄变成未登录', async () => {
    const client = open({ [old]: revoked });
    await client.restore();
    await settled();
    expect(client.state.message).toBe('账号会话已失效，请重新登录。');
    expect(client.state.user).toBeNull();
  });

  it('开着页面时被撤销，下一次取授权就说明，不再显示已登录', async () => {
    let answer = () => Response.json(user);
    const client = open({ [old]: () => answer() });
    await client.restore();
    expect(client.state.status).toBe('signed-in');
    answer = revoked;
    await expect(client.authorizeProduct()).rejects.toBeInstanceOf(MediaAccessRefused);
    await vi.waitFor(() => expect(client.state.message).toBe('账号会话已失效，请重新登录。'));
    expect(client.state.user).toBeNull();
  });

  it.each<[string, () => Response | Promise<Response>]>([
    ['断网', () => Promise.reject(new TypeError('Failed to fetch'))],
    ['超时', () => Promise.reject(new DOMException('signal timed out', 'TimeoutError'))],
    ['回答的不是账号', () => new Response('<html>', { status: 200 })]
  ])('账号服务%s时说自己的原因，不把浏览器的英文错误给用户看，会话也还在', async (_name, broken) => {
    let answer: () => Response | Promise<Response> = () => Response.json(user);
    const client = open({ [old]: () => answer() });
    await client.restore();
    expect(client.state.status).toBe('signed-in');
    answer = broken;
    await expect(client.authorizeProduct()).rejects.toThrow('当前账号尚未通过服务端验证。');
    // 只是这一次没核对成，不是被拒绝
    expect(client.state.status).toBe('signed-in');
    await client.restore();
    expect(client.state.status).toBe('signed-in');
    client.dispose();
    // 重新打开页面，还没有核对通过过
    const reopened = new SupabaseAuthClient(validateSupabaseAuthConfig(platform));
    clients.push(reopened);
    await reopened.restore();
    expect(reopened.state).toMatchObject({
      status: 'unverified',
      message: '账号会话尚未验证，请联网后重试。本机创作仍可继续。'
    });
    expect(reopened.state.refused).toBeUndefined();
    expect(saved()).toBe(old);
  });

  it.each<[string, () => Promise<Response>]>([
    ['断网', () => Promise.reject(new TypeError('Failed to fetch'))],
    ['超时', () => Promise.reject(new DOMException('signal timed out', 'TimeoutError'))],
    ['回答的不是权限', async () => new Response('<html>', { status: 200 })]
  ])('账号核对过了，平台权限请求%s：说中文原因，不当成被拒绝', async (_name, broken) => {
    const client = open({ [old]: () => Response.json(user) });
    await client.restore();
    expect(client.state.status).toBe('signed-in');
    const answer = vi.mocked(fetch).getMockImplementation()!;
    vi.mocked(fetch).mockImplementation(async (input, init) =>
      String(input).includes('/rest/v1/rpc/') ? broken() : answer(input, init)
    );
    const refused = await client.authorizeProduct().catch((error: unknown) => error);
    expect(refused).not.toBeInstanceOf(MediaAccessRefused);
    expect((refused as Error).message).toBe('平台授权服务暂不可用。');
    expect(client.state.status).toBe('signed-in');
  });

  it('旧会话的核对比重新登录还慢：晚到的拒绝不会删掉新会话', async () => {
    let refuse!: () => void;
    const late = new Promise<void>(resolve => (refuse = resolve));
    const users = { [old]: () => late.then(revoked), [next]: () => Response.json(user) };
    const leaving = open(users);
    const client = await comeBack(leaving);
    expect(client.state.status).toBe('signed-in');
    refuse();
    await settled();
    expect(client.state).toMatchObject({ status: 'signed-in', user: { id: user.id } });
    expect(saved()).toBe(next);
  });

  /** 发给账号服务的注销请求，带的是哪个会话的令牌。 */
  const loggedOut = () =>
    vi
      .mocked(fetch)
      .mock.calls.filter(([input]) => String(input).startsWith(`${identity}/auth/v1/logout`))
      .map(([, init]) => new Headers(init?.headers).get('authorization')?.replace('Bearer ', ''));

  it.each([
    ['已经登录', () => Response.json(user), 'signed-in'],
    ['一时没核对成，页面上没有账号', () => new Response('{}', { status: 503 }), 'unverified'],
    ['被拒绝', revoked, 'unverified']
  ])('退出：%s，都注销本机存着的那个会话', async (_name, answer, status) => {
    const client = open({ [old]: answer });
    await client.restore();
    expect(client.state.status).toBe(status);
    expect(await client.signOut()).toBe(false);
    expect(client.state).toEqual({ status: 'signed-out', user: null, message: '' });
    expect([saved(), loggedOut()]).toEqual([undefined, [old]]);
  });

  it.each<[string, (client: SupabaseAuthClient) => Promise<unknown>]>([
    ['点退出', client => client.signOut()],
    [
      '平台说账号已经停用',
      client => {
        const answer = vi.mocked(fetch).getMockImplementation()!;
        vi.mocked(fetch).mockImplementation(async (input, init) =>
          String(input).endsWith('/platform_session_ending') ? Response.json('account_disabled') : answer(input, init)
        );
        return client.startPlatformLogin();
      }
    ]
  ])('%s：只清登录，这台设备上的作品和草稿一项不少', async (_name, leave) => {
    const client = open({ [old]: () => Response.json(user) });
    await client.restore();
    const profile = '00000000-0000-4000-8000-0000000000d1';
    localStorage.setItem('aiao-local-profile-v1', profile);
    sessionStorage.setItem('aiao.draft', '还没提交的文字');
    await leave(client);
    expect(saved()).toBeUndefined();
    expect(localStorage.getItem('aiao-local-profile-v1')).toBe(profile);
    expect(sessionStorage.getItem('aiao.draft')).toBe('还没提交的文字');
  });

  it('断网也能退出：本机的会话清掉，不报失败', async () => {
    const client = open({ [old]: () => Response.json(user) });
    await client.restore();
    vi.mocked(fetch).mockRejectedValue(new TypeError('Failed to fetch'));
    await client.signOut();
    expect([client.state.status, saved()]).toEqual(['signed-out', undefined]);
  });

  it('点退出时别的标签页已经换了账号：不动那个账号的登录，接着显示他', async () => {
    const other = { id: '00000000-0000-4000-8000-0000000000b2', email: 'other@example.com' } as User;
    const theirs = token('theirs', other.id);
    const client = open({ [old]: () => Response.json(user), [theirs]: () => Response.json(other) });
    await client.restore();
    expect(client.state.user?.id).toBe(user.id);
    store(theirs, other);
    expect(await client.signOut()).toBe(true);
    await vi.waitFor(() => expect(client.state).toMatchObject({ status: 'signed-in', user: { id: other.id } }));
    expect([saved(), loggedOut()]).toEqual([theirs, []]);
  });
});

describe('独立部署用真的 SDK：旧会话的结果比重新登录还慢', () => {
  const key = authStorageKey(config);
  const encode = (value: object) => btoa(JSON.stringify(value)).replace(/=+$/, '');
  const token = (name: string) =>
    [encode({ alg: 'HS256', typ: 'JWT' }), encode({ sub: user.id, exp: session().expires_at, name }), 'c2ln'].join('.');
  const old = token('old'),
    next = token('next');
  const revoked = () => Response.json({ code: 403, error_code: 'session_not_found', msg: 'private' }, { status: 403 });
  const store = (access_token: string) => localStorage.setItem(key, JSON.stringify({ ...session(), access_token }));
  const saved = () => (JSON.parse(localStorage.getItem(key) ?? 'null') as Session | null)?.access_token;
  const ended = { status: 'signed-out', user: null, message: '账号会话已失效，请重新登录。' };

  /** 本机存着旧会话打开页面；用密码登录得到新会话。 */
  function open(answers: {
    user?: (token: string) => Response | Promise<Response>;
    logout?: () => Promise<Response>;
    token?: (grant: string | null) => Promise<Response>;
  }) {
    localStorage.clear();
    store(old);
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = new URL(input instanceof Request ? input.url : String(input));
        if (url.pathname === '/auth/v1/token')
          return (
            (await answers.token?.(url.searchParams.get('grant_type'))) ??
            Response.json({ ...session(), access_token: next })
          );
        if (url.pathname === '/auth/v1/logout')
          return (await answers.logout?.()) ?? new Response(null, { status: 204 });
        const bearer = new Headers(init?.headers).get('authorization') ?? '';
        return answers.user?.(bearer.replace('Bearer ', '')) ?? Response.json(user);
      })
    );
    const client = new SupabaseAuthClient(config);
    clients.push(client);
    return client;
  }
  function gate() {
    let release!: () => void;
    const opened = new Promise<void>(resolve => (release = resolve));
    return { opened, release };
  }

  it('会话已撤销：退出，说明要重新登录，本机不再存着它', async () => {
    const client = open({ user: revoked });
    await client.restore();
    await settled();
    expect([client.state, saved()]).toEqual([ended, undefined]);
  });

  it('开着页面时被撤销，下一次取授权就退出', async () => {
    let answer = () => Response.json(user);
    const client = open({ user: () => answer() });
    await client.restore();
    expect(client.state.status).toBe('signed-in');
    answer = revoked;
    await expect(client.authorizeProduct()).rejects.toBeInstanceOf(MediaAccessRefused);
    await vi.waitFor(() => expect(client.state).toEqual(ended));
  });

  it('另一个标签页已经重新登录：晚到的拒绝不删它的会话，这一页也改用新的', async () => {
    const { opened, release } = gate();
    const client = open({ user: value => (value === old ? opened.then(revoked) : Response.json(user)) });
    const checking = client.restore();
    await settled();
    store(next);
    release();
    await checking;
    await settled();
    expect(saved()).toBe(next);
    expect(client.state).toMatchObject({ status: 'signed-in', user: { id: user.id } });
  });

  it.each(['打开页面', '取授权'])('%s的核对还没回来就重新登录：晚到的拒绝不删新会话', async kind => {
    const { opened, release } = gate();
    let first = kind === '取授权';
    const client = open({
      user: value => {
        if (value !== old || first) {
          first = false;
          return Response.json(user);
        }
        return opened.then(revoked);
      }
    });
    if (kind === '取授权') await client.restore();
    const late = (kind === '取授权' ? client.authorizeProduct() : client.restore()).catch(() => undefined);
    await settled();
    if (kind === '取授权') await client.signOut();
    // 登录不用等旧的核对有结果
    await client.signIn('creator@example.com', 'password');
    release();
    await late;
    await settled();
    expect(saved()).toBe(next);
    expect(client.state).toMatchObject({ status: 'signed-in', user: { id: user.id }, message: '' });
  });

  it('旧会话续期被拒绝，比这次登录先回来：登录照样算数', async () => {
    const refresh = gate(),
      login = gate();
    const client = open({
      token: async grant => {
        await (grant === 'refresh_token' ? refresh : login).opened;
        return grant === 'refresh_token' ?
            Response.json({ code: 400, error_code: 'refresh_token_not_found', msg: 'private' }, { status: 400 })
          : Response.json({ ...session(), access_token: next });
      }
    });
    localStorage.setItem(key, JSON.stringify({ ...session(), access_token: old, expires_at: 1 }));
    const checking = client.restore();
    await settled();
    const signing = client.signIn('creator@example.com', 'password');
    await settled();
    refresh.release();
    await vi.waitFor(() => expect(saved()).toBeUndefined());
    login.release();
    await Promise.all([signing, checking]);
    await settled();
    expect(saved()).toBe(next);
    expect(client.state).toMatchObject({ status: 'signed-in', user: { id: user.id }, message: '' });
  });

  it('退出得慢：另一个标签页这时登录的新会话不会被删掉', async () => {
    const { opened, release } = gate();
    const client = open({ logout: () => opened.then(() => new Response(null, { status: 204 })) });
    await client.restore();
    const leaving = client.signOut();
    await vi.waitFor(() => expect(saved()).toBeUndefined());
    store(next);
    release();
    await leaving;
    expect(saved()).toBe(next);
  });

  it.each(['存着的会话', '读不出来的内容'])('账号组件加载不了时退出，%s也要删掉', async content => {
    localStorage.clear();
    if (content === '存着的会话') store(old);
    else localStorage.setItem(key, '{');
    const client = new SupabaseAuthClient(config, async () => Promise.reject(new Error('offline')));
    clients.push(client);
    await expect(client.signOut()).rejects.toThrow();
    expect(localStorage.getItem(key)).toBeNull();
  });
});

it('独立部署的会话被拒绝时提示不变', async () => {
  const { client, port } = fixture();
  port.getUser.mockResolvedValue({ data: { user: null }, error: { name: 'AuthError', status: 401 } } as never);
  await client.restore();
  expect(client.state.message).toBe('账号会话尚未验证，请联网后重试。本机创作仍可继续。');
});
