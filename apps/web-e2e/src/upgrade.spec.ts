import { expect, test, type Page } from '@playwright/test';
import { readFile, stat } from 'node:fs/promises';
import { extname, relative, resolve } from 'node:path';
import {
  backupText,
  downloadBackup,
  endpoint,
  importBackup,
  pngFixture,
  profile,
  prompt,
  provider
} from './local-first.helpers';
import { setupPlatform, taskFixture } from './platform-fixture';
import {
  catalogBody,
  fixtureTemplates,
  routeTemplates,
  templateCatalogStorageKey
} from './template-catalog.fixture.mts';

/**
 * 旧构建的 `dist/browser` 目录。两条用例要的旧版本不同，用 `-g` 只跑对应的那一条：
 * `0.0.26` 是换集合之前的版本，`a20ae7f` 是最后一个把模板打包在产物里的版本。
 */
const baseline = resolve(
  process.env['AIAO_MEDIA_BASELINE'] ?? new URL('../../web/tmp/migration-baseline/', import.meta.url).pathname
);

test('0.0.26 旧构建写入的工作区、原图与备份可由迁入后的工作区版本继续使用', async ({ page }) => {
  await stat(resolve(baseline, 'index.html')).catch(() => {
    throw new Error('Set AIAO_MEDIA_BASELINE to the previous 0.0.26 browser build before running upgrade-e2e.');
  });
  const png = await pngFixture();
  const origin = 'http://127.0.0.1:4398/**';
  const serveBaseline: Parameters<typeof page.route>[1] = async route => {
    const pathname = decodeURIComponent(new URL(route.request().url()).pathname);
    const file = resolve(baseline, `.${extname(pathname) ? pathname : '/index.html'}`);
    if (relative(baseline, file).startsWith('..')) throw new Error('Invalid fixture path.');
    await route.fulfill({ path: file });
  };
  await page.route(origin, serveBaseline);
  await page.route(endpoint, route =>
    route.fulfill({
      json: { data: [{ b64_json: png.toString('base64') }] }
    })
  );
  await provider(page);
  await prompt(page, '迁移前保存的蓝色森林');
  await page.getByRole('button', { name: '✧ 生成图片' }).click();
  await expect(page.getByText('已保存到本机', { exact: true })).toBeVisible();
  const previousProfile = await profile(page);
  const backup = await downloadBackup(page);

  await page.unroute(origin);
  await page.reload();
  await verifyLegacySettings(page);
  expect(await profile(page)).toBe(previousProfile);
  await page.goto('/images');
  await expect(page.locator('[contenteditable="true"]')).toContainText('迁移前保存的蓝色森林');
  await page.goto('/library');
  await expect(page.getByAltText('本机生成作品')).toHaveCount(1);
  const download = page.waitForEvent('download');
  await page.getByRole('link', { name: '下载图片' }).click();
  expect(await readFile((await (await download).path()) as string)).toEqual(png);

  await page.goto('/images');
  await prompt(page, '新版集合迁移后保存的草稿');
  await page.route(origin, serveBaseline);
  await page.reload();
  await expect(
    page.getByText('无法打开本机数据。请使用支持持久存储的现代浏览器，允许站点存储后刷新；原数据未清除。', {
      exact: true
    })
  ).toBeVisible();
  expect(await profile(page)).toBe(previousProfile);
  await page.unroute(origin, serveBaseline);
  await page.reload();
  await expect(page.locator('[contenteditable=true]')).toContainText('新版集合迁移后保存的草稿');
  await page.goto('/library');
  await expect(page.getByAltText('本机生成作品')).toHaveCount(1);
  await page.goto('/providers');
  const restored = page.waitForEvent('load');
  await importBackup(page, backup);
  await restored;
  await verifyLegacySettings(page);
  expect(await profile(page)).not.toBe(previousProfile);
  await page.goto('/library');
  await expect(page.getByAltText('本机生成作品')).toHaveCount(1);
});

