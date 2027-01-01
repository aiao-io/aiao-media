/**
 * 平台登录只认登记过的 https 回调地址，页面要在同一个来源下。
 *
 * @vitest-environment-options {"url":"https://media.example.test/admin/login"}
 */
import {
  AuthApiError,
  AuthRetryableFetchError,
  type Session,
  type SupabaseClient,
  type User
} from '@supabase/supabase-js';
import { locks } from 'node:worker_threads';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ProductClient } from '../product-client';
import { pageAddress } from '../shell/page-address';
import { ConsoleAccount } from './console-account';
import {
  ADMIN_SUPABASE_SESSION_KEY,
  ConsoleSession,
  RETIRED_SESSION_KEY,
  type ConsoleClients
} from './console-session';
import { STANDALONE } from './console.testing';

const origin = 'https://media.example.test';
const user = {
  id: '10000000-0000-4000-8000-000000000001',
  email: 'owner@example.test',
  email_confirmed_at: '2026-01-01T00:00:00Z',
  app_metadata: {},
  user_metadata: {},
  aud: 'authenticated',
  created_at: '2026-01-01T00:00:00Z'
} as User;
const stored = {
  access_token: 'access-token',
  refresh_token: 'refresh-token',
  expires_in: 3600,
  expires_at: Math.floor(Date.now() / 1000) + 3600,
  token_type: 'bearer',
  user
} as Session;
const sso = {
  mode: 'platform-sso',
  appId: 'aiao-media',
  oauthClientId: '00000000-0000-4000-8000-000000000001',
  loginUrl: 'https://login.example.test/',
  exchangeUrl: 'https://api.example.test/v1/apps/aiao-media/exchange',
  url: 'https://identity.example.test',
  anonKey: 'sb_publishable_fixture',
  redirectUris: [`${origin}/auth/callback`, `${origin}/admin/auth/callback`]
};

/** 与 SDK 一样把会话留在自己手里：登录写入，退出清掉，续期和别的标签页的改动都体现在 `store.session` 上。 */
function fakeClient(store: { session: Session | null }) {
  const auth = {
    getSession: vi.fn(async () => ({ data: { session: store.session }, error: null as Error | null })),
    refreshSession: vi.fn(async () => ({ data: { session: store.session, user }, error: null })),
    getUser: vi.fn(async () => ({ data: { user: store.session?.user ?? user }, error: null })),
    onAuthStateChange: vi.fn(() => ({ data: { subscription: { unsubscribe: () => undefined } } })),
    signInWithPassword: vi.fn(async () => {
      store.session = stored;
      return { data: { session: stored, user }, error: null as Error | null };
    }),
    signOut: vi.fn(async () => {
      store.session = null;
      return { error: null };
    })
  };
  return { client: { auth } as unknown as SupabaseClient, auth };
}

function setup({ session = null as Session | null, status = {} as object } = {}) {
  const store = { session };
  const { client, auth } = fakeClient(store);
  const platform = {
    startLogin: vi.fn(async () => new URL('https://login.example.test/start')),
    completeLogin: vi.fn(async (): Promise<{ ok: boolean; error?: string }> => {
      store.session = stored;
      return { ok: true };
    })
  };
  const clients = {
    standalone: vi.fn<ConsoleClients['standalone']>(async () => client),
    joint: vi.fn<ConsoleClients['joint']>(async () => ({ client, platform }) as never)
  };
  const requests: string[] = [];
  const platformReplies = { tenant: { tenant_id: '00000000-0000-4000-8000-000000000002' }, allowed: true as unknown };
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string) => {
      requests.push(input);
      if (input === '/api/installation') return Response.json({ ...STANDALONE.status, ...status });
      if (input.endsWith('platform_get_tenant_context')) return Response.json(platformReplies.tenant);
      if (input.endsWith('platform_has_shared_app_permission')) return Response.json(platformReplies.allowed);
      throw new TypeError('Failed to fetch');
    })
  );
  return { console: new ConsoleSession(clients), clients, auth, store, platform, requests, platformReplies };
}

beforeEach(() => localStorage.clear());
afterEach(() => vi.unstubAllGlobals());

