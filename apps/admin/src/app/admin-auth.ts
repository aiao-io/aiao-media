import {
  checkMediaPlatformAccess,
  mediaSsoCallbacks,
  mediaSsoRedirect,
  readMediaPlatformSso,
  type MediaPlatformSso
} from '@aiao-media/api-contracts';
import type { createPlatformAuth } from '@aiao/platform-auth';
import { createClient, isAuthRetryableFetchError, type Session, type SupabaseClient } from '@supabase/supabase-js';

export interface AdminSupabaseConfig {
  url: string;
  anonKey: string;
}

export interface AdminSession {
  accessToken: string;
  expiresAt: number;
  user: { id: string; email?: string | null };
}

export interface AdminSupabaseClient {
  auth: Pick<SupabaseClient['auth'], 'getSession' | 'getUser' | 'signInWithPassword' | 'signOut'>;
  platform?: ReturnType<typeof createPlatformAuth>;
}
export type AdminSupabaseFactory = (config: AdminSupabaseConfig) => Promise<AdminSupabaseClient>;

export const ADMIN_SUPABASE_SESSION_KEY = 'aiao-media-admin-supabase-session-v1';

function validateConfig(config: AdminSupabaseConfig): AdminSupabaseConfig {
  const url = new URL(config.url.trim());
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (
    !(url.protocol === 'https:' || (url.protocol === 'http:' && loopback)) ||
    url.username ||
    url.password ||
    url.pathname !== '/' ||
    url.search ||
    url.hash
  )
    throw new Error('Supabase URL 无效。');
  const anonKey = config.anonKey.trim();
  if (!anonKey || anonKey.includes('service_role') || anonKey.includes('secret'))
    throw new Error('Supabase 公开 Key 无效。');
  return { url: url.origin, anonKey };
}

function validSession(session: Session | null): session is Session {
  return Boolean(
    session?.access_token &&
    session.user?.id &&
    Number.isFinite(session.expires_at) &&
    (session.expires_at ?? 0) > Date.now() / 1000
  );
}

function toSession(session: Session): AdminSession {
  return {
    accessToken: session.access_token,
    expiresAt: (session.expires_at ?? Math.floor(Date.now() / 1000) + session.expires_in) * 1000,
    user: { id: session.user.id, email: session.user.email }
  };
}

function authError(error: unknown): Error {
  const code = (error as { code?: string })?.code;
  const status = (error as { status?: number })?.status;
  return new Error(
    code === 'invalid_credentials' ? '邮箱或密码不正确。'
    : code === 'email_not_confirmed' ? '请先完成邮箱确认，再登录。'
    : status === 429 ? '账号请求过于频繁，请稍后再试。'
    : '账号服务暂不可用，请重试。'
  );
}

/** 后台访问 Supabase 的统一请求约束：不带 Cookie、不缓存、不跟随跳转、15 秒超时。 */
function hardenedFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  return fetch(input, {
    ...init,
    credentials: 'omit',
    cache: 'no-store',
    redirect: 'error',
    referrerPolicy: 'no-referrer',
    signal: AbortSignal.any([...(init?.signal ? [init.signal] : []), AbortSignal.timeout(15000)])
  });
}

async function platformFactory(config: MediaPlatformSso): Promise<AdminSupabaseClient> {
  const { createPlatformAuth, createPlatformSupabaseClient } = await import('@aiao/platform-auth');
  const redirectUri = mediaSsoRedirect(config, 'admin', new URL(location.href));
  const memory = new Map<string, string>();
  const storage = {
    getItem: (key: string) => memory.get(key) ?? null,
    setItem: (key: string, value: string) => {
      memory.set(key, value);
    },
    removeItem: (key: string) => {
      memory.delete(key);
    }
  };
  const client = createPlatformSupabaseClient(config.url, config.anonKey, config.appId, storage, config.oauthClientId);
  const platform = createPlatformAuth(
    { ...config, redirectUri },
    { transaction: sessionStorage, session: client.auth }
  );
  return Object.assign(client, { platform });
}

async function defaultFactory(config: AdminSupabaseConfig | MediaPlatformSso): Promise<AdminSupabaseClient> {
  if ('mode' in config) return platformFactory(config);
  return createClient(config.url, config.anonKey, {
    auth: {
      storageKey: `${ADMIN_SUPABASE_SESSION_KEY}:${encodeURIComponent(config.url)}`,
      persistSession: true,
      autoRefreshToken: true,
      detectSessionInUrl: false
    },
    global: { fetch: hardenedFetch }
  });
}

/**
 * 创建配置同步专用的 Supabase 客户端：每次请求与 Realtime 连接都向登录会话取当前访问令牌。
 *
 * @param config - 账号服务地址与公开 Key
 * @param accessToken - 返回当前管理员普通 JWT；会话失效时应抛错
 * @returns 只用于 AiaoRx 远端适配器的客户端，不持久化会话、不刷新令牌
 */
