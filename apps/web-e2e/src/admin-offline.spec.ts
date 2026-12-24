import { test as base, expect, type APIRequestContext, type BrowserContext, type Page } from '@playwright/test';

/**
 * 管理端断网能打开（MEDIA-US-209 AC17），用正式构建的用户端和管理端。站点和几个版本见 scripts/admin-offline-server.mjs；
 * 离线打开工作台里的内容要真的数据库和命令服务，在 workbench-user.spec.mts。
 */
const test = base.extend({
  // 离线脚本和它取回来的文件都不能被部署的内容安全策略拦下
  context: async ({ context }, use) => {
    const violations: string[] = [];
    await context.exposeBinding('__violation', (_source, text: string) => violations.push(text));
    await context.addInitScript(() => {
      document.addEventListener('securitypolicyviolation', event => {
        const report = Reflect.get(window, '__violation') as (text: string) => void;
        report(`${event.effectiveDirective} ${event.blockedURI} @ ${location.pathname}`);
      });
    });
    await use(context);
    expect(violations).toEqual([]);
  }
});
const adminWorker = '/admin/ /admin/offline-worker.js';
const userWorker = '/ /offline-worker.js';
const adminCache = 'aiao-media-admin-shell-v1-';
const userCache = 'aiao-media-shell-v1-';

const publish = async (request: APIRequestContext, release: 'a' | 'b' | 'old' | 'notice'): Promise<void> => {
  expect((await request.post(`/api/__release/${release}`)).status()).toBe(204);
};
/** 服务器上现在这一版的离线清单。 */
async function manifest(request: APIRequestContext, script: string): Promise<{ version: string; paths: string[] }> {
  const source = await (await request.get(script)).text();
  const { version, assets } = JSON.parse(/^const MANIFEST = (.+);\n/.exec(source)![1]) as {
    version: string;
    assets: { path: string }[];
  };
  return { version, paths: assets.map(asset => asset.path) };
}
/** 页面属于哪一版。 */
const releaseOf = (page: Page): Promise<string | null> =>
  page.evaluate(() => document.querySelector('meta[name="release"]')?.getAttribute('content') ?? null);
/** 应答这个页面的 Service Worker。 */
const controller = (page: Page): Promise<string | null> =>
  page.evaluate(() => {
    const script = navigator.serviceWorker.controller?.scriptURL;
    return script ? new URL(script).pathname : null;
  });
/** 页面被自己那个 Service Worker 接管，也就是装好、启用了。 */
const ready = (page: Page, script: string): Promise<void> =>
  expect.poll(() => controller(page), { timeout: 30_000 }).toBe(script);
/** 这个浏览器里登记的 Service Worker：范围和脚本。 */
const workers = (page: Page): Promise<string[]> =>
  page.evaluate(async () =>
    (await navigator.serviceWorker.getRegistrations())
      .map(
        item =>
          `${new URL(item.scope).pathname} ${new URL((item.active ?? item.waiting ?? item.installing)!.scriptURL).pathname}`
      )
      .sort()
  );
/** 每份缓存里的地址。 */
const stored = (page: Page): Promise<Record<string, string[]>> =>
  page.evaluate(async () => {
    const found: Record<string, string[]> = {};
    for (const name of await caches.keys())
      found[name] = (await (await caches.open(name)).keys()).map(request => new URL(request.url).pathname);
    return found;
  });
/** 页面用过的管理端文件。 */
const loaded = (page: Page): Promise<string[]> =>
  page.evaluate(() =>
    performance
      .getEntriesByType('resource')
      .map(entry => new URL(entry.name).pathname)
      .filter(path => /^\/admin\/.+-[\w-]{8}\.\w+$/.test(path))
  );
const composer = (page: Page) => page.getByRole('textbox', { name: '创意描述' });
const heading = (page: Page, name: string) => page.getByRole('heading', { name, exact: true }).first();