describe('独立部署的登录', () => {
  it('用邮箱密码登录，公开配置取自安装状态，不问命令服务', async () => {
    const { console, clients, auth, requests } = setup();
    await console.signIn(' owner@example.test ', 'password');
    expect(auth.signInWithPassword).toHaveBeenCalledWith({ email: 'owner@example.test', password: 'password' });
    expect(clients.standalone.mock.calls[0].slice(0, 2)).toEqual([origin, 'anon-key']);
    expect(console.session.user).toMatchObject({ id: user.id, email: user.email });
    expect(requests).toEqual(['/api/installation']);
    expect(await console.authorization()).toEqual({
      config: { url: origin, anonKey: 'anon-key' },
      session: { access_token: 'access-token' },
      userId: user.id
    });
  });

  it('上次登录过的直接恢复；旧后台另存的令牌清掉，会话的存储键不变', async () => {
    localStorage.setItem(RETIRED_SESSION_KEY, '{"accessToken":"old"}');
    const { console } = setup({ session: stored });
    expect(localStorage.getItem(RETIRED_SESSION_KEY)).toBeNull();
    await console.session.initialize();
    expect(console.session.user?.id).toBe(user.id);
    expect(ADMIN_SUPABASE_SESSION_KEY).toBe('aiao-media-admin-supabase-session-v1');
  });

  it.each([
    [new AuthApiError('Invalid login credentials', 400, 'invalid_credentials'), '邮箱或密码不正确。'],
    [new AuthApiError('Email not confirmed', 400, 'email_not_confirmed'), '请先完成邮箱确认，再登录。'],
    [new AuthApiError('Too many', 429, 'over_request_rate_limit'), '账号请求过于频繁，请稍后再试。'],
    [new AuthRetryableFetchError('Failed to fetch', 0), '账号服务暂不可用，请重试。']
  ])('登录失败给中文原因：%s', async (error, message) => {
    const { console, auth } = setup();
    auth.signInWithPassword.mockResolvedValueOnce({ data: { session: null, user: null }, error } as never);
    await expect(console.signIn('owner@example.test', 'password')).rejects.toThrow(message);
    expect(console.session.user).toBeNull();
  });

  it('邮箱还没验证的账号登录不了', async () => {
    const { console, auth } = setup();
    auth.getUser.mockResolvedValue({ data: { user: { ...user, email_confirmed_at: undefined } }, error: null });
    await expect(console.signIn('owner@example.test', 'password')).rejects.toThrow('请先完成邮箱确认');
    expect(console.session.user).toBeNull();
  });

  it.each([
    ['', 'x'],
    ['not-an-email', 'x'],
    ['owner@example.test', '']
  ])('没填完整不发请求：%s', async (email, password) => {
    const { console, requests } = setup();
    await expect(console.signIn(email, password)).rejects.toThrow('请输入有效邮箱和密码。');
    expect(requests).toEqual([]);
  });

  it.each([
    [{ url: 'http://media.example.test', anonKey: 'anon-key' }, 'Supabase URL 无效'],
    [{ url: 'https://media.example.test/path', anonKey: 'anon-key' }, 'Supabase URL 无效'],
    [{ url: origin, anonKey: 'service_role.key' }, '公开 Key 无效'],
    [null, '账号服务尚未准备好']
  ])('公开配置不对就不连：%o', async (auth, message) => {
    const { console, clients } = setup({ status: { auth } });
    await expect(console.session.initialize()).rejects.toThrow(message);
    expect(clients.standalone).not.toHaveBeenCalled();
  });
});

const offline = () => vi.stubGlobal('navigator', { ...navigator, onLine: false });

