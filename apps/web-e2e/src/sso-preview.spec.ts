import { expect, test, type BrowserContext, type Locator, type Page } from '@playwright/test';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { extname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { multimodalCatalog } from './multimodal-fixture.ts';

const root = fileURLToPath(new URL('../../../tmp/media-self-sso-hosted/web/', import.meta.url));
const appId = 'aiao-media';
const member = {
  id: '00000000-0000-4000-8000-000000000001',
  email: 'fixture@example.test',
  aud: 'authenticated',
  email_confirmed_at: '2026-12-01T00:00:00Z'
};
const other = { ...member, id: '00000000-0000-4000-8000-000000000002', email: 'other@example.test' };
/** 普通用户：令牌里的数据库角色和员工不同，不属于任何组织。 */
const customer = { ...member, id: '00000000-0000-4000-8000-000000000003', email: 'customer@example.test' };
type Surface = 'web' | 'admin';
const sessionIds = { web: '00000000-0000-4000-8000-0000000000a1', admin: '00000000-0000-4000-8000-0000000000a2' };
const payload = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
/** 平台给两端各发一个会话，令牌里写着是哪一端、哪个账号的。 */
function tokens(surface: Surface, account: typeof member) {
  const exp = Math.floor(Date.now() / 1000) + 3600;
  const role = account === customer ? 'platform_customer' : 'authenticated';
  const claims = payload({ sub: account.id, exp, role, session_id: sessionIds[surface] });
  return {
    access_token: `${payload({ alg: 'HS256', typ: 'JWT' })}.${claims}.Zml4dHVyZQ`,
    refresh_token: `${surface}.${account.id}`
  };
}
const accountOf = (id: string) => [other, customer].find(account => account.id === id) ?? member;
const claimsOf = (authorization: string) =>
  JSON.parse(Buffer.from(authorization.split('.')[1], 'base64url').toString()) as {
    sub: string;
    role: string;
    session_id: string;
  };
const usersPage = { total: 0, users: [] };
const adminAccount = {
  userId: member.id,
  email: member.email,
  createdAt: '2026-12-01T00:00:00Z',
  lastSignInAt: null,
  role: 'admin',
  workbench: true
};
const types = new Map([
  ['.html', 'text/html'],
  ['.js', 'text/javascript'],
  ['.css', 'text/css'],
  ['.json', 'application/json'],
  ['.wasm', 'application/wasm']
]);

/** `business` 为 false 时是登录预发环境，管理端只有预览页。 */
async function environment(context: BrowserContext, name: string, { admin = true, business = false } = {}) {
  const media = `https://media.${name}.example.test`;
  const login = `https://login.${name}.example.test`;
  const api = `https://api.${name}.example.test`;
  const identity = `https://identity.${name}.example.test`;
  /** 换成现在的平台之前用的账号服务。 */
  const previous = `https://previous.${name}.example.test`;
  const code = 'sso.' + 'a'.repeat(43);
  const redirects = ['/auth/callback', '/admin/auth/callback'].map(path => media + path);
  const start = new Map<string, string>();
  const completed: string[] = [];
  /** 在账号服务注销过、续过期的是哪一端的会话。 */
  const signedOut: Surface[] = [];
  const renewed: Surface[] = [];
  /** 启用同步时创建工作区的请求。 */
  const workspaceRequests: string[] = [];
  /** `account` 是平台上现在登录着的账号。 */
  const state = { admin, use: true, online: true, account: member, migrated: true, icpFiling: '' };
  const cors = {
    'access-control-allow-origin': media,
    'access-control-allow-headers': '*',
    'access-control-allow-methods': 'GET,POST,OPTIONS'
  };
  await context.route(`${media}/**`, async route => {
    const path = new URL(route.request().url()).pathname;
    // 断网时只剩离线脚本存着的静态文件，这里仍由测试给出
    if (path.startsWith('/api/') && !state.online) return route.abort('internetdisconnected');
    if (path === '/api/installation')
      return route.fulfill({
        json: {
          business,
          initialized: true,
          managed: true,
          bootstrapRequired: false,
          auth: {
            mode: 'platform-sso',
            appId,
            loginUrl: login + '/',
            exchangeUrl: `${api}/v1/apps/${appId}/exchange`,
            oauthClientId: '00000000-0000-4000-8000-000000000010',
            url: state.migrated ? identity : previous,
            anonKey: 'sb_publishable_fixture',
            redirectUris: redirects,
            ...(state.migrated ? { previousDataOrigin: previous } : {})
          },
          ...(state.icpFiling ? { icpFiling: state.icpFiling } : {})
        }
      });
    // 配音页要能写字，平台得开放这项能力，回答 404 就是没有开放
    if (path === '/api/media/capabilities') return route.fulfill({ json: multimodalCatalog });
    if (path.startsWith('/api/')) return route.fulfill({ status: 404, json: {} });
    const entry =
      ['/', '/auth/callback', '/images', '/tts'].includes(path) ? 'index.html'
        // 和线上一样：/admin/ 下不带扩展名的地址都是后台页面
      : /^\/admin\/[^.]*$/.test(path) ? 'admin/index.html'
      : path.slice(1);
    const file = resolve(root, entry);
    if (!file.startsWith(root)) return route.abort();
    const body = await readFile(file).catch(() => null);
    return body ?
        route.fulfill({ contentType: types.get(extname(entry)) ?? 'application/octet-stream', body })
      : route.abort();
  });
  await context.route(`${login}/**`, route => {
    const url = new URL(route.request().url());
    const redirect = String(url.searchParams.get('redirect_uri'));
    const state = String(url.searchParams.get('state'));
    expect(redirects).toContain(redirect);
    expect(url.searchParams.get('app_id')).toBe(appId);
    start.set(redirect, String(url.searchParams.get('code_challenge')));
    const target = JSON.stringify(`${redirect}?${new URLSearchParams({ code, state })}`);
    // 由登录页自己跳回去：用 303 回答的话，跳转之后的请求 Playwright 不一定拦得住
    return route.fulfill({ contentType: 'text/html', body: `<script>location.replace(${target})</script>` });
  });
  await context.route(`${api}/**`, route => {
    const request = route.request();
    if (request.method() === 'OPTIONS') return route.fulfill({ status: 204, headers: cors });
    const body = request.postDataJSON() as {
      app_id: string;
      redirect_uri: string;
      code: string;
      code_verifier: string;
    };
    expect(request.headers()['origin']).toBe(media);
    expect(body.app_id).toBe(appId);
    expect(body.code).toBe(code);
    expect(createHash('sha256').update(body.code_verifier).digest('base64url')).toBe(start.get(body.redirect_uri));
    completed.push(body.redirect_uri);
    const surface = body.redirect_uri === redirects[0] ? 'web' : 'admin';
    return route.fulfill({ headers: cors, json: tokens(surface, state.account) });
  });
  await context.route(new RegExp(`^(${identity}|${previous})/`), route => {
    if (!state.online) return route.abort('internetdisconnected');
    const request = route.request();
    if (request.method() === 'OPTIONS') return route.fulfill({ status: 204, headers: cors });
    const path = new URL(request.url()).pathname;
    if (path === '/auth/v1/user')
      return route.fulfill({ headers: cors, json: accountOf(claimsOf(request.headers()['authorization']).sub) });
    if (path === '/auth/v1/oauth/token') {
      const token = String(new URLSearchParams(request.postData() ?? '').get('refresh_token'));
      const [surface, id] = token.split('.') as [Surface, string];
      renewed.push(surface);
      const user = accountOf(id);
      return route.fulfill({
        headers: cors,
        json: { ...tokens(surface, user), token_type: 'bearer', expires_in: 3600, user }
      });
    }
    if (path === '/auth/v1/logout') {
      const { session_id } = claimsOf(request.headers()['authorization']);
      signedOut.push(session_id === sessionIds.web ? 'web' : 'admin');
      return route.fulfill({ status: 204, headers: cors });
    }
    // 平台说本机记着的会话为什么结束：null 是还在用，或者说不清。只有它不带登录令牌
    if (path === '/rest/v1/rpc/platform_session_ending') return route.fulfill({ headers: cors, json: null });
    const isCustomer = claimsOf(request.headers()['authorization']).role === 'platform_customer';
    // 普通用户没有组织，后台的函数也没有给他
    if (isCustomer && /platform_get_tenant_context|media_console_/.test(path))
      return route.fulfill({ status: 403, headers: cors, json: {} });
    if (path === '/rest/v1/rpc/platform_get_tenant_context')
      return route.fulfill({ headers: cors, json: { tenant_id: '00000000-0000-4000-8000-000000000011' } });
    if (path === '/rest/v1/rpc/platform_has_shared_app_permission') {
      const body = request.postDataJSON() as { permission: string };
      return route.fulfill({ headers: cors, json: state[body.permission.endsWith(':admin') ? 'admin' : 'use'] });
    }
    if (path === '/rest/v1/rpc/media_sso_member_authorized') return route.fulfill({ headers: cors, json: state.use });
    if (path === '/rest/v1/rpc/media_console_account') return route.fulfill({ headers: cors, json: adminAccount });
    if (path === '/rest/v1/rpc/media_console_users') return route.fulfill({ headers: cors, json: usersPage });
    if (path === '/rest/v1/rpc/media_sync_capabilities')
      return route.fulfill({ headers: cors, json: { protocol: 1, rls: true, metadataOnly: true } });
    if (path.includes('workspace') && request.method() === 'POST') {
      workspaceRequests.push(path);
      return route.fulfill({ status: 503, headers: cors, json: {} });
    }
    return route.fulfill({ headers: cors, json: [] });
  });
  return {
    media,
    redirects,
    completed,
    signedOut,
    renewed,
    workspaceRequests,
    state,
    keys: {
      web: `aiao.auth.${new URL(identity).host}.${appId}.session`,
      admin: `aiao.auth.${new URL(identity).host}.${appId}-admin.session`
    },
    async network(online: boolean) {
      state.online = online;
      await context.setOffline(!online);
    }
  };
}

const verified = (page: Page) => page.getByRole('heading', { name: '平台管理员身份已验证' });
/** 本机存着哪几份登录。 */
const stored = (page: Page) =>
  page.evaluate(() =>
    Object.keys(localStorage)
      .filter(key => key.startsWith('aiao.auth.') && key.endsWith('.session'))
      .sort()
  );

const session = (page: Page, key: string) => page.evaluate(name => localStorage.getItem(name), key);
/** 令牌到期：把本机存的到期时间改到过去，重新打开时就要续期。 */
async function expire(page: Page, key: string) {
  await page.evaluate(name => {
    const value = JSON.parse(String(localStorage.getItem(name))) as object;
    localStorage.setItem(name, JSON.stringify({ ...value, expires_at: Math.floor(Date.now() / 1000) - 60 }));
  }, key);
  await page.reload();
}

async function signInWeb(page: Page, media: string) {
  await page.goto(media);
  await page.getByRole('button', { name: '登录账号', exact: true }).click();
  await expect(page.locator('input[type=password]')).toHaveCount(0);
  await page.getByRole('button', { name: '前往统一登录', exact: true }).click();
  await expect(page.getByRole('heading', { name: '已登录', exact: true })).toBeVisible();
}
async function signInAdmin(page: Page, media: string) {
  await page.goto(`${media}/admin/`);
  await expect(page.locator('input[type=password]')).toHaveCount(0);
  await page.getByRole('button', { name: '前往平台统一登录' }).click();
  await expect(verified(page)).toBeVisible();
}

for (const name of ['alpha', 'beta']) {
  test(`同一预发包使用 ${name} 的运行配置完成 Web 和 Admin 回调，两端各存一份登录，刷新后台不用再登录`, async ({
    context,
    page
  }) => {
    const { media, redirects, completed, keys } = await environment(context, name);
    await signInWeb(page, media);
    await expect(page).toHaveURL(`${media}/`);
    await signInAdmin(page, media);
    await expect(page).toHaveURL(`${media}/admin/preview`);
    expect(await stored(page)).toEqual([keys.admin, keys.web]);
    expect(await page.evaluate(() => localStorage.getItem('aiao-media-admin-session-v1'))).toBeNull();
    await page.reload();
    await expect(verified(page)).toBeVisible();
    expect(completed).toEqual(redirects);
  });
}

test('部署环境给了备案号，没登录也能在登录按钮下面看到，点开是工信部网站；没给就不显示', async ({ context, page }) => {
  const { media, state } = await environment(context, 'filing');
  const sidebar = page.getByRole('complementary', { name: '工作台导航' });
  const link = sidebar.getByRole('link', { name: /ICP备/ });
  const box = async (locator: Locator) => (await locator.boundingBox())!;
  await page.goto(media);
  await expect(sidebar.getByRole('button', { name: '登录账号' })).toBeVisible();
  await expect(link).toHaveCount(0);
  state.icpFiling = '京ICP备2026000001号-1';
  // 电脑、矮屏幕、手机
  for (const [width, height] of [
    [1280, 800],
    [1280, 560],
    [375, 800],
    [320, 640]
  ]) {
    await page.setViewportSize({ width, height });
    for (const path of ['/', '/images', '/tts']) {
      await page.goto(media + path);
      await expect(link).toHaveText('京ICP备2026000001号-1');
      await expect(link).toHaveAttribute('href', 'https://beian.miit.gov.cn/');
      // 不滚动就看得到，也没有被别的内容盖住
      expect(await page.evaluate(() => scrollY)).toBe(0);
      await link.click({ trial: true });
      expect(await page.evaluate(() => scrollY)).toBe(0);
      const [filing, button, navigation, aside] = await Promise.all(
        [link, sidebar.getByRole('button', { name: '登录账号' }), sidebar.getByRole('navigation'), sidebar].map(box)
      );
      expect(filing.y).toBeGreaterThanOrEqual(button.y + button.height);
      expect(filing.x).toBeGreaterThanOrEqual(aside.x);
      expect(filing.x + filing.width).toBeLessThanOrEqual(aside.x + aside.width);
      const apart = filing.y >= navigation.y + navigation.height || filing.y + filing.height <= navigation.y;
      expect(apart, `${width} 宽时不压着导航`).toBe(true);
    }
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  }
});

test('在配音页去统一登录，回来还是配音页，写了一半的文字还在；刷新以后不会再冒出来', async ({ context, page }) => {
  const { media } = await environment(context, 'round-trip');
  await page.goto(`${media}/tts`);
  await page.getByLabel('朗读文本').fill('写了一半的配音稿');
  await page.getByRole('button', { name: '登录账号', exact: true }).click();
  await page.getByRole('button', { name: '前往统一登录', exact: true }).click();
  await expect(page.getByRole('heading', { name: '已登录', exact: true })).toBeVisible();
  await expect(page).toHaveURL(`${media}/tts`);
  await page.keyboard.press('Escape');
  await expect(page.getByLabel('朗读文本')).toHaveValue('写了一半的配音稿');
  await page.reload();
  await expect(page.getByLabel('朗读文本')).toHaveValue('');
});

test('在首页写了一句去统一登录，回来还是首页，文字还在；退出登录和刷新以后是空的', async ({ context, page }) => {
  const { media } = await environment(context, 'quick-input');
  const quick = page.getByRole('textbox', { name: '描述你想要的图片' });
  await page.goto(`${media}/`);
  await quick.fill('雨后的山谷');
  await page.getByRole('button', { name: '登录账号', exact: true }).click();
  await page.getByRole('button', { name: '前往统一登录', exact: true }).click();
  await expect(page.getByRole('heading', { name: '已登录', exact: true })).toBeVisible();
  await expect(page).toHaveURL(`${media}/`);
  await expect(quick).toHaveValue('雨后的山谷');
  await page.getByRole('button', { name: '退出账号', exact: true }).click();
  await expect(quick).toHaveValue('');
  await page.keyboard.press('Escape');
  await quick.fill('刷新前写的');
  await page.reload();
  await expect(quick).toHaveValue('');
});

test('在旧平台首次启用同步没做完，换平台以后那份草稿可以导出，也可以再接入，内容还在', async ({ context, page }) => {
  const { media, state, workspaceRequests } = await environment(context, 'old-copy');
  const editor = page.locator('[contenteditable="true"]');
  const saved = page.getByText('输入已保存到本机', { exact: true });
  state.migrated = false;
  await page.goto(`${media}/images`);
  await editor.fill('旧平台账号的草稿');
  await expect(saved).toBeVisible();
  await signInWeb(page, media);
  // 启用同步时副本先记到这个账号名下；测试平台没有工作区接口，到这里就停住
  await page.getByRole('button', { name: '启用同步', exact: true }).click();
  await page.getByRole('button', { name: '确认并启用同步', exact: true }).click();
  await expect.poll(() => workspaceRequests.length).toBeGreaterThan(0);

  state.migrated = true;
  const asked: string[] = [];
  let answer = false;
  page.on('dialog', dialog => {
    asked.push(dialog.message());
    return answer ? dialog.accept() : dialog.dismiss();
  });
  await signInWeb(page, media);
  const copy = page.getByRole('article', { name: '旧平台账号的本机副本 1' });
  await expect(copy).toContainText('没有同步过，内容只在这台设备上');
  // 旧副本一登录就列出来，询问要等核对账号；「启用同步」能点了才算核对完
  await expect(page.getByRole('button', { name: '启用同步', exact: true })).toBeEnabled();
  expect(asked).toEqual([expect.stringContaining('没有同步过')]);

  const download = page.waitForEvent('download');
  await copy.getByRole('button', { name: '导出旧副本', exact: true }).click();
  const file = await download;
  expect(file.suggestedFilename()).toMatch(/^aiao-previous-backup-\d{4}-\d{2}-\d{2}\.zip$/);
  expect((await readFile(await file.path())).toString('utf8')).toContain('backup.json');
  await expect(page.getByText('旧副本已打包成 1 个文件。', { exact: false })).toBeVisible();

  answer = true;
  await copy.getByRole('button', { name: '接入旧副本', exact: true }).click();
  await expect(page.getByText('已接入旧副本。它还没有启用同步', { exact: false })).toBeVisible();
  await expect(copy).toHaveCount(0);
  await page.goto(`${media}/images`);
  await expect(editor).toHaveText('旧平台账号的草稿');
  expect(asked).toHaveLength(2);
});

test('平台已登录但没有 Media 管理权限时仍然拒绝后台', async ({ context, page }) => {
  const { media, redirects, completed } = await environment(context, 'member', { admin: false });
  await page.goto(`${media}/admin/`);
  await page.getByRole('button', { name: '前往平台统一登录' }).click();
  await expect.poll(() => completed).toEqual([redirects[1]]);
  await expect(page.getByText('没有此应用权限，请联系平台管理员。')).toBeVisible();
  await expect(verified(page)).toHaveCount(0);
});

test('平台账号没有 Media 使用权限时，用户端说明原因，开通后可以重新验证，也可以退出', async ({ context, page }) => {
  const { media, state, signedOut } = await environment(context, 'refused');
  state.use = false;
  await page.goto(media);
  await page.getByRole('button', { name: '登录账号', exact: true }).click();
  await page.getByRole('button', { name: '前往统一登录', exact: true }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByText('没有此应用权限，请联系平台管理员。')).toBeVisible();

  state.use = true;
  await dialog.getByRole('button', { name: '重新验证会话', exact: true }).click();
  await expect(page.getByRole('heading', { name: '已登录', exact: true })).toBeVisible();

  state.use = false;
  await page.reload();
  await page.getByRole('button', { name: '账号待验证', exact: true }).click();
  await expect(dialog.getByText('没有此应用权限，请联系平台管理员。')).toBeVisible();
  await dialog.getByRole('button', { name: '退出此设备会话', exact: true }).click();
  await expect.poll(() => stored(page)).toEqual([]);
  expect(signedOut).toEqual(['web']);
  await expect(dialog.getByRole('button', { name: '退出此设备会话', exact: true })).toHaveCount(0);
});

test('普通用户登录后能用用户端，同一个浏览器里进后台被拒绝，说明只给员工使用', async ({ context, page }) => {
  const { media, keys, state } = await environment(context, 'customer');
  state.account = customer;
  await signInWeb(page, media);
  await expect(page.getByRole('dialog').getByText(customer.email)).toBeVisible();
  await page.goto(`${media}/admin/`);
  await page.getByRole('button', { name: '前往平台统一登录' }).click();
  await expect(page.getByText(/后台只给.*员工使用/)).toBeVisible();
  await expect(verified(page)).toHaveCount(0);
  // 后台没留下登录，用户端的还在
  await expect.poll(() => stored(page)).toEqual([keys.web]);
});

test('平台收回权限以后刷新后台：退出，回登录页说明原因，不再显示已验证', async ({ context, page }) => {
  const { media, state, signedOut } = await environment(context, 'withdrawn');
  await signInAdmin(page, media);
  state.admin = false;
  await page.reload();
  await expect(page.getByText('没有此应用权限，请联系平台管理员。')).toBeVisible();
  await expect(page.getByRole('button', { name: '前往平台统一登录' })).toBeVisible();
  await expect(verified(page)).toHaveCount(0);
  expect(await stored(page)).toEqual([]);
  expect(signedOut).toEqual(['admin']);
});

test('后台在一个标签页退出再换账号登录，另一个标签页的用户端还是原来的账号', async ({ context, page: web }) => {
  const { media, keys, signedOut, state } = await environment(context, 'admin-leaves');
  await signInWeb(web, media);
  const before = await session(web, keys.web);
  const admin = await context.newPage();
  await signInAdmin(admin, media);
  await admin.getByRole('button', { name: '退出后台会话' }).click();
  await expect(admin.getByRole('button', { name: '前往平台统一登录' })).toBeVisible();
  await expect.poll(() => signedOut).toEqual(['admin']);
  expect(await stored(web)).toEqual([keys.web]);
  await expect(web.getByRole('heading', { name: '已登录', exact: true })).toBeVisible();

  state.account = other;
  await signInAdmin(admin, media);
  await expect(admin.getByText(other.email)).toBeVisible();
  expect(await session(web, keys.web)).toBe(before);
  await web.reload();
  await expect(web.getByRole('button', { name: '我的账号', exact: true })).toBeVisible();
});

test('用户端在一个标签页退出再换账号登录，另一个标签页的后台还是原来的账号', async ({ context, page: web }) => {
  const { media, keys, signedOut, state } = await environment(context, 'web-leaves');
  await signInWeb(web, media);
  const admin = await context.newPage();
  await signInAdmin(admin, media);
  const before = await session(admin, keys.admin);
  await web.getByRole('button', { name: '退出账号', exact: true }).click();
  await expect(web.getByRole('button', { name: '登录账号', exact: true })).toBeVisible();
  await expect.poll(() => signedOut).toEqual(['web']);
  expect(await stored(admin)).toEqual([keys.admin]);
  await expect(verified(admin)).toBeVisible();

  state.account = other;
  await signInWeb(web, media);
  expect(await session(web, keys.web)).toContain(other.email);
  expect(await session(admin, keys.admin)).toBe(before);
  await admin.reload();
  await expect(verified(admin)).toBeVisible();
  await expect(admin.getByText(member.email)).toBeVisible();
});

test('令牌到期后各自续期，不动另一端的登录，也不用再去平台', async ({ context, page: web }) => {
  const { media, keys, renewed, completed } = await environment(context, 'renewal');
  await signInWeb(web, media);
  const admin = await context.newPage();
  await signInAdmin(admin, media);
  const first = await session(web, keys.web);
  await expire(admin, keys.admin);
  await expect(verified(admin)).toBeVisible();
  expect(renewed).toEqual(['admin']);
  expect(await session(web, keys.web)).toBe(first);

  const second = await session(admin, keys.admin);
  await expire(web, keys.web);
  await expect(web.getByRole('button', { name: '我的账号', exact: true })).toBeVisible();
  await expect.poll(() => renewed).toEqual(['admin', 'web']);
  expect(await session(admin, keys.admin)).toBe(second);
  expect(completed).toHaveLength(2);
});

test('断网重新打开预览页：不说已验证，也不显示账号；联网后自己核对', async ({ context, page }) => {
  const { media, network, keys } = await environment(context, 'preview-offline');
  await signInAdmin(page, media);
  await network(false);
  await page.reload();
  await expect(page.getByText('连接不上服务，请检查网络后重试。')).toBeVisible();
  await expect(page.getByRole('button', { name: '重试' })).toBeVisible();
  await expect(verified(page)).toHaveCount(0);
  await expect(page.getByText(member.email)).toHaveCount(0);
  expect(await stored(page)).toEqual([keys.admin]);
  await network(true);
  await expect(verified(page)).toBeVisible();
});

test('开放后台以后断网打开，和独立部署一样：首页去概览，运营页说明要联网，恢复后自己打开', async ({
  context,
  page
}) => {
  const { media, network, completed } = await environment(context, 'business-offline', { business: true });
  const users = page.getByRole('heading', { name: '用户与积分', exact: true }).first();
  await page.goto(`${media}/admin/users`);
  await page.getByRole('button', { name: '前往平台统一登录' }).click();
  await expect(users).toBeVisible();
  await network(false);
  await page.goto(`${media}/admin/`);
  await expect(page).toHaveURL(`${media}/admin/dashboard`);
  await page.goto(`${media}/admin/users`);
  await expect(page.getByRole('heading', { name: '「用户与积分」要联网才能打开' })).toBeVisible();
  await expect(page.getByText('连接不上服务，请检查网络后重试。')).toBeVisible();
  await network(true);
  await expect(users).toBeVisible();
  expect(completed).toHaveLength(1);
});

test('后台配置未知认证模式时不会显示旧的密码和安装入口', async ({ context, page }) => {
  const { media } = await environment(context, 'invalid');
  await context.route(`${media}/api/installation`, route =>
    route.fulfill({
      json: { initialized: true, managed: true, bootstrapRequired: false, auth: { mode: 'unknown' } }
    })
  );
  await page.goto(`${media}/admin/`);
  await expect(page.getByText('不支持的账号模式。')).toBeVisible();
  await expect(page.locator('input[type=password]')).toHaveCount(0);
  await expect(page.getByRole('button', { name: '登录后台' })).toHaveCount(0);
});
