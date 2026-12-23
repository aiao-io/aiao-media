import { expect, test, type BrowserContext } from '@playwright/test';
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
const payload = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
const types = new Map([
  ['.html', 'text/html'],
  ['.js', 'text/javascript'],
  ['.css', 'text/css'],
  ['.json', 'application/json'],
  ['.wasm', 'application/wasm']
]);

async function environment(context: BrowserContext, name: string, admin = true) {
  const media = `https://media.${name}.example.test`;
  const login = `https://login.${name}.example.test`;
  const api = `https://api.${name}.example.test`;
  const identity = `https://identity.${name}.example.test`;
  const code = 'sso.' + 'a'.repeat(43);
  const exp = Math.floor(Date.now() / 1000) + 3600;
  const accessToken = `${payload({ alg: 'HS256', typ: 'JWT' })}.${payload({ sub: member.id, exp })}.Zml4dHVyZQ`;
  const redirects = ['/auth/callback', '/admin/auth/callback'].map(path => media + path);
  const start = new Map<string, string>();
  const completed: string[] = [];
  const cors = {
    'access-control-allow-origin': media,
    'access-control-allow-headers': '*',
    'access-control-allow-methods': 'GET,POST,OPTIONS'
  };
  await context.route(`${media}/**`, async route => {
    const path = new URL(route.request().url()).pathname;
    if (path === '/api/installation')
      return route.fulfill({
        json: {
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
      : path === '/admin/' || path === '/admin/auth/callback' || path === '/admin/preview' ? 'admin/index.html'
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
    return route.fulfill({
      headers: cors,
      json: { access_token: accessToken, refresh_token: 'fixture-refresh-token' }
    });
  });
  await context.route(`${identity}/**`, route => {
    const request = route.request();
    if (request.method() === 'OPTIONS') return route.fulfill({ status: 204, headers: cors });
    const path = new URL(request.url()).pathname;
    if (path === '/auth/v1/user') return route.fulfill({ headers: cors, json: member });
    if (path === '/rest/v1/rpc/platform_get_tenant_context')
      return route.fulfill({ headers: cors, json: { tenant_id: '00000000-0000-4000-8000-000000000011' } });
    if (path === '/rest/v1/rpc/platform_has_shared_app_permission') {
      const body = request.postDataJSON() as { permission: string };
      return route.fulfill({ headers: cors, json: !body.permission.endsWith(':admin') || admin });
    }
    return route.fulfill({ headers: cors, json: [] });
  });
  return { media, redirects, completed };
}

for (const name of ['alpha', 'beta']) {
  test(`同一预发包使用 ${name} 的运行配置完成 Web 和 Admin 回调`, async ({ context, page }) => {
    const { media, redirects, completed } = await environment(context, name);
    await page.goto(media);
    await page.getByRole('button', { name: '登录账号', exact: true }).click();
    await expect(page.locator('input[type=password]')).toHaveCount(0);
    await page.getByRole('button', { name: '前往统一登录', exact: true }).click();
    await expect(page.getByRole('heading', { name: '已登录', exact: true })).toBeVisible();
    await expect(page).toHaveURL(`${media}/`);
    await page.goto(`${media}/admin/`);
    await expect(page.locator('input[type=password]')).toHaveCount(0);
    await page.getByRole('button', { name: '前往平台统一登录' }).click();
    await expect.poll(() => completed).toEqual(redirects);
    await expect(page.getByRole('heading', { name: '平台管理员身份已验证' })).toBeVisible();
    await expect(page).toHaveURL(`${media}/admin/preview`);
    expect(await page.evaluate(() => localStorage.getItem('aiao-media-admin-session-v1'))).toBeNull();
  });
}

test('平台已登录但没有 Media 管理权限时仍然拒绝后台', async ({ context, page }) => {
  const { media, redirects, completed } = await environment(context, 'member', false);
  await page.goto(`${media}/admin/`);
  await page.getByRole('button', { name: '前往平台统一登录' }).click();
  await expect.poll(() => completed).toEqual([redirects[1]]);
  await expect(page.getByText('没有此应用权限，请联系平台管理员。')).toBeVisible();
  await expect(page.getByRole('heading', { name: '平台管理员身份已验证' })).toHaveCount(0);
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