describe.each([
  ['独立部署', {}],
  ['联合部署', { auth: sso, business: true }]
])('断网打开后台：%s', (_name, status) => {
  /** 联网确认过一次，然后断网重新打开。 */
  async function reopened(session = stored) {
    const first = setup({ session, status });
    await first.console.session.initialize();
    first.console.session.dispose();
    const parts = setup({ session, status });
    vi.mocked(fetch).mockRejectedValue(new TypeError('Failed to fetch'));
    offline();
    await parts.console.load();
    await parts.console.session.initialize();
    return parts;
  }

  it('上次联网确认过、还没到期的登录直接恢复，不问服务器', async () => {
    const { console, auth, requests } = await reopened();
    expect(console.session.user?.id).toBe(user.id);
    expect(console.session.online).toBe(false);
    expect(auth.getUser).not.toHaveBeenCalled();
    expect(requests).toEqual([]);
  });

  it('到期的不恢复', async () => {
    const { console } = await reopened({ ...stored, expires_at: Math.floor(Date.now() / 1000) - 1 });
    expect(console.session.user).toBeNull();
  });

  it('核对不了角色：按连不上说明，不给出角色，也不当成没有权限', async () => {
    const { console } = await reopened();
    const account = new ConsoleAccount(console.session, new ProductClient(() => console.authorization()));
    await account.ready();
    expect([account.role(), account.workbench()]).toEqual([undefined, undefined]);
    expect([account.unreachable(), account.failure()]).toEqual([true, '连接不上服务，请检查网络后重试。']);
    expect(console.session.user?.id).toBe(user.id);
  });

  it('退出过的不恢复', async () => {
    const first = setup({ session: stored, status });
    await first.console.session.initialize();
    await first.console.session.logout();
    const { console } = setup({ status });
    vi.mocked(fetch).mockRejectedValue(new TypeError('Failed to fetch'));
    offline();
    await console.load();
    await console.session.initialize();
    expect(console.session.user).toBeNull();
  });
});

describe('断网打开之后恢复联网', () => {
  /** 联网登录过一次，再断网打开；`reply` 换成服务器现在的安装状态，或者还是连不上。 */
  async function reopened() {
    const reload = vi.spyOn(pageAddress, 'reload').mockImplementation(() => undefined);
    await setup({ session: stored }).console.session.initialize();
    const parts = setup({ session: stored });
    const reply = { status: null as object | null };
    const request = vi.mocked(fetch).mockImplementation(async () => {
      if (!reply.status) throw new TypeError('Failed to fetch');
      return Response.json({ ...STANDALONE.status, ...reply.status });
    });
    const onLine = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
    await parts.console.load();
    await parts.console.session.initialize();
    expect(parts.console.session.online).toBe(false);
    request.mockClear();
    return { ...parts, reload, reply, request, onLine };
  }
  afterEach(() => vi.restoreAllMocks());

  it('登录设置没变：重新读一次，换成新的，接着续期登录，不重新载入', async () => {
    const { console, auth, reload, reply, request, onLine } = await reopened();
    reply.status = { business: true };
    onLine.mockReturnValue(true);
    await Promise.all([console.session.reconnect(), console.session.reconnect()]);
    expect(request.mock.calls.map(([url]) => url)).toEqual(['/api/installation']);
    expect(console.installation()).toMatchObject({ status: { business: true } });
    expect(auth.refreshSession).toHaveBeenCalled();
    expect(console.session.online).toBe(true);
    expect(console.session.user?.id).toBe(user.id);
    await console.session.reconnect();
    expect(request).toHaveBeenCalledOnce();
    expect(reload).not.toHaveBeenCalled();
  });

  it.each([
    ['换了公开密钥', { auth: { url: origin, anonKey: 'rotated-key' } }],
    ['改成联合部署', { auth: sso, business: true }],
    ['重新装过，还没初始化', { initialized: false, bootstrapRequired: true }]
  ])('%s：整页重来，不拿旧设置去续期', async (_case, status) => {
    const { console, auth, reload, reply, request, onLine } = await reopened();
    reply.status = status;
    onLine.mockReturnValue(true);
    const settled = vi.fn();
    void console.session.reconnect().then(settled, settled);
    await vi.waitFor(() => expect(reload).toHaveBeenCalledOnce());
    await new Promise(resolve => setTimeout(resolve));
    expect(request.mock.calls.map(([url]) => url)).toEqual(['/api/installation']);
    expect(auth.refreshSession).not.toHaveBeenCalled();
    expect(auth.signOut).not.toHaveBeenCalled();
    // 页面就要没了，等着续期结果的地方都不再往下走
    expect(settled).not.toHaveBeenCalled();
    expect(console.session.user?.id).toBe(user.id);
  });

  it('还是连不上安装接口：和以前一样接着续期；下次恢复联网再读', async () => {
    const { console, reload, reply, request, onLine } = await reopened();
    await console.session.reconnect();
    expect(request).not.toHaveBeenCalled();
    onLine.mockReturnValue(true);
    await console.session.reconnect();
    expect(request).toHaveBeenCalledOnce();
    expect(console.session.online).toBe(true);
    reply.status = {};
    await console.session.reconnect();
    expect(request).toHaveBeenCalledTimes(2);
    expect(reload).not.toHaveBeenCalled();
  });
});

