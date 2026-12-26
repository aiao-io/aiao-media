import { expect, test, type Page } from '@playwright/test';
import { strToU8, zipSync } from 'fflate';
import { createHash } from 'node:crypto';
import sharp from 'sharp';
import { backupText, downloadBackup, importBackup } from './local-first.helpers';

const id = (n: number) => `00000000-0000-4000-8000-${n.toString().padStart(12, '0')}`;
const colors = ['#7a4f35', '#35607a', '#4c7a35', '#6b357a', '#7a6a35'];

/** 一份有 5 张图片的备份，图片里没有白色，方便从画面里认出白色字幕。 */
async function library() {
  const files: Record<string, Uint8Array> = {};
  const images = [];
  for (const [n, color] of colors.entries()) {
    const jobId = id(n + 1);
    const bytes = await sharp({ create: { width: 900, height: 600, channels: 3, background: color } })
      .composite([
        { input: Buffer.from('<svg width="900" height="600"><circle cx="450" cy="300" r="180" fill="#c9a227"/></svg>') }
      ])
      .png()
      .toBuffer();
    files[`images/${jobId}.png`] = bytes;
    images.push({
      job: {
        id: jobId,
        request: {
          kind: 'image',
          operation: 'text-to-image',
          providerRevision: 1,
          providerInstanceId: id(90),
          modelId: 'fixture',
          prompt: `素材 ${n + 1}`
        },
        status: 'completed',
        createdAt: `2026-12-24T00:00:0${n}.000Z`,
        updatedAt: `2026-12-24T00:00:0${n}.000Z`,
        delivery: { status: 'available', expiresAt: null, acknowledgedAt: null },
        failure: null
      },
      path: `images/${jobId}.png`,
      sha256: createHash('sha256').update(bytes).digest('hex')
    });
  }
  const manifest = {
    format: 'aiao-local-backup',
    version: 2,
    createdAt: '2026-12-24T00:00:00.000Z',
    providers: [],
    defaultId: '',
    draft: null,
    tasks: [],
    images
  };
  return Buffer.from(zipSync({ ...files, 'backup.json': strToU8(JSON.stringify(manifest)) }));
}

const digests = (backup: Buffer): string[] =>
  JSON.parse(backupText(backup))
    .images.map((image: { sha256: string }) => image.sha256)
    .sort();

/** 画面里白色字幕占的范围，按画布宽高的比例。没有字幕时为空。 */
async function subtitle(page: Page) {
  return page.locator('app-film-preview canvas').evaluate((canvas: HTMLCanvasElement) => {
    const { data, width, height } = canvas.getContext('2d')!.getImageData(0, 0, canvas.width, canvas.height);
    const box = { left: width, right: 0, top: height, bottom: 0 };
    for (let n = 0; n < width * height; n++) {
      if (Math.min(data[n * 4], data[n * 4 + 1], data[n * 4 + 2]) < 245) continue;
      box.left = Math.min(box.left, n % width);
      box.right = Math.max(box.right, n % width);
      box.top = Math.min(box.top, Math.floor(n / width));
      box.bottom = Math.max(box.bottom, Math.floor(n / width));
    }
    if (!box.bottom) return null;
    return {
      left: box.left / width,
      right: box.right / width,
      bottom: box.bottom / height,
      /** 占几行，一行是字号的 1.4 倍。 */
      lines: Math.ceil((box.bottom - box.top) / (Math.min(width, height) * 0.052 * 1.4))
    };
  });
}

test('没有登录也能选图、排序、写文案、换画幅和预览，刷新后都在，原图不变', async ({ page }) => {
  await page.goto('/providers#data');
  const loaded = page.waitForEvent('load');
  await importBackup(page, await library());
  await loaded;
  const before = digests(await downloadBackup(page));
  expect(before).toHaveLength(5);

  await page.getByRole('link', { name: '图文成片', exact: true }).click();
  await expect(page).toHaveURL(/\/film$/);
  await page.getByRole('button', { name: '新建成片' }).click();
  await expect(page.getByRole('heading', { name: '选择图片，新建成片' })).toBeFocused();
  for (const n of [2, 5, 1, 4, 3]) await page.getByRole('button', { name: `选择 素材 ${n}` }).click();
  await page.getByRole('button', { name: '用 5 张图片新建' }).click();

  const shots = page.getByRole('list', { name: '镜头' }).getByRole('listitem');
  await expect(shots).toHaveCount(5);
  const text = (n: number) => shots.nth(n).getByLabel('文案，同时是字幕');
  await expect(text(0)).toBeFocused();
  await text(0).fill('第一句');
  await text(1).fill('第二句');
  await page.getByRole('button', { name: '后移第 1 个镜头' }).click();
  await expect(page.getByRole('button', { name: '后移第 2 个镜头' })).toBeFocused();
  await expect(text(0)).toHaveValue('第二句');
  await page.getByLabel('画幅').selectOption('9:16');
  await expect(page.getByText('已保存在本机', { exact: true })).toBeVisible();

  await page.reload();
  await page.getByRole('button', { name: '打开 第二句' }).click();
  await expect(shots).toHaveCount(5);
  await expect(text(0)).toHaveValue('第二句');
  await expect(text(1)).toHaveValue('第一句');
  await expect(page.getByLabel('画幅')).toHaveValue('9:16');
  const canvas = page.locator('app-film-preview canvas');
  await expect(canvas).toHaveAttribute('aria-label', '第 1 个镜头：第二句');
  // 图片画出来了：画面中间是素材里的圆，不是底色
  await expect
    .poll(() =>
      canvas.evaluate((element: HTMLCanvasElement) => [
        ...element.getContext('2d')!.getImageData(540, 960, 1, 1).data.slice(0, 3)
      ])
    )
    .toEqual([201, 162, 39]);

  await page.getByRole('button', { name: '播放', exact: true }).click();
  await expect(canvas).toHaveAttribute('aria-label', '第 2 个镜头：第一句', { timeout: 15000 });
  await page.getByRole('button', { name: '暂停', exact: true }).click();
  expect(digests(await downloadBackup(page))).toEqual(before);
});

test('含英文和数字的长句在三种画幅下都不出画面、最多两行，放不下时提示拆分', async ({ page }) => {
  await page.goto('/providers#data');
  const loaded = page.waitForEvent('load');
  await importBackup(page, await library());
  await loaded;
  await page.goto('/film');
  await page.getByRole('button', { name: '新建成片' }).click();
  await page.getByRole('button', { name: '选择 素材 1' }).click();
  await page.getByRole('button', { name: '用 1 张图片新建' }).click();
  const text = page.getByLabel('文案，同时是字幕');
  const warning = page.getByText('这句放不下');
  await text.fill('这台 iPhone 17 只要 5,999 元，拍照又快又稳，旅行带上它就够了。');
  for (const frame of ['16:9', '9:16', '1:1']) {
    await page.getByLabel('画幅').selectOption(frame);
    await expect(warning).toHaveCount(0);
    await expect.poll(async () => (await subtitle(page))?.lines).toBeLessThanOrEqual(2);
    const box = (await subtitle(page))!;
    expect(box.left).toBeGreaterThan(0.03);
    expect(box.right).toBeLessThan(0.97);
    expect(box.bottom).toBeLessThan(0.96);
  }
  await text.fill('这台手机拍照又快又稳，'.repeat(6));
  await expect(warning).toBeVisible();
  await page.getByLabel('画幅').selectOption('16:9');
  await text.fill('这台手机拍照又快又稳，'.repeat(4));
  await expect(warning).toHaveCount(0);
});
