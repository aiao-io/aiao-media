import {
  checkMediaPlatformAccess,
  MediaAccessRefused,
  mediaSsoCallbacks,
  mediaSsoExchangeFailure,
  mediaSsoRedirect,
  type MediaPlatformSso
} from '@aiao-media/api-contracts';
import type { createPlatformAuth } from '@aiao/platform-auth';
import {
  AuthSession,
  registerAuthSession,
  type AuthConfig,
  type AuthSessionOptions
} from '@aiao/rx-collaboration/auth';
import { InjectionToken, makeEnvironmentProviders, signal, type EnvironmentProviders } from '@angular/core';
import type { SupabaseClient } from '@supabase/supabase-js';
import { CONSOLE_ACCESS } from '../ops/console-access';
import { ProductClient, ProductRequestError, unreachable, type ProductAuthorization } from '../product-client';
import { pageAddress } from '../shell/page-address';
import { ConsoleAccount } from './console-account';
import { readInstallation, type Installation } from './installation';
import { followNetwork } from './reconnect';

/** 协作包的接口前缀，也是它登记会话用的键。 */
const COLLABORATION_API = '/collaboration-api';
/** 独立部署的登录状态存在这个键下，后面接账号服务的地址。换外壳不改它，已登录的管理员不用重新登录。 */
export const ADMIN_SUPABASE_SESSION_KEY = 'aiao-media-admin-supabase-session-v1';
/** 旧后台另存的一份令牌，会话层里已经有了，启动时清掉。 */
export const RETIRED_SESSION_KEY = 'aiao-media-admin-session-v1';

type SupabaseClientFactory = NonNullable<AuthSessionOptions['createClient']>;
type PlatformAuth = ReturnType<typeof createPlatformAuth>;

/** 两种登录方式各自建客户端的办法，测试里替换。 */
export interface ConsoleClients {
  standalone(...args: Parameters<SupabaseClientFactory>): Promise<SupabaseClient>;
  joint(config: MediaPlatformSso): Promise<{ client: SupabaseClient; platform: PlatformAuth }>;
}

/** 后台访问账号服务的统一请求约束：不带 Cookie、不缓存、不跟随跳转、15 秒超时。 */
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

/** SDK 记着在这个浏览器登录过的账号，键只按应用分。两端各登各的，后台的换一个键，不然会把用户端的账号当成自己的。 */
const adminAccounts = {
  getItem: (key: string) => localStorage.getItem(`${key}.admin`),
  setItem: (key: string, value: string) => localStorage.setItem(`${key}.admin`, value),
  removeItem: (key: string) => localStorage.removeItem(`${key}.admin`)
};

const browserClients: ConsoleClients = {
  async standalone(url, key, options) {
    const { createClient } = await import('@supabase/supabase-js');
    return createClient(url, key, {
      ...options,
      auth: { ...options?.auth, storageKey: `${ADMIN_SUPABASE_SESSION_KEY}:${encodeURIComponent(url)}` },
      global: { fetch: hardenedFetch }
    });
  },
  async joint(config) {
    const { createPlatformAuth, createPlatformSupabaseClient } = await import('@aiao/platform-auth');
    const redirectUri = mediaSsoRedirect(config, 'admin', new URL(location.href));
    // 这个标识只影响本机的存储键和标签页之间的广播：和用户端分开存，两端各自退出、续期、换账号
    const client = createPlatformSupabaseClient(
      config.url,
      config.anonKey,
      `${config.appId}-admin`,
      undefined,
      config.oauthClientId
    );
    const adapters = {
      transaction: sessionStorage,
      session: client.auth,
      durableStorage: adminAccounts,
      // 和用户端一样，退出和停用都不删本机内容
      clearLocalState: async () => undefined,
      identity: { url: config.url, publishableKey: config.anonKey }
    };
    return { client, platform: createPlatformAuth({ ...config, redirectUri }, adapters) };
  }
};