describe('每次请求取的授权', () => {
  async function signedIn() {
    const parts = setup();
    await parts.console.signIn('owner@example.test', 'password');
    return parts;
  }

  it('用续期后的令牌', async () => {
    const { console, store } = await signedIn();
    store.session = { ...stored, access_token: 'renewed-token' };
    expect((await console.authorization()).session.access_token).toBe('renewed-token');
  });

  it('别的标签页退出或换了账号之后不再放行', async () => {
    const { console, store } = await signedIn();
    store.session = null;
    await expect(console.authorization()).rejects.toMatchObject({ status: 401 });
    store.session = { ...stored, user: { ...user, id: 'other-user' } };
    await expect(console.authorization()).rejects.toMatchObject({ status: 401 });
  });

  it('续期时断网只让这一次失败；续期凭据失效才要求重新登录', async () => {
    const { console, auth } = await signedIn();
    const fail = (error: Error) => auth.getSession.mockResolvedValueOnce({ data: { session: null }, error });
    fail(new AuthRetryableFetchError('Failed to fetch', 0));
    await expect(console.authorization()).rejects.toThrow('账号服务暂不可用');
    expect((await console.authorization()).userId).toBe(user.id);
    fail(new AuthApiError('Invalid Refresh Token', 400, 'refresh_token_not_found'));
    await expect(console.authorization()).rejects.toMatchObject({ status: 401 });
  });

  it('没有登录时是 401', async () => {
    await expect(setup().console.authorization()).rejects.toMatchObject({ status: 401 });
  });
});