async function openUserApp(context: BrowserContext): Promise<Page> {
  const page = await context.newPage();
  await page.goto('/images');
  await expect(composer(page)).toBeVisible();
  await ready(page, '/offline-worker.js');
  return page;
}
async function openAdmin(context: BrowserContext): Promise<Page> {
  const page = await context.newPage();
  await page.goto('/admin/login');
  await expect(page.getByRole('button', { name: '登录后台' })).toBeVisible();
  await ready(page, '/admin/offline-worker.js');
  return page;
}
async function signIn(page: Page): Promise<void> {
  await page.getByLabel('邮箱', { exact: true }).fill('admin@example.test');
  await page.getByLabel('密码', { exact: true }).fill('stub-password');
  await page.getByRole('button', { name: '登录后台' }).click();
  await expect(page).not.toHaveURL(/\/login/);
}
/** 清掉浏览器自己的缓存。带哈希的文件长期缓存在里面，不清就分不出是不是离线脚本给的。 */
async function dropBrowserCache(page: Page): Promise<void> {
  const session = await page.context().newCDPSession(page);
  await session.send('Network.clearBrowserCache');
  await session.detach();
}
/** 断网、没有一个页面开着，重新打开。 */
async function coldStart(context: BrowserContext, path: string): Promise<Page> {
  await dropBrowserCache(context.pages()[0]);
  for (const page of context.pages()) await page.close();
  await context.setOffline(true);
  const page = await context.newPage();
  await page.goto(path);
  return page;
}
const disconnected = /ERR_INTERNET_DISCONNECTED/;

test.beforeEach(({ request }) => publish(request, 'a'));

test('209 AC17：两端各联网打开过一次，断网都能冷启动；两个离线脚本各管各的地址和缓存', async ({ context }) => {
  await openUserApp(context);
  const admin = await openAdmin(context);
  expect(await workers(admin)).toEqual([userWorker, adminWorker].sort());
  const caches = await stored(admin);
  const names = Object.keys(caches).sort();
  expect(names).toEqual([expect.stringContaining(adminCache), expect.stringContaining(userCache)]);
  expect(caches[names[0]].filter(path => !path.startsWith('/admin/'))).toEqual([]);
  expect(caches[names[1]].filter(path => path.startsWith('/admin'))).toEqual([]);

  const cold = await coldStart(context, '/admin/');
  await expect(cold.getByText('联网后才能登录')).toBeVisible();
  await expect(cold.getByRole('button', { name: '重新检查' })).toBeVisible();
  expect(await controller(cold)).toBe('/admin/offline-worker.js');
  const user = await context.newPage();
  await user.goto('/images');
  await expect(composer(user)).toBeVisible();
  expect(await controller(user)).toBe('/offline-worker.js');
});

test('209 AC17：只打开过其中一端时，断网只有那一端能打开', async ({ browser }) => {
  const onlyAdmin = await browser.newContext();
  await openAdmin(onlyAdmin);
  await expect((await coldStart(onlyAdmin, '/admin/login')).getByText('联网后才能登录')).toBeVisible();
  await expect((await onlyAdmin.newPage()).goto('/images')).rejects.toThrow(disconnected);
  await onlyAdmin.close();

  const onlyUser = await browser.newContext();
  await openUserApp(onlyUser);
  await expect(composer(await coldStart(onlyUser, '/images'))).toBeVisible();
  await expect((await onlyUser.newPage()).goto('/admin/')).rejects.toThrow(disconnected);
  await onlyUser.close();
});

test('209 AC17：管理端的脚本不能把范围放大到站点根', async ({ context, request }) => {
  const page = await openAdmin(context);
  const refused = await page.evaluate(() =>
    navigator.serviceWorker.register('/admin/offline-worker.js', { scope: '/' }).then(
      () => 'registered',
      (error: Error) => error.name
    )
  );
  expect(refused).toBe('SecurityError');
  expect((await request.get('/admin/offline-worker.js')).headers()['service-worker-allowed']).toBeUndefined();
  expect(await workers(page)).toEqual([adminWorker]);
});