function publicConfig(auth: { url: string; anonKey: string } | null): AuthConfig {
  if (!auth) throw new Error('账号服务尚未准备好，请重新检查安装状态。');
  const url = new URL(auth.url.trim());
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
  const supabaseKey = auth.anonKey.trim();
  if (!supabaseKey || supabaseKey.includes('service_role') || supabaseKey.includes('secret'))
    throw new Error('Supabase 公开 Key 无效。');
  return { supabaseUrl: url.origin, supabaseKey };
}

function signInError(error: unknown): Error {
  const { code, status } = error as { code?: string; status?: number };
  return new Error(
    code === 'invalid_credentials' ? '邮箱或密码不正确。'
    : code === 'email_not_confirmed' ? '请先完成邮箱确认，再登录。'
    : status === 429 ? '账号请求过于频繁，请稍后再试。'
    : '账号服务暂不可用，请重试。'
  );
}

const notForThisAccount = '这个账号进不了后台，后台只给有权限的员工使用。请换一个账号登录。';

/** 没有回应时报的错和运营函数一样：断网时联合部署的页面说的、给的，和独立部署一样。 */
const platformFetch: typeof fetch = (...request) => fetch(...request).catch(unreachable);

/** 登录设置一样不一样。重新装过、还没初始化的部署没有账号可登录，也算变了。 */
const sameLogin = ({ status: a }: Installation, { status: b }: Installation): boolean =>
  a.initialized === b.initialized && JSON.stringify(a.auth) === JSON.stringify(b.auth);

/**
 * 后台的登录：安装状态、协作包的会话和登录方式接在一起。
 *
 * @remarks 公开配置从 `/api/installation` 读，不经命令服务，所以命令服务停了也能登录。会话本身用协作包的 `AuthSession`，
 * 工作台、账号菜单和运营页共用同一个。
 */
export class ConsoleSession {
  private loading: Promise<Installation> | null = null;
  private confirming: Promise<void> | null = null;
  private platform: PlatformAuth | null = null;
  readonly session: AuthSession;
  readonly installation = signal<Installation | null>(null);
  /** 要在登录页上显示的一句话：登录回调失败的原因，或安装完成的提示。 */
  readonly notice = signal('');

  constructor(clients: ConsoleClients = browserClients) {
    localStorage.removeItem(RETIRED_SESSION_KEY);
    this.session = new AuthSession(COLLABORATION_API, {
      loadConfig: async () => {
        const { status, sso } = await this.load();
        return publicConfig(sso ?? status.auth);
      },
      createClient: async (...args) => {
        const { sso } = await this.load();
        if (!sso) return clients.standalone(...args);
        const { client, platform } = await clients.joint(sso);
        this.platform = platform;
        return client;
      }
    });
    // 登录页、运营页（followNetwork）和工作台的控制器恢复联网时都调它，所以在这里接一次就够
    const reconnect = this.session.reconnect.bind(this.session);
    this.session.reconnect = async () => {
      await (this.confirming ??= this.confirmInstallation().finally(() => (this.confirming = null)));
      await reconnect();
    };
  }

  /** 安装状态，成功一次之后不再读；断网时用的是上次存下的，恢复联网时再读一次；失败不缓存，下一次重新读。 */
  load(): Promise<Installation> {
    this.loading ??= readInstallation().then(
      installation => {
        this.installation.set(installation);
        return installation;
      },
      (error: unknown) => {
        this.loading = null;
        throw error;
      }
    );
    return this.loading;
  }

  /** 首次安装提交、或者恢复联网之后重新读。 */
  reload(): Promise<Installation> {
    this.loading = null;
    return this.load();
  }