describe('联合部署的登录', () => {
  const callback = new URL(`${origin}/admin/auth/callback?code=once`);
  const joint = (status: object = {}) => setup({ status: { auth: sso, business: true, ...status } });

  it('不接受邮箱密码，跳去平台登录', async () => {
    const { console, clients, auth, platform } = joint();
    await expect(console.signIn('owner@example.test', 'password')).rejects.toThrow('请使用平台统一登录。');
    expect(auth.signInWithPassword).not.toHaveBeenCalled();
    expect(await console.startPlatformLogin()).toBe('https://login.example.test/start');
    // 还没去登录页就被拦下时说明原因，不显示错误码
    platform.startLogin.mockRejectedValueOnce(new Error('network_unavailable'));
    await expect(console.startPlatformLogin()).rejects.toThrow('现在连不上平台，请稍后重新登录。');
    expect(clients.standalone).not.toHaveBeenCalled();
  });

  it('回调只认 /admin/auth/callback，授权码失效时说明要重新登录', async () => {
    const { console, platform } = joint();
    await expect(console.completePlatformLogin(new URL(`${origin}/auth/callback?code=x`))).rejects.toThrow(
      '平台登录回调无效。'
    );
    platform.completeLogin.mockResolvedValueOnce({ ok: false, error: 'code_expired' });
    await expect(console.completePlatformLogin(callback)).rejects.toThrow('登录回调已失效，请重新登录。');
    await console.completePlatformLogin(callback);
    expect(console.session.user?.id).toBe(user.id);
  });

  it('平台账号的邮箱没有验证时说明要先验证，不让人反复登录', async () => {
    const { console, auth } = joint();
    auth.getUser.mockResolvedValue({ data: { user: { ...user, email_confirmed_at: undefined } }, error: null });
    await expect(console.completePlatformLogin(callback)).rejects.toThrow(
      '平台账号的邮箱还没有验证，请先在平台完成验证，再登录。'
    );
    expect(console.session.user).toBeNull();
  });

  it('每次请求都向平台核对应用权限：收回了是 403，平台连不上只算一时失败', async () => {
    const { console, platformReplies, requests } = joint();
    await console.completePlatformLogin(callback);
    expect((await console.authorization()).config.url).toBe(sso.url);
    platformReplies.allowed = false;
    await expect(console.authorization()).rejects.toMatchObject({ status: 403 });
    platformReplies.allowed = 'broken';
    platformReplies.tenant = {} as never;
    await expect(console.authorization()).rejects.toThrow();
    expect(requests.filter(url => url.endsWith('platform_has_shared_app_permission'))).toHaveLength(2);
  });

  it('平台说这个账号用不了应用：说明后台只给有权限的员工用，不引导他反复登录', async () => {
    const { console, platform } = joint();
    platform.completeLogin.mockResolvedValueOnce({ ok: false, error: 'access_denied' });
    await expect(console.completePlatformLogin(callback)).rejects.toThrow(
      '这个账号进不了后台，后台只给有权限的员工使用。请换一个账号登录。'
    );
    expect(console.session.user).toBeNull();
  });

  it('普通用户的会话有效也进不了后台：不问平台就拒绝，没有后台角色，说明只给员工用', async () => {
    const { console, store, requests } = joint();
    await console.completePlatformLogin(callback);
    const claims = btoa(JSON.stringify({ sub: user.id, role: 'platform_customer' }));
    store.session = { ...stored, access_token: `header.${claims}.signature` };
    requests.length = 0;
    const message = '后台只给员工使用，请换员工账号登录。';
    await expect(console.authorization()).rejects.toMatchObject({ status: 403, message });
    const account = new ConsoleAccount(console.session, new ProductClient(() => console.authorization()));
    await account.ready();
    expect([account.role(), account.refusal(), account.failure()]).toEqual([null, message, '']);
    expect(requests).toEqual([]);
  });

  it('只管换会话，不核对应用权限：恢复的会话也要核对，所以都放在预览页和登录守卫里', async () => {
    const { console, platformReplies, requests } = joint({ business: false });
    platformReplies.allowed = false;
    await console.completePlatformLogin(callback);
    expect(console.session.user?.id).toBe(user.id);
    expect(requests).toEqual(['/api/installation']);
  });
});

