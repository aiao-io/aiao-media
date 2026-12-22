import { AuthApiError, AuthRetryableFetchError, type Session, type User } from '@supabase/supabase-js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AdminSupabaseAuth, type AdminSupabaseClient } from './admin-auth';

const config = { url: 'https://project.supabase.co', anonKey: 'sb_publishable_fixture' };
const user: User = {
  id: '10000000-0000-4000-8000-000000000001',
  app_metadata: {},
  user_metadata: {},
  aud: 'authenticated',
  created_at: '2026-01-01T00:00:00Z'
};
const session: Session = {
  access_token: 'access-token',
  refresh_token: 'refresh-token',
  expires_in: 3600,
  expires_at: Math.floor(Date.now() / 1000) + 3600,
  token_type: 'bearer',
  user
};
/** 与 SDK 一样把会话留在自己手里：登录写入，退出清掉，续期和别的标签页的改动都体现在 `store.session` 上。 */
function fakeClient(store: { session: Session | null } = { session: null }): AdminSupabaseClient {
  return {
    auth: {
      getSession: vi.fn(async () =>
        store.session ? { data: { session: store.session }, error: null } : { data: { session: null }, error: null }
      ),
      getUser: vi.fn(async () => ({ data: { user: store.session?.user ?? user }, error: null })),
      signInWithPassword: vi.fn(async () => {
        store.session = session;
        return { data: { session, user }, error: null };
      }),
      signOut: vi.fn(async () => {
        store.session = null;
        return { error: null };
      })
    }
  };
}
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('AdminSupabaseAuth', () => {
  it('logs in directly through Supabase Auth and exposes the verified session', async () => {
    const client = fakeClient();
    const auth = new AdminSupabaseAuth(config, async () => client);
    const result = await auth.signIn('owner@example.test', 'password');
    expect(result).toMatchObject({ accessToken: 'access-token', user: { id: user.id } });
    expect(client.auth.signInWithPassword).toHaveBeenCalledWith({ email: 'owner@example.test', password: 'password' });
    expect(await auth.authorization()).toMatchObject({ userId: user.id, session: { access_token: 'access-token' } });
  });

  it('restores an SDK session and falls back to a valid legacy session for migration', async () => {
    const client = fakeClient({ session });
    const auth = new AdminSupabaseAuth(config, async () => client);
    expect(await auth.restore(null)).toMatchObject({ accessToken: 'access-token' });

    const legacyClient = fakeClient();
    const legacy = { accessToken: 'legacy-token', expiresAt: Date.now() + 60000, user: { id: user.id, email: null } };
    const legacyAuth = new AdminSupabaseAuth(config, async () => legacyClient);
    expect(await legacyAuth.restore(legacy)).toEqual(legacy);
    expect(legacyClient.auth.getUser).toHaveBeenCalledWith('legacy-token');
  });

  it('signs out locally through Supabase and invalidates authorization', async () => {
    const client = fakeClient();
    const auth = new AdminSupabaseAuth(config, async () => client);
    await auth.signIn('owner@example.test', 'password');
    await auth.signOut();
    expect(client.auth.signOut).toHaveBeenCalledWith({ scope: 'local' });
    await expect(auth.authorization()).rejects.toThrow('登录已失效');
  });

  describe('登录之后的每次授权', () => {
    async function signedIn() {
      const store: { session: Session | null } = { session: null };
      const client = fakeClient(store);
      const auth = new AdminSupabaseAuth(config, async () => client);
      await auth.signIn('owner@example.test', 'password');
      return { auth, client, store };
    }

    it('用 SDK 续期后的令牌，登录时的令牌过期后仍能操作', async () => {
      const { auth, store } = await signedIn();
      vi.useFakeTimers({ now: (session.expires_at! + 60) * 1000 });
      store.session = { ...session, access_token: 'renewed-token', expires_at: session.expires_at! + 3600 };
      expect(await auth.authorization()).toMatchObject({ userId: user.id, session: { access_token: 'renewed-token' } });
      expect(auth.session?.accessToken).toBe('renewed-token');
    });

    it('别的标签页退出后不再放行，也不会换成别的账号', async () => {
      const left = await signedIn();
      left.store.session = null;
      await expect(left.auth.authorization()).rejects.toThrow('登录已失效');

      const switched = await signedIn();
      switched.store.session = { ...session, access_token: 'other-token', user: { ...user, id: 'other-user' } };
      await expect(switched.auth.authorization()).rejects.toThrow('登录已失效');
      switched.store.session = session;
      await expect(switched.auth.authorization()).rejects.toThrow('登录已失效');
    });

    it('续期时断网只让这一次失败，恢复后不用重新登录', async () => {
      const { auth, client } = await signedIn();
      vi.mocked(client.auth.getSession).mockResolvedValueOnce({
        data: { session: null },
        error: new AuthRetryableFetchError('Failed to fetch', 0)
      });
      await expect(auth.authorization()).rejects.toThrow('账号服务暂不可用');
      expect(await auth.authorization()).toMatchObject({ session: { access_token: 'access-token' } });
    });

    it('续期凭据已失效时直接要求重新登录，不说成服务故障', async () => {
      const { auth, client } = await signedIn();
      vi.mocked(client.auth.getSession).mockResolvedValueOnce({
        data: { session: null },
        error: new AuthApiError('Invalid Refresh Token', 400, 'refresh_token_not_found')
      });
      await expect(auth.authorization()).rejects.toThrow('登录已失效');
    });

    it('旧版后台留下的会话不能续期，用到过期为止；重新登录后改用能续期的会话', async () => {
      const store: { session: Session | null } = { session: null };
      const auth = new AdminSupabaseAuth(config, async () => fakeClient(store));
      const legacy = { accessToken: 'legacy-token', expiresAt: Date.now() + 60000, user: { id: user.id, email: null } };
      await auth.restore(legacy);
      expect(await auth.authorization()).toMatchObject({ session: { access_token: 'legacy-token' } });
      await auth.signIn('owner@example.test', 'password');
      store.session = { ...session, access_token: 'renewed-token' };
      expect(await auth.authorization()).toMatchObject({ session: { access_token: 'renewed-token' } });

      const expired = new AdminSupabaseAuth(config, async () => fakeClient());
      await expired.restore(legacy);
      vi.useFakeTimers({ now: legacy.expiresAt + 1 });
      await expect(expired.authorization()).rejects.toThrow('登录已失效');
    });
  });
});

describe('Admin platform login', () => {
  it('does not accept the former password or local legacy token in platform mode', async () => {
    const client = fakeClient();
    const auth = new AdminSupabaseAuth(
      {
        ...config,
        mode: 'platform-sso',
        appId: 'aiao-media',
        loginUrl: 'https://login.example.test/',
        exchangeUrl: 'https://api.example.test/v1/apps/aiao-media/exchange',
        oauthClientId: '00000000-0000-4000-8000-000000000001',
        redirectUris: ['https://media.example.test/auth/callback', 'https://media.example.test/admin/auth/callback']
      },
      async () => client
    );
    await expect(auth.signIn('owner@example.test', 'password')).rejects.toThrow('统一登录');
    expect(client.auth.signInWithPassword).not.toHaveBeenCalled();
    const legacy = { accessToken: 'legacy-token', expiresAt: Date.now() + 60000, user: { id: user.id } };
    expect(await auth.restore(legacy)).toBeNull();
    expect(client.auth.getUser).not.toHaveBeenCalled();
  });
});