test('309 AC22：a20ae7f 旧构建里用打包的 coffee 建的草稿和图片，换成新构建后照常打开和生成，本机存储只多出目录这一项', async ({
  page,
  context
}) => {
  await stat(resolve(baseline, 'index.html')).catch(() => {
    throw new Error('先把提交 a20ae7f 的用户端构建出来，用 AIAO_MEDIA_BASELINE 指向它的 dist/browser。');
  });
  const png = await pngFixture();
  const prompts: string[] = [];
  await setupPlatform(context);
  await taskFixture(page, request => {
    prompts.push((request.postDataJSON() as { prompt: string }).prompt);
    return { json: { data: [{ b64_json: png.toString('base64') }] } };
  });
  // 新构建读到的目录里没有 coffee；旧构建不会来读
  await routeTemplates(page, route => route.fulfill({ json: catalogBody(fixtureTemplates.slice(1)) }));
  const origin = 'http://127.0.0.1:4398/**';
  await page.route(origin, async route => {
    const pathname = decodeURIComponent(new URL(route.request().url()).pathname);
    if (pathname.startsWith('/api/')) return route.fallback();
    await route.fulfill({ path: resolve(baseline, `.${extname(pathname) ? pathname : '/index.html'}`) });
  });
  const product = page.getByRole('textbox', { name: '模板参数：产品' });
  const generate = page.getByRole('button', { name: '✧ 生成图片', exact: true });
  const card = page.getByRole('button', { name: '查看把一杯咖啡，拍成一张好海报', exact: true });
  /** 本机存储里的全部名字，加上 localStorage 的内容。SQLite 的库都存在同一个 IndexedDB 里，库名要到它里面去看。 */
  const storage = () =>
    page.evaluate(async () => {
      const settle = <T>(request: IDBRequest<T>) =>
        new Promise<T>((done, fail) => {
          request.onsuccess = () => done(request.result);
          request.onerror = () => fail(request.error);
        });
      const databases: string[] = [];
      for (const { name, version } of await indexedDB.databases()) {
        databases.push(`${name} v${version}`);
        const opened = await settle(indexedDB.open(name!));
        const files = await settle(opened.transaction('metadata').objectStore('metadata').getAllKeys());
        databases.push(...files.map(file => `${name} ${String(file)}`));
        opened.close();
      }
      const files: string[] = [];
      const walk = async (directory: FileSystemDirectoryHandle, path: string): Promise<void> => {
        for await (const [name, entry] of directory.entries()) {
          files.push(`${path}${name}`);
          if (entry.kind === 'directory') await walk(entry as FileSystemDirectoryHandle, `${path}${name}/`);
        }
      };
      await walk(await navigator.storage.getDirectory(), '');
      return {
        databases: databases.sort(),
        files: files.sort(),
        settings: Object.fromEntries(Object.entries(localStorage))
      };
    });

  await page.goto('/');
  await card.click();
  await page.getByRole('button', { name: '用这个灵感创作', exact: true }).click();
  await product.fill('桂花拿铁');
  await generate.click();
  await expect(page.getByText('已保存到本机', { exact: true })).toBeVisible();
  await product.fill('挂耳咖啡');
  await expect(page.locator('.draft-status')).toHaveText('输入已保存到本机');
  const before = await storage();
  expect(before.databases.length).toBeGreaterThan(1);
  expect(before.files.length).toBeGreaterThan(1);
  expect(before.settings).not.toHaveProperty(templateCatalogStorageKey);

  await page.unroute(origin);
  await page.reload();
  await expect(product).toHaveValue('挂耳咖啡');
  await expect.poll(async () => (await storage()).settings).toHaveProperty(templateCatalogStorageKey);
  const after = await storage();
  expect({ ...after, settings: { ...after.settings, [templateCatalogStorageKey]: undefined } }).toEqual({
    ...before,
    settings: { ...before.settings, [templateCatalogStorageKey]: undefined }
  });
  await generate.click();
  await expect.poll(() => prompts.length).toBe(2);
  expect(prompts[0]).toContain('主体是桂花拿铁，');
  expect(prompts[1]).toContain('主体是挂耳咖啡，');
  await page.goto('/library');
  await expect(page.getByAltText('本机生成作品')).toHaveCount(2);
  // 又生成了一张，只会多出它自己的文件
  const grown = await storage();
  expect(grown.databases).toEqual(before.databases);
  expect(grown.files).toEqual(expect.arrayContaining(before.files));
  await page.goto('/');
  await expect(page.locator('.feed-card')).toHaveCount(fixtureTemplates.length - 1);
  await expect(card).toHaveCount(0);
});

async function verifyLegacySettings(page: Page) {
  await page.goto('/providers');
  await expect(page.getByRole('heading', { name: '平台生图与积分', exact: true })).toBeVisible();
  await expect(page.locator('#provider-key, #provider-base')).toHaveCount(0);
  const backup = JSON.parse(backupText(await downloadBackup(page)));
  expect(backup.providers).toEqual([
    expect.objectContaining({ name: '本机供应商', model: 'test-image', rememberKey: false })
  ]);
}