test('209 AC17：登录过的断网直接进后台；运营页说明要联网、给重试，恢复后自己打开；本机不存账号数据', async ({
  context
}) => {
  const page = await openAdmin(context);
  await signIn(page);
  await page.goto('/admin/users');
  await expect(heading(page, '用户与积分')).toBeVisible();

  const cold = await coldStart(context, '/admin/');
  await expect(cold).toHaveURL(/\/admin\/dashboard$/);
  await cold.goto('/admin/users');
  await expect(cold.getByRole('heading', { name: '「用户与积分」要联网才能打开' })).toBeVisible();
  await cold.getByRole('button', { name: '重试' }).click();
  await expect(cold.getByText('连接不上服务，请检查网络后重试。')).toBeVisible();
  await context.setOffline(false);
  await expect(heading(cold, '用户与积分')).toBeVisible();
  const paths = Object.values(await stored(cold)).flat();
  expect(paths.filter(path => !/^\/admin\/($|offline-release$|(media\/)?[^/]+-[\w-]{8}\.\w+$)/.test(path))).toEqual([]);

  // 页面开着时断网：已经打开的内容留着，刷新说明连不上
  await context.setOffline(true);
  await cold.getByRole('button', { name: '刷新' }).click();
  await expect(cold.getByText('连接不上服务，请检查网络后重试。')).toBeVisible();
  await expect(cold.getByRole('button', { name: '重试' })).toBeVisible();
  await context.setOffline(false);
});

test('209 AC17：退出登录以后断网只能看到登录页', async ({ context }) => {
  const page = await openAdmin(context);
  await signIn(page);
  await page.goto('/admin/users');
  await page.getByRole('complementary', { name: '主导航' }).getByText('admin@example.test').first().click();
  await page.getByRole('button', { name: '退出账号' }).click();
  await expect(page).toHaveURL(/\/admin\/login/);
  const cold = await coldStart(context, '/admin/users');
  await expect(cold).toHaveURL(/\/admin\/login\?redirect=/);
  await expect(cold.getByText('联网后才能登录')).toBeVisible();
});

