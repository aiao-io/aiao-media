import {
  checkMediaPlatformAccess,
  MediaAccessRefused,
  mediaSsoCallbacks,
  mediaSsoExchangeFailure,
  mediaSsoRedirect,
  type InstallationAuth
} from '@aiao-media/api-contracts';
import type { createPlatformAuth } from '@aiao/platform-auth';
import type { AuthChangeEvent, Session, SupabaseClient, User } from '@supabase/supabase-js';
import { validateSupabaseAuthConfig, type SupabaseAuthConfig } from './supabase-auth-config';
export { readSupabaseAuthConfig } from './supabase-auth-config';

export interface SupabaseAuthUser {
  id: string;
  email: string | null;
}
export type SupabaseAuthMode = 'sign-in' | 'sign-up';
export interface SupabaseAuthState {
  status: 'signed-out' | 'checking' | 'signed-in' | 'unverified';
  user: SupabaseAuthUser | null;
  message: string;
  /** 平台明确不让用，`message` 是原因；没有这一项的 unverified 只是一时没连上。 */
  refused?: true;
}
export interface ProductAuthorization {
  config: InstallationAuth;
  session: Session;
  userId: string;
}
type PlatformAuth = ReturnType<typeof createPlatformAuth>;
export type SupabaseAuthPort = Pick<
  SupabaseClient['auth'],
  'getSession' | 'signInWithPassword' | 'signUp' | 'signOut' | 'onAuthStateChange' | 'stopAutoRefresh'
> & {
  getUser(
    token: string
  ): Promise<
    { data: { user: User }; error: null } | { data: { user: null }; error: { status?: number; code?: string } }
  >;
  platform?: PlatformAuth;
};
export type SupabaseAuthFactory = (config: SupabaseAuthConfig) => Promise<SupabaseAuthPort>;

// Auth sessions never share the local workspace's preferences or backup records.
export const SUPABASE_AUTH_SESSION_KEY = 'aiao-media-supabase-session-v1';
export function authStorageKey(config: SupabaseAuthConfig): string {
  if (config.mode === 'platform-sso') return `aiao.auth.${new URL(config.url).host}.${config.appId}.session`;
  return `${SUPABASE_AUTH_SESSION_KEY}:${encodeURIComponent(config.url)}`;
}

/** 本机现在存着的会话；没有或读不出来是 null。 */
function storedSession(config: SupabaseAuthConfig): Partial<Session> | null {
  try {
    return JSON.parse(localStorage.getItem(authStorageKey(config)) ?? 'null') as Partial<Session> | null;
  } catch {
    return null;
  }
}
const storedToken = (config: SupabaseAuthConfig): string | null => storedSession(config)?.access_token ?? null;

/**
 * 向账号服务核对令牌。SDK 的 `getUser` 遇到已经撤销的会话，会不看是不是同一个就删掉本机存着的会话：
 * 旧会话的核对回来得晚时，删掉的是刚登录的新会话。所以自己核对，删不删由页面决定。
 */