describe('联合部署的登录存在本机', () => {
  const adminKey = 'aiao.auth.identity.example.test.aiao-media-admin.session';
  const webKey = 'aiao.auth.identity.example.test.aiao-media.session';
  const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const session_id = '20000000-0000-4000-8000-000000000001';
  const accessToken = () =>
    [{ alg: 'HS256', typ: 'JWT' }, { sub: user.id, session_id, role, exp: stored.expires_at }, {}]
      .map(encode)
      .join('.');
  /** 换到的令牌里写的数据库角色。 */
  let role: string;
  const exchanges: Record<string, string>[] = [];
  /** 平台换会话时的回答，不设就是成功。 */
  let refuse: (() => Response) | null = null;
  /** 平台说本机记着的会话为什么结束：null 是还在用，或者说不清。 */
  let ending: string | null = null;

  /** 用真的平台 SDK 和 supabase-js，只替换网络：存储键和发给平台的应用标识以它们实际写出来的为准。 */
  beforeEach(() => {
    exchanges.length = 0;
    refuse = null;
    ending = null;
    role = 'authenticated';
    sessionStorage.clear();
    // 浏览器都有，jsdom 没有：几个标签页靠它排队登录和退出
    Object.defineProperty(navigator, 'locks', { configurable: true, value: locks });
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL, init?: RequestInit) => {
        const url = String(input);
        if (url === '/api/installation') return Response.json({ ...STANDALONE.status, auth: sso, business: true });
        if (url === sso.exchangeUrl) {
          exchanges.push(JSON.parse(String(init?.body)) as Record<string, string>);
          return refuse?.() ?? Response.json({ access_token: accessToken(), refresh_token: 'refresh-token' });
        }
        if (url.endsWith('/auth/v1/user')) return Response.json(user);
        if (url.endsWith('/platform_session_ending')) return Response.json(ending);
        if (url.includes('/auth/v1/logout')) return new Response(null, { status: 204 });
        throw new TypeError('Failed to fetch');
      })
    );
  });

  afterEach(() => Reflect.deleteProperty(navigator, 'locks'));

  async function signIn(): Promise<ConsoleSession> {
    const console = new ConsoleSession();
    const login = new URL(await console.startPlatformLogin());
    expect(login.searchParams.get('app_id')).toBe(sso.appId);
    const answer = new URLSearchParams({ code: 'a'.repeat(43), state: login.searchParams.get('state')! });
    await console.completePlatformLogin(new URL(`${origin}/admin/auth/callback?${answer}`));
    return console;
  }

  it('存在后台自己的键下，向平台登录和换会话仍用登记的应用标识；重新打开直接恢复，不用再去平台', async () => {
    const first = await signIn();
    expect(exchanges).toEqual([expect.objectContaining({ app_id: sso.appId, redirect_uri: sso.redirectUris[1] })]);
    expect(Object.keys(localStorage).filter(key => key.endsWith('.session'))).toEqual([adminKey]);
    first.session.dispose();

    const { session } = new ConsoleSession();
    await session.initialize();
    expect(session.user?.id).toBe(user.id);
    expect(exchanges).toHaveLength(1);
  });

  it.each<[string, () => Response, string]>([
    ['没有应用权限', () => new Response('{}', { status: 403 }), '没有此应用权限，或应用已停用，请联系平台管理员。'],
    ['应用已经下架', () => Response.json({ error: 'app_retired' }, { status: 410 }), '这个应用已经下架。'],
    ['平台出错', () => new Response('{}', { status: 503 }), '现在连不上平台，请稍后重新登录。'],
    [
      '断网',
      () => {
        throw new TypeError('Failed to fetch');
      },
      '现在连不上平台，请稍后重新登录。'
    ],
    ['授权码用过了', () => new Response('{}', { status: 409 }), '登录回调已失效，请重新登录。']
  ])('平台拒绝换会话时照实说原因：%s', async (_name, answer, reason) => {
    refuse = answer;
    await expect(signIn()).rejects.toThrow(reason);
    expect(localStorage.getItem(adminKey)).toBeNull();
  });

  it('普通用户登录后台：不留下登录，说明只给员工使用', async () => {
    role = 'platform_customer';
    await expect(signIn()).rejects.toThrow('后台只给有权限的员工使用');
    expect(localStorage.getItem(adminKey)).toBeNull();
  });

  it('登录过的账号和用户端各记一份', async () => {
    localStorage.setItem('aiao.auth.aiao-media.accounts', 'web-accounts');
    await signIn();
    expect(localStorage.getItem('aiao.auth.aiao-media.accounts')).toBe('web-accounts');
    expect(localStorage.getItem('aiao.auth.aiao-media.accounts.admin')).toContain(user.id);
  });

  it.each<[string, (console: ConsoleSession) => Promise<unknown>]>([
    ['点退出', console => console.session.logout()],
    [
      '平台说账号已经停用',
      console => {
        ending = 'account_disabled';
        return console.startPlatformLogin();
      }
    ]
  ])('%s：只清登录，这台设备上的别的内容一项不少', async (_name, leave) => {
    const console = await signIn();
    localStorage.setItem('workbench-draft', '还没提交的修改');
    sessionStorage.setItem('workbench-view', '打开的页面');
    await leave(console);
    expect(localStorage.getItem(adminKey)).toBeNull();
    expect(localStorage.getItem('workbench-draft')).toBe('还没提交的修改');
    expect(sessionStorage.getItem('workbench-view')).toBe('打开的页面');
  });

  it('退出只清后台自己的，用户端的登录还在', async () => {
    localStorage.setItem(webKey, 'web-session');
    const { session } = await signIn();
    expect(localStorage.getItem(adminKey)).toContain('refresh-token');
    await session.logout();
    expect(localStorage.getItem(adminKey)).toBeNull();
    expect(localStorage.getItem(webKey)).toBe('web-session');
  });
});