  async signIn(email: string, password: string): Promise<void> {
    const address = email.trim();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(address) || !password) throw new Error('请输入有效邮箱和密码。');
    if ((await this.load()).sso) throw new Error('请使用平台统一登录。');
    try {
      await this.session.initialize();
      await this.session.signIn(auth => auth.signInWithPassword({ email: address, password }));
    } catch (error) {
      throw signInError(error);
    }
  }

  /** @returns 平台登录页的地址 */
  async startPlatformLogin(): Promise<string> {
    await this.session.initialize();
    if (!this.platform) throw new Error('平台统一登录未配置。');
    const address = await this.platform.startLogin('zh-CN').catch((error: Error) => {
      throw new Error(mediaSsoExchangeFailure(error.message, 'admin'), { cause: error });
    });
    return address.href;
  }

  async completePlatformLogin(callback: URL): Promise<void> {
    await this.session.initialize();
    const platform = this.platform;
    if (!platform || callback.pathname !== mediaSsoCallbacks[1]) throw new Error('平台登录回调无效。');
    let failure = '平台会话无法验证，请重新登录。';
    try {
      await this.session.signIn(async auth => {
        const result = await platform.completeLogin(callback);
        if (result.ok) return auth.getSession();
        const reason: string = result.error;
        failure = reason === 'access_denied' ? notForThisAccount : mediaSsoExchangeFailure(reason, 'admin');
        return { data: { session: null }, error: new Error(result.error) };
      });
    } catch (error) {
      if ((error as { code?: string }).code === 'email_not_confirmed')
        failure = '平台账号的邮箱还没有验证，请先在平台完成验证，再登录。';
      throw new Error(failure, { cause: error });
    }
  }

  /**
   * 当前有效的令牌和账号，每次请求都来取：令牌约一小时过期，会话层自己续期。
   *
   * @throws ProductRequestError 401：没有登录或续不了期；403：平台收回了权限；0：连不上平台
   */
  async authorization(): Promise<ProductAuthorization> {
    const { auth, user } = this.session;
    if (!auth || !user) throw new ProductRequestError(401, '登录已失效，请重新登录。');
    const { status, sso } = await this.load();
    const { data, error } = await auth.auth.getSession();
    // 断网时留着当前会话，恢复后接着用；其他错误说明续期凭据已经失效
    if (error?.name === 'AuthRetryableFetchError') throw new Error('账号服务暂不可用，请重试。');
    if (data.session?.user.id !== user.id) throw new ProductRequestError(401, '登录已失效，请重新登录。');
    const token = data.session.access_token;
    if (sso)
      await checkMediaPlatformAccess(sso, token, 'admin', platformFetch).catch((failure: unknown) => {
        throw failure instanceof MediaAccessRefused ? new ProductRequestError(403, failure.message) : failure;
      });
    const { supabaseUrl, supabaseKey } = publicConfig(sso ?? status.auth);
    return {
      config: { url: supabaseUrl, anonKey: supabaseKey },
      session: { access_token: token },
      userId: user.id
    };
  }

  /**
   * 断网打开的页面用的是上次存下的安装状态，恢复联网时先重新读一次，再去续期登录。
   *
   * @remarks 登录设置变了就整页重来：会话是按旧设置建好的，拿它续期会被拒绝，本机还有效的登录也跟着清掉。
   * 这时不再返回，等着续期结果的地方都不往下走。
   */
  private async confirmInstallation(): Promise<void> {
    const used = this.installation();
    if (!used?.remembered || !navigator.onLine) return;
    if (sameLogin(used, await this.reload())) return;
    pageAddress.reload();
    await new Promise<never>(() => undefined);
  }
}

export const CONSOLE_SESSION = new InjectionToken<ConsoleSession>('CONSOLE_SESSION');

/**
 * 后台的登录、账号和运营页要的 `CONSOLE_ACCESS`。会话要先登记给协作包，它的账号菜单和工作台才会用同一个，
 * 所以在建应用之前就建好，不等注入。
 */
export function provideConsole(session = new ConsoleSession()): EnvironmentProviders {
  registerAuthSession(session.session);
  const client = new ProductClient(() => session.authorization());
  const account = new ConsoleAccount(session.session, client);
  followNetwork(session.session, account);
  return makeEnvironmentProviders([
    { provide: CONSOLE_SESSION, useValue: session },
    { provide: ConsoleAccount, useValue: account },
    {
      provide: CONSOLE_ACCESS,
      useValue: { client, identity: account.identity, role: account.role, check: () => account.check() }
    }
  ]);
}