async function verifiedUser(config: SupabaseAuthConfig, token: string): ReturnType<SupabaseAuthPort['getUser']> {
  try {
    const response = await fetch(`${config.url}/auth/v1/user`, {
      cache: 'no-store',
      credentials: 'omit',
      redirect: 'error',
      referrerPolicy: 'no-referrer',
      headers: { apikey: config.anonKey, authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(15000)
    });
    if (!response.ok) {
      const refusal = (await response.json().catch(() => null)) as { error_code?: string } | null;
      return { data: { user: null }, error: { status: response.status, code: refusal?.error_code } };
    }
    return { data: { user: (await response.json()) as User }, error: null };
  } catch {
    // 连不上或答的不是账号：不算拒绝，浏览器自己的英文错误也不给用户看
    return { data: { user: null }, error: {} };
  }
}

/** 退出和停用都不删本机作品：另一个账号登录时打开的是他自己的那一份，同一个人再登录还在。 */
const keepLocalState = async (): Promise<void> => undefined;

async function platformAuth(config: Extract<SupabaseAuthConfig, { mode: 'platform-sso' }>): Promise<SupabaseAuthPort> {
  const { createPlatformAuth, createPlatformSupabaseClient } = await import('@aiao/platform-auth');
  const redirectUri = mediaSsoRedirect(config, 'web', new URL(location.href));
  const { auth } = createPlatformSupabaseClient(
    config.url,
    config.anonKey,
    config.appId,
    undefined,
    config.oauthClientId
  );
  const options = { ...config, redirectUri, acceptCustomers: true };
  const adapters = {
    transaction: sessionStorage,
    session: auth,
    durableStorage: localStorage,
    clearLocalState: keepLocalState,
    identity: { url: config.url, publishableKey: config.anonKey }
  };
  const platform = createPlatformAuth(options, adapters);
  return Object.assign(auth, { platform, getUser: (token: string) => verifiedUser(config, token) });
}

/**
 * 退出平台账号。本机数据不删，所以排队等别的标签页没等到时也算退出了。
 *
 * @returns 别的标签页已经换了账号：要退出的早就不在了，现在登着的是另一个人，没有动他
 */
async function leavePlatform(platform: PlatformAuth, userId: string): Promise<boolean> {
  const left = await platform.signOut({ userId });
  if (left.ok || left.error === 'local_data_not_removed') return false;
  if (left.error === 'account_changed') return true;
  throw new Error('退出登录失败，请重试。');
}

async function sdkAuth(config: SupabaseAuthConfig): Promise<SupabaseAuthPort> {
  if (config.mode === 'platform-sso') return platformAuth(config);
  // Keep the SDK out of the initial bundle, and never instantiate it without configuration.
  const { createClient } = await import('@supabase/supabase-js');
  const { auth } = createClient(config.url, config.anonKey, {
    auth: {
      storageKey: authStorageKey(config),
      persistSession: true,
      autoRefreshToken: true,
      detectSessionInUrl: false
    },
    global: {
      fetch: (input, init) =>
        fetch(input, {
          ...init,
          credentials: 'omit',
          cache: 'no-store',
          redirect: 'error',
          referrerPolicy: 'no-referrer',
          signal: AbortSignal.any([...(init?.signal ? [init.signal] : []), AbortSignal.timeout(15000)])
        })
    }
  });
  return Object.assign(auth, { getUser: (token: string) => verifiedUser(config, token) });
}

function account(user: User): SupabaseAuthUser {
  return { id: user.id, email: user.email ?? null };
}
function authError(error: unknown): Error {
  const code = (error as { code?: string })?.code;
  const status = (error as { status?: number })?.status;
  const message =
    code === 'invalid_credentials' ? '邮箱或密码不正确。'
    : code === 'email_not_confirmed' ? '请先完成邮箱确认，再登录。'
    : status === 429 || code === 'over_email_send_rate_limit' ? '账号请求过于频繁，请稍后再试。'
    : code === 'weak_password' ? '密码不符合账号服务的要求，请设置更强的密码。'
    : '账号服务暂不可用，请重试。本机创作仍可继续。';
  // Do not surface arbitrary upstream text, which could include credentials or personal data.
  return new Error(message);
}
/** 账号服务明确不认这份会话。SDK 读会话时把已经撤销的报成 400，其余是 401 和 403；断网和 5xx 不算。 */
const sessionRefused = (error: unknown): boolean =>
  [400, 401, 403].includes((error as { status?: number } | null)?.status ?? 0);
/** 会话在账号服务那边已经没有了，不是令牌一时不对。 */
const sessionRevoked = (error: { code?: string } | null): boolean => error?.code === 'session_not_found';
const sessionEnded = '账号会话已失效，请重新登录。';
/** 已经登录时一时没核对成，隔多久再核对。续期以后旧令牌只剩一分半钟，要赶在它到期之前核对成。 */
const recheckDelay = 15_000;

export class SupabaseAuthClient {
  private current: SupabaseAuthState = {
    status: 'signed-out',
    user: null,
    message: ''
  };
  private readonly listeners = new Set<(state: SupabaseAuthState) => void>();
  private client: Promise<SupabaseAuthPort> | null = null;
  private subscription?: { unsubscribe(): void };
  private generation = 0;
  private disposed = false;
  private mutating = false;
  private restoring: Promise<void> | null = null;
  /** 正在核对的会话令牌；还没读出会话时是 null。 */
  private checkingToken: string | null = null;
  private verifiedSession: Pick<Session, 'access_token' | 'expires_at'> | null = null;
  /** 上一次核对是被明确拒绝的，不是连不上。 */
  private refusal: MediaAccessRefused | null = null;
  private expiryTimer?: ReturnType<typeof setTimeout>;
  private recheckTimer?: ReturnType<typeof setTimeout>;
  readonly config: SupabaseAuthConfig;
  get state(): SupabaseAuthState {
    return structuredClone(this.current);
  }

  constructor(
    config: SupabaseAuthConfig,
    private readonly factory: SupabaseAuthFactory = sdkAuth
  ) {
    this.config = validateSupabaseAuthConfig(config);
  }
  subscribe(listener: (state: SupabaseAuthState) => void): () => void {
    this.listeners.add(listener);
    listener(this.state);
    return () => this.listeners.delete(listener);
  }
  /** `background` 是页面自己重试：没通过的说明留到有结果再换，不先变成正在验证，正在操作的按钮才不会消失。 */
  restore(background = false): Promise<void> {
    if (this.disposed || this.mutating) return Promise.resolve();
    if (this.restoring) return this.restoring;
    const generation = this.generation;
    if (!this.stillVerified() && !(background && this.current.status === 'unverified'))
      this.publish({ status: 'checking', user: null, message: '' });
    this.checkingToken = null;
    const pending = this.verify(generation).finally(() => {
      if (this.restoring === pending) this.restoring = null;
    });
    this.restoring = pending;
    return pending;
  }
  async signIn(email: string, password: string): Promise<void> {
    if (this.config.mode === 'platform-sso') throw new Error('请使用平台统一登录。');
    await this.authenticate('sign-in', email, password);
  }
  async signUp(email: string, password: string): Promise<void> {
    if (this.config.mode === 'platform-sso') throw new Error('请在平台管理账号。');
    await this.authenticate('sign-up', email, password);
  }
  async startPlatformLogin(): Promise<string> {
    const platform = (await this.port()).platform;
    if (!platform) throw new Error('平台统一登录未配置。');
    const address = await platform.startLogin('zh-CN').catch((error: Error) => {
      throw new Error(mediaSsoExchangeFailure(error.message, 'web'), { cause: error });
    });
    return address.href;
  }
  async completePlatformLogin(callback: URL): Promise<void> {
    if (callback.pathname !== mediaSsoCallbacks[0] || this.config.mode !== 'platform-sso')
      throw new Error('平台登录回调无效。');
    await this.restoring;
    const port = await this.port();
    if (!port.platform) throw new Error('平台统一登录未配置。');
    const result = await port.platform.completeLogin(callback);
    if (!result.ok) throw new Error(mediaSsoExchangeFailure(result.error, 'web'));
    await this.restoreChanged((await port.getSession()).data.session?.access_token);
  }
  /**
   * 每次操作都向服务端重新核对当前会话。
   *
   * @throws MediaAccessRefused 没有登录、换了账号或被拒绝；其他错误是断网或还在核对，过一会儿再试就行
   */
  async authorizeProduct(): Promise<ProductAuthorization> {
    const generation = this.generation;
    const userId = this.current.user?.id;
    if (this.refusal) throw this.refusal;
    if (this.current.status === 'signed-out') throw new MediaAccessRefused('请先验证当前账号。');
    if (!userId) {
      // 断网时没核对成的会话要等窗口重新获得焦点才会再核对；还在等结果的任务等不到，每次来取授权都再核对一次
      if (this.config.mode === 'platform-sso') void this.restore(true);
      throw new Error('请先验证当前账号。');
    }
    const port = await this.port();
    const { data, error } = await port.getSession();
    if (error ? sessionRefused(error) : data.session?.user?.id !== userId)
      throw new MediaAccessRefused('账号会话已变化，远程操作未执行。');
    if (error || !data.session || !this.validSession(data.session) || this.stale(generation))
      throw new Error('账号会话已变化，远程操作未执行。');
    const verified = await port.getUser(data.session.access_token);
    if (verified.error ? sessionRefused(verified.error) : verified.data.user.id !== userId) {
      // 账号服务不认这份会话，页面不能还显示已登录：再核对一次，由它说明原因
      void this.restore();
      throw new MediaAccessRefused('当前账号尚未通过服务端验证。');
    }
    if (
      verified.error ||
      this.stale(generation) ||
      this.current.status !== 'signed-in' ||
      this.current.user?.id !== userId ||
      !this.validSession(data.session)
    )
      throw new Error('当前账号尚未通过服务端验证。');
    if (this.verifiedSession?.access_token !== data.session.access_token) {
      // 续期的通知可能没收到，不再核对一次就一直对不上
      if (this.config.mode === 'platform-sso') void this.restore();
      throw new Error('当前账号尚未通过服务端验证。');
    }
    if (this.config.mode === 'platform-sso')
      await checkMediaPlatformAccess(this.config, data.session.access_token, 'use').catch((error: unknown) => {
        // 马上公布不能用，打开着的实时连接才会断开；旧令牌的结论不算
        const current = this.verifiedSession?.access_token === data.session.access_token;
        if (error instanceof MediaAccessRefused && current && !this.stale(generation)) this.refuse(error);
        throw error;
      });
    if (this.stale(generation)) throw new Error('账号会话已变化，远程操作未执行。');
    return { config: this.config, session: data.session, userId };
  }
  /** @returns 别的标签页已经换了账号，所以没有退出：现在登录的是那个账号 */
  async signOut(): Promise<boolean> {
    const stored = storedSession(this.config);
    // 被拒绝或一时没核对成时，页面上没有账号，要退出的是本机存着的那一个
    const userId = this.current.user?.id ?? stored?.user?.id;
    ++this.generation;
    this.clearTimers();
    // Invalidate application authorization before any potentially slow network operation.
    this.publish({ status: 'signed-out', user: null, message: '' });
    this.mutating = true;
    const leaving = stored?.user?.id === userId ? stored?.access_token : null;
    let changed = false;
    try {
      const port = await this.port();
      if (port.platform) changed = userId !== undefined && (await leavePlatform(port.platform, userId));
      else {
        const { error } = await port.signOut({ scope: 'local' });
        if (error) throw authError(error);
      }
    } finally {
      // 等注销请求的时候，另一个标签页可能已经重新登录。
      // 令牌过期或快过期时 SDK 先续期，再注销它那时读到的会话，那种情况下还是会退出新登录的（记在 roadmap）
      const token = storedToken(this.config);
      try {
        if (!token || token === leaving) localStorage.removeItem(authStorageKey(this.config));
      } catch {
        /* storage may be unavailable */
      }
      this.mutating = false;
    }
    if (changed) await this.restore();
    return changed;
  }
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    ++this.generation;
    this.clearTimers();
    this.subscription?.unsubscribe();
    this.verifiedSession = null;
    this.listeners.clear();
    void this.client?.then(port => port.stopAutoRefresh()).catch(() => undefined);
  }
  private publish(state: SupabaseAuthState, refusal: MediaAccessRefused | null = null) {
    if (this.disposed) return;
    this.refusal = refusal;
    if (state.status !== 'signed-in') this.verifiedSession = null;
    this.current = refusal ? { ...state, refused: true } : state;
    for (const listener of this.listeners) listener(this.state);
  }
  private async port(): Promise<SupabaseAuthPort> {
    if (this.disposed) throw new Error('账号会话已关闭。');
    this.client ??= this.factory(this.config)
      .then(async port => {
        if (this.disposed) {
          await port.stopAutoRefresh();
          throw new Error('账号会话已关闭。');
        }
        this.subscription = port.onAuthStateChange((event: AuthChangeEvent, session: Session | null) => {
          if (this.disposed) return;
          if (event === 'SIGNED_OUT') {
            // 正在登录或退出时由那次操作给出结果：旧会话这时才续期失败，不能让刚登录的作废
            if (this.mutating) return;
            ++this.generation;
            // 正在核对的是退出之前的会话：放掉它，马上重新登录时才会核对新的
            this.restoring = null;
            this.clearTimers();
            // 没有账号时不用说；平台结束了会话、续期被拒绝，或者在别的标签页退出，都要说明
            const { status, message } = this.current;
            this.publish({
              status: 'signed-out',
              user: null,
              message: status === 'signed-out' ? message : sessionEnded
            });
          } else if (!this.mutating && ['SIGNED_IN', 'TOKEN_REFRESHED', 'USER_UPDATED'].includes(event)) {
            // Supabase invokes callbacks while coordinating its session; do async work after it releases that lock.
            queueMicrotask(() => {
              if (!this.disposed) void this.restoreChanged(session?.access_token);
            });
          }
        }).data.subscription;
        return port;
      })
      .catch((error: unknown) => {
        this.client = null;
        throw error;
      });
    return this.client;
  }
  /** 会话可能换过。正在核对的若是换掉之前的会话，那次的结论作废，马上核对新的。 */
  private restoreChanged(token: string | undefined): Promise<void> {
    if (this.restoring && this.checkingToken && token !== this.checkingToken) {
      ++this.generation;
      this.restoring = null;
    }
    return this.restore();
  }
  private async verify(generation: number): Promise<void> {
    let session: Session | null = null;
    try {
      const port = await this.port();
      const { data, error } = await port.getSession();
      if (this.stale(generation)) return;
      if (error) throw sessionRefused(error) ? new MediaAccessRefused(sessionEnded) : error;
      session = data.session;
      if (!session) {
        this.clearTimers();
        this.publish({ status: 'signed-out', user: null, message: '' });
        return;
      }
      // A locally cached user or an expired token is not evidence of a valid server session.
      if (!this.validSession(session)) throw new Error('expired');
      this.checkingToken = session.access_token;
      const result = await port.getUser(session.access_token);
      if (this.stale(generation)) return;
      if (this.config.mode !== 'platform-sso' && sessionRevoked(result.error)) {
        // 另一个标签页已经重新登录，这次的结论不算，核对新的
        if (![session.access_token, null].includes(storedToken(this.config))) return await this.verify(generation);
        // SDK 退出时先删本机的会话，再通知这一页和别的标签页
        await port.signOut({ scope: 'local' });
        if (this.stale(generation)) return;
      }
      if (result.error ? sessionRefused(result.error) : result.data.user.id !== session.user.id)
        throw new MediaAccessRefused(sessionEnded);
      if (result.error) throw result.error;
      if (this.config.mode === 'platform-sso') await checkMediaPlatformAccess(this.config, session.access_token, 'use');
      if (this.stale(generation)) return;
      if (!this.validSession(session)) throw new Error('expired');
      this.accept(session, result.data.user);
    } catch (error) {
      if (this.stale(generation)) return;
      const refused = error instanceof MediaAccessRefused;
      if (!refused && this.stillVerified(session)) return this.recheckLater();
      // Keep SDK refresh credentials on transient failures; never show them as a verified login.
      this.refuse(refused && this.config.mode === 'platform-sso' ? error : null);
    }
  }
  /**
   * 上次核对通过的会话还能用：没到期，本机存着的也还是这个账号的。`session` 是这次读出来的会话，没读出来不用给。
   * 这时断网、超时和 5xx 都不改变登录状态，不然打开着的实时连接会跟着断开。
   */
  private stillVerified(session: Session | null = null): boolean {
    const { status, user } = this.current;
    const live = status === 'signed-in' && (this.verifiedSession?.expires_at ?? 0) > Date.now() / 1000;
    return live && (!session || (this.validSession(session) && session.user.id === user?.id));
  }
  private recheckLater(): void {
    clearTimeout(this.recheckTimer);
    this.recheckTimer = setTimeout(() => void this.restore(), recheckDelay);
  }
  /** 当前会话不能用了。`refusal` 是平台明确的拒绝；null 是一时没核对成。 */
  private refuse(refusal: MediaAccessRefused | null): void {
    this.clearTimers();
    this.publish(
      {
        status: 'unverified',
        user: null,
        message: refusal?.message ?? '账号会话尚未验证，请联网后重试。本机创作仍可继续。'
      },
      refusal
    );
  }
  private stale(generation: number) {
    return this.disposed || generation !== this.generation;
  }
  private validSession(session: Session): boolean {
    return Boolean(
      session.access_token &&
      session.user?.id &&
      Number.isFinite(session.expires_at) &&
      session.expires_at! > Date.now() / 1000
    );
  }
  private clearTimers() {
    clearTimeout(this.expiryTimer);
    clearTimeout(this.recheckTimer);
  }
  private accept(session: Session, user: User) {
    const changed =
      this.current.status !== 'signed-in' ||
      this.current.user?.id !== user.id ||
      this.current.user.email !== (user.email ?? null) ||
      this.verifiedSession?.access_token !== session.access_token;
    this.verifiedSession = { access_token: session.access_token, expires_at: session.expires_at };
    if (changed) this.publish({ status: 'signed-in', user: account(user), message: '' });
    this.clearTimers();
    this.expiryTimer = setTimeout(
      () => {
        this.publish({
          status: 'unverified',
          user: null,
          message: '账号会话已过期，正在重新验证。'
        });
        void this.restore();
      },
      Math.min(2147483647, Math.max(0, session.expires_at! * 1000 - Date.now()))
    );
  }
  private async authenticate(mode: SupabaseAuthMode, email: string, password: string): Promise<void> {
    email = email.trim();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || !password || (mode === 'sign-up' && password.length < 6))
      throw new Error('请输入有效邮箱和密码；注册密码至少 6 位。');
    if (this.mutating || this.disposed) return;
    this.mutating = true;
    const generation = ++this.generation;
    this.clearTimers();
    try {
      const port = await this.port();
      const credentials = { email, password };
      const { data, error } =
        mode === 'sign-in' ? await port.signInWithPassword(credentials) : await port.signUp(credentials);
      if (this.stale(generation)) return;
      if (error) throw error;
      if (data.session && this.validSession(data.session)) this.accept(data.session, data.session.user);
      else if (mode === 'sign-up' && data.user)
        this.publish({
          status: 'signed-out',
          user: null,
          message: '请检查邮箱并完成确认，然后回来登录。'
        });
      else throw authError(null);
    } catch (error) {
      if (this.stale(generation)) return;
      this.publish({ status: 'signed-out', user: null, message: '' });
      throw authError(error);
    } finally {
      this.mutating = false;
    }
  }
}
