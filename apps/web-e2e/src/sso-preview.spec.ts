import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { extname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../../tmp/media-self-sso-hosted/web/', import.meta.url));
const appId = 'aiao-media';
const member = {
  id: '00000000-0000-4000-8000-000000000001',
  email: 'fixture@example.test',
  aud: 'authenticated',
  email_confirmed_at: '2026-12-01T00:00:00Z'
};
type Surface = 'web' | 'admin';
const payload = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
/** 平台给两端各发一个会话，令牌里写着是哪一端的。 */
function tokens(surface: Surface) {
  const exp = Math.floor(Date.now() / 1000) + 3600;
  const claims = payload({ sub: member.id, exp, session_id: surface });
  return {
    access_token: `${payload({ alg: 'HS256', typ: 'JWT' })}.${claims}.Zml4dHVyZQ`,
    refresh_token: `fixture-${surface}-refresh-token`
  };
}
const surfaceOf = (authorization: string) =>
  (JSON.parse(Buffer.from(authorization.split('.')[1], 'base64url').toString()) as { session_id: Surface }).session_id;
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
  const code = 'sso.' + 'a'.repeat(43);
  const redirects = ['/auth/callback', '/admin/auth/callback'].map(path => media + path);
  const start = new Map<string, string>();
  const completed: string[] = [];
  /** 向账号服务注销过的是哪一端的会话。 */
  const signedOut: Surface[] = [];
  const state = { admin, online: true };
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
            url: identity,
            anonKey: 'sb_publishable_fixture',
            redirectUris: redirects
          }
        }
      });
    if (path.startsWith('/api/')) return route.fulfill({ status: 404, json: {} });
    const entry =
      path === '/' || path === '/auth/callback' ? 'index.html'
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
    return route.fulfill({ status: 303, headers: { location: `${redirect}?${new URLSearchParams({ code, state })}` } });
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
    return route.fulfill({ headers: cors, json: tokens(body.redirect_uri === redirects[0] ? 'web' : 'admin') });
  });
  await context.route(`${identity}/**`, route => {
    if (!state.online) return route.abort('internetdisconnected');
    const request = route.request();
    if (request.method() === 'OPTIONS') return route.fulfill({ status: 204, headers: cors });
    const path = new URL(request.url()).pathname;
    if (path === '/auth/v1/user') return route.fulfill({ headers: cors, json: member });
    if (path === '/auth/v1/oauth/token') {
      const surface = new URLSearchParams(request.postData() ?? '').get('refresh_token')?.split('-')[1] as Surface;
      return route.fulfill({
        headers: cors,
        json: { ...tokens(surface), token_type: 'bearer', expires_in: 3600, user: member }
      });
    }
    if (path === '/auth/v1/logout') {
      signedOut.push(surfaceOf(request.headers()['authorization']));
      return route.fulfill({ status: 204, headers: cors });
    }
    if (path === '/rest/v1/rpc/platform_get_tenant_context')
      return route.fulfill({ headers: cors, json: { tenant_id: '00000000-0000-4000-8000-000000000011' } });
    if (path === '/rest/v1/rpc/platform_has_shared_app_permission') {
      const body = request.postDataJSON() as { permission: string };
      return route.fulfill({ headers: cors, json: !body.permission.endsWith(':admin') || state.admin });
    }
    if (path === '/rest/v1/rpc/media_console_account') return route.fulfill({ headers: cors, json: adminAccount });
    if (path === '/rest/v1/rpc/media_console_users') return route.fulfill({ headers: cors, json: usersPage });
    return route.fulfill({ headers: cors, json: [] });
  });
  return {
    media,
    redirects,
    completed,
    signedOut,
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
      .filter(key => key.startsWith('aiao.auth.'))
      .sort()
  );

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

test('平台已登录但没有 Media 管理权限时仍然拒绝后台', async ({ context, page }) => {
  const { media, redirects, completed } = await environment(context, 'member', { admin: false });
  await page.goto(`${media}/admin/`);
  await page.getByRole('button', { name: '前往平台统一登录' }).click();
  await expect.poll(() => completed).toEqual([redirects[1]]);
  await expect(page.getByText('没有此应用权限，请联系平台管理员。')).toBeVisible();
  await expect(verified(page)).toHaveCount(0);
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

test('后台在一个标签页退出，用户端在另一个标签页还登录着', async ({ context, page: web }) => {
  const { media, keys, signedOut, completed } = await environment(context, 'admin-leaves');
  await signInWeb(web, media);
  const admin = await context.newPage();
  await signInAdmin(admin, media);
  await admin.getByRole('button', { name: '退出后台会话' }).click();
  await expect(admin.getByRole('button', { name: '前往平台统一登录' })).toBeVisible();
  await expect.poll(() => signedOut).toEqual(['admin']);
  expect(await stored(web)).toEqual([keys.web]);
  await expect(web.getByRole('heading', { name: '已登录', exact: true })).toBeVisible();
  await web.reload();
  await expect(web.getByRole('button', { name: '我的账号', exact: true })).toBeVisible();
  expect(completed).toHaveLength(2);
});

test('用户端在一个标签页退出，后台在另一个标签页还登录着', async ({ context, page: web }) => {
  const { media, keys, signedOut, completed } = await environment(context, 'web-leaves');
  await signInWeb(web, media);
  const admin = await context.newPage();
  await signInAdmin(admin, media);
  await web.getByRole('button', { name: '退出账号', exact: true }).click();
  await expect(web.getByRole('button', { name: '登录账号', exact: true })).toBeVisible();
  await expect.poll(() => signedOut).toEqual(['web']);
  expect(await stored(admin)).toEqual([keys.admin]);
  await expect(verified(admin)).toBeVisible();
  await admin.reload();
  await expect(verified(admin)).toBeVisible();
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