export function createAdminSupabaseSyncClient(
  config: AdminSupabaseConfig,
  accessToken: () => Promise<string>
): SupabaseClient {
  const valid = validateConfig(config);
  return createClient(valid.url, valid.anonKey, {
    accessToken,
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    global: { fetch: hardenedFetch }
  });
}

export class AdminSupabaseAuth {
  private client: Promise<AdminSupabaseClient> | null = null;
  private current: AdminSession | null = null;
  /** 旧版后台留下的会话只有令牌、不在 SDK 里，不能续期，用到过期为止。 */
  private legacy = false;
  readonly config: AdminSupabaseConfig | MediaPlatformSso;

  get session(): AdminSession | null {
    return this.current ? structuredClone(this.current) : null;
  }

  constructor(
    config: AdminSupabaseConfig | MediaPlatformSso,
    private readonly factory: AdminSupabaseFactory = defaultFactory
  ) {
    this.config = readMediaPlatformSso(config) ?? validateConfig(config);
  }

  async restore(legacy: AdminSession | null): Promise<AdminSession | null> {
    const client = await this.port();
    this.legacy = false;
    try {
      const result = await client.auth.getSession();
      if (result.error) throw result.error;
      if (validSession(result.data.session)) {
        const verified = await client.auth.getUser(result.data.session.access_token);
        if (!verified.error && verified.data.user?.id === result.data.session.user.id) {
          this.current = toSession(result.data.session);
          return this.session;
        }
      }
      if (!('mode' in this.config) && legacy && legacy.expiresAt > Date.now()) {
        const verified = await client.auth.getUser(legacy.accessToken);
        if (!verified.error && verified.data.user?.id === legacy.user.id) {
          this.current = legacy;
          this.legacy = true;
          return this.session;
        }
      }
    } catch {
      this.current = null;
    }
    this.current = null;
    return null;
  }

  async signIn(email: string, password: string): Promise<AdminSession> {
    if ('mode' in this.config) throw new Error('请使用平台统一登录。');
    const normalizedEmail = email.trim();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalizedEmail) || password.length < 1)
      throw new Error('请输入有效邮箱和密码。');
    try {
      const result = await (await this.port()).auth.signInWithPassword({ email: normalizedEmail, password });
      if (result.error || !validSession(result.data.session)) throw result.error ?? new Error('invalid_session');
      const verified = await (await this.port()).auth.getUser(result.data.session.access_token);
      if (verified.error || verified.data.user?.id !== result.data.session.user.id)
        throw verified.error ?? new Error('invalid_user');
      this.current = toSession(result.data.session);
      this.legacy = false;
      return this.session!;
    } catch (error) {
      this.current = null;
      throw authError(error);
    }
  }

  async startPlatformLogin(): Promise<string> {
    const platform = (await this.port()).platform;
    if (!platform) throw new Error('平台统一登录未配置。');
    return (await platform.startLogin('zh-CN')).href;
  }

  async completePlatformLogin(callback: URL): Promise<AdminSession | null> {
    if (callback.pathname !== mediaSsoCallbacks[1] || !('mode' in this.config)) throw new Error('平台登录回调无效。');
    const platform = (await this.port()).platform;
    if (!platform || !(await platform.completeLogin(callback)).ok) throw new Error('登录回调已失效，请重新登录。');
    return this.restore(null);
  }

  async authorization(): Promise<{
    config: AdminSupabaseConfig;
    session: { access_token: string };
    userId: string;
  }> {
    const current = await this.latest();
    if (!current || current.expiresAt <= Date.now()) throw new Error('登录已失效，请刷新页面后重新登录。');
    if ('mode' in this.config) await checkMediaPlatformAccess(this.config, current.accessToken, 'admin');
    return {
      config: this.config,
      session: { access_token: current.accessToken },
      userId: current.user.id
    };
  }

  async signOut(): Promise<void> {
    this.current = null;
    const client = await this.port();
    if (client.platform) {
      if (!(await client.platform.signOut()).ok) throw new Error('退出登录失败，请重试。');
      return;
    }
    const result = await client.auth.signOut({ scope: 'local' });
    if (result.error) throw authError(result.error);
  }

  /**
   * 取当前有效的会话。登录时的令牌约一小时就过期，SDK 会自动续期并存回本机，所以每次都要向它取。
   * 另一个标签页退出或换了账号时，本页的身份随之失效，不会沿用旧身份，也不会悄悄换成别人。
   */
  private async latest(): Promise<AdminSession | null> {
    if (!this.current) return null;
    if ('mode' in this.config) return this.restore(null);
    if (this.legacy) return this.session;
    const result = await (await this.port()).auth.getSession();
    // 断网时留着当前会话，恢复后接着用；其他错误说明续期凭据已经失效，只能重新登录。
    if (isAuthRetryableFetchError(result.error)) throw authError(result.error);
    const renewed = result.data.session;
    this.current = validSession(renewed) && renewed.user.id === this.current?.user.id ? toSession(renewed) : null;
    return this.session;
  }

  private port(): Promise<AdminSupabaseClient> {
    this.client ??= this.factory(this.config).catch(error => {
      this.client = null;
      throw error;
    });
    return this.client;
  }
}