test('209 AC17：换版时旧页面整个是旧版、新页面整个是新版；管理端开着不耽误用户端换版', async ({ context, request }) => {
  const user = await openUserApp(context);
  const old = await openAdmin(context);
  await signIn(old);
  await old.goto('/admin/users');
  await expect(heading(old, '用户与积分')).toBeVisible();
  const before = await manifest(request, '/admin/offline-worker.js');
  const userBefore = Object.keys(await stored(old)).find(name => name.startsWith(userCache));

  await publish(request, 'b');
  const after = await manifest(request, '/admin/offline-worker.js');
  const userAfter = await manifest(request, '/offline-worker.js');
  expect(before.paths.filter(path => path !== '/admin/' && after.paths.includes(path))).toEqual([]);
  await old.evaluate(async () => {
    const registrations = await navigator.serviceWorker.getRegistrations();
    await Promise.all(registrations.map(item => item.update()));
  });
  const waiting = () =>
    old.evaluate(async () => (await navigator.serviceWorker.getRegistration('/admin/'))?.waiting?.state ?? null);
  await expect.poll(waiting, { timeout: 30_000 }).toBe('installed');

  // 旧页面还没用到的脚本，服务器上已经没有了，只能从本机拿
  await dropBrowserCache(old);
  const used = await loaded(old);
  const later = before.paths.filter(path => /\/chunk-[^/]+\.js$/.test(path) && !used.includes(path));
  expect(later.length).toBeGreaterThan(5);
  expect((await request.get(later[0])).status()).toBe(404);
  const answers = await old.evaluate(paths => Promise.all(paths.map(async path => (await fetch(path)).status)), later);
  expect(answers).toEqual(later.map(() => 200));
  await old.getByRole('link', { name: '任务与用量' }).click();
  await expect(heading(old, '任务与用量')).toBeVisible();
  const next = await context.newPage();
  await next.goto('/admin/users');
  await expect(heading(next, '用户与积分')).toBeVisible();
  const whole = async (page: Page, release: string, paths: string[]) => {
    expect(await releaseOf(page)).toBe(release);
    const files = await loaded(page);
    expect(files.length).toBeGreaterThan(5);
    expect(files.filter(path => !paths.includes(path))).toEqual([]);
  };
  await whole(old, 'a', before.paths);
  await whole(next, 'b', after.paths);

  // 用户端的页面都关掉以后就换成新版，不等管理端
  await user.close();
  await expect
    .poll(async () => Object.keys(await stored(old)).filter(name => name.startsWith(userCache)), { timeout: 30_000 })
    .toEqual([`${userCache}${userAfter.version}`]);
  expect(userBefore).not.toBe(`${userCache}${userAfter.version}`);
  expect(await waiting()).toBe('installed');

  // 旧页面还开着时断网，新开的仍整个是新版
  await dropBrowserCache(next);
  await context.setOffline(true);
  await next.goto('/admin/users');
  await expect(next.getByRole('heading', { name: '「用户与积分」要联网才能打开' })).toBeVisible();
  await whole(next, 'b', after.paths);

  const cold = await coldStart(context, '/admin/users');
  await expect(cold.getByRole('heading', { name: '「用户与积分」要联网才能打开' })).toBeVisible();
  await whole(cold, 'b', after.paths);
  await expect
    .poll(async () => Object.keys(await stored(cold)).filter(name => name.startsWith(adminCache)))
    .toEqual([`${adminCache}${after.version}`]);
  await expect(composer(await coldStart(context, '/images'))).toBeVisible();
});

test('209 AC17：退回上一版，断网打开的是退回去的那一版', async ({ context, request }) => {
  await publish(request, 'b');
  const page = await openAdmin(context);
  expect(await releaseOf(page)).toBe('b');
  await publish(request, 'a');
  const { version } = await manifest(request, '/admin/offline-worker.js');
  await page.goto('/admin/login');
  expect(await releaseOf(page)).toBe('a');
  await expect
    .poll(async () => Object.keys(await stored(page)).includes(`${adminCache}${version}`), { timeout: 30_000 })
    .toBe(true);
  await expect
    .poll(() => page.evaluate(async () => (await navigator.serviceWorker.getRegistration('/admin/'))?.installing))
    .toBeNull();
  const cold = await coldStart(context, '/admin/login');
  await expect(cold.getByText('联网后才能登录')).toBeVisible();
  expect(await releaseOf(cold)).toBe('a');
});

for (const [release, name, content] of [
  ['old', '退回没有离线功能的版本', '登录后台'],
  ['notice', '管理端换成说明页', '这里暂时没有管理端']
] as const)
  test(`209 AC17：${name}：联网打开一次就换过来并注销，之后断网不再出旧管理端，用户端不受影响`, async ({
    context,
    request
  }) => {
    const user = await openUserApp(context);
    await openAdmin(context);
    await publish(request, release);
    const page = await context.newPage();
    await page.goto('/admin/login');
    await expect(page.getByText(content).first()).toBeVisible();
    await expect.poll(() => workers(user), { timeout: 30_000 }).toEqual([userWorker]);
    expect(Object.keys(await stored(user)).filter(key => key.startsWith(adminCache))).toEqual([]);

    await expect(composer(await coldStart(context, '/images'))).toBeVisible();
    await expect((await context.newPage()).goto('/admin/')).rejects.toThrow(disconnected);

    // 以后再装回来，打开一次又能离线用
    await context.setOffline(false);
    await publish(request, 'a');
    await openAdmin(context);
    await expect((await coldStart(context, '/admin/')).getByText('联网后才能登录')).toBeVisible();
  });
