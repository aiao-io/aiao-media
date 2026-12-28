import { expect, test, type BrowserContext, type Page, type Route } from '@playwright/test';
import { strToU8, zipSync } from 'fflate';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import sharp from 'sharp';
import { backupText, downloadBackup, importBackup, profile } from './local-first.helpers';
import { installMediaFixture, speechAnswer, type MediaFixtureAnswer } from './multimodal-fixture';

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

/** 导入素材后停在新工作区，返回它的 ID。 */
async function importLibrary(page: Page) {
  await page.goto('/providers#data');
  const loaded = page.waitForEvent('load');
  await importBackup(page, await library());
  await loaded;
  return profile(page);
}

test('没有登录也能选图、排序、写文案、换画幅和预览，刷新后都在，原图不变', async ({ page }) => {
  await importLibrary(page);
  const before = digests(await downloadBackup(page));
  expect(before).toHaveLength(5);

  await page.goto('/film');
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
  await importLibrary(page);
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

/** 用第一张素材新建工程，写好文案并等它存好。 */
async function createFilm(page: Page, text: string) {
  await page.goto('/film');
  await page.getByRole('button', { name: '新建成片' }).click();
  await page.getByRole('button', { name: '选择 素材 1' }).click();
  await page.getByRole('button', { name: '用 1 张图片新建' }).click();
  await page.getByLabel('文案，同时是字幕').fill(text);
  await expect(page.getByText('已保存在本机', { exact: true })).toBeVisible();
}

/** 从设置里返回另一个工作区，不刷新页面。只点按钮并确认，不等切换完成。 */
async function switchWorkspace(page: Page, label: string) {
  await page.getByRole('link', { name: '设置', exact: true }).click();
  await page.getByRole('tab', { name: '本机数据', exact: true }).click();
  page.once('dialog', dialog => dialog.accept());
  await page.getByRole('button', { name: `返回工作区：${label}`, exact: true }).click();
}

test('最后一句还没写进本机就切换工作区：写完才切，另一个工作区看不到，切回来还在', async ({ page }) => {
  const imported = await importLibrary(page);
  await createFilm(page, '开头一句');
  // 成片页在本机工作区准备好之前就能用，而准备的过程也要用下面这把锁：先等它准备好，再占住
  await expect(page.getByText('创作自动保存在此设备', { exact: true })).toBeVisible();
  // 占住本机数据的锁，后面的保存只能等着
  await page.evaluate(
    lock =>
      new Promise<void>(locked => {
        void navigator.locks.request(
          lock,
          () =>
            new Promise<void>(release => {
              document.addEventListener('release-store', () => release(), { once: true });
              locked();
            })
        );
      }),
    `aiao-media-account-${imported}`
  );
  await page.getByLabel('文案，同时是字幕').fill('切走之前的最后一句');
  await expect(page.getByText('正在保存…', { exact: true })).toBeVisible();
  await switchWorkspace(page, '导入前工作区');
  await expect(page.getByText('正在打开所选本机工作区…')).toBeVisible();
  expect(await profile(page)).toBe(imported);
  const left = page.waitForEvent('load');
  await page.evaluate(() => document.dispatchEvent(new Event('release-store')));
  await left;
  expect(await profile(page)).not.toBe(imported);

  await page.goto('/film');
  await expect(page.getByText('还没有成片工程。')).toBeVisible();
  const back = page.waitForEvent('load');
  await switchWorkspace(page, 'backup.zip');
  await back;
  expect(await profile(page)).toBe(imported);
  await page.goto('/film');
  await page.getByRole('button', { name: '打开 切走之前的最后一句' }).click();
  await expect(page.getByLabel('文案，同时是字幕')).toHaveValue('切走之前的最后一句');
});

test('工程和别的窗口冲突、存不进去时，不切换工作区；处理完冲突才能切，切回来是选定的内容', async ({
  page,
  context
}) => {
  const imported = await importLibrary(page);
  await createFilm(page, '两边都有的一句');
  const other = await context.newPage();
  await other.goto('/film');
  await other.getByRole('button', { name: '打开 两边都有的一句' }).click();
  await other.getByLabel('文案，同时是字幕').fill('别的窗口写的');
  await expect(other.getByText('已保存在本机', { exact: true })).toBeVisible();
  await other.close();

  await page.getByLabel('文案，同时是字幕').fill('这个窗口写的');
  await expect(page.getByText('另一个窗口改过或删除了这个工程')).toBeVisible();
  await switchWorkspace(page, '导入前工作区');
  await expect(
    page.getByText('「图文成片」页面里的工程「这个窗口写的」还没有保存，请先回到那一页处理。')
  ).toBeVisible();
  expect(await profile(page)).toBe(imported);

  await page.goBack();
  await expect(page).toHaveURL(/\/film$/);
  await expect(page.getByLabel('文案，同时是字幕')).toHaveValue('这个窗口写的');
  await page.getByRole('button', { name: '保留这里的内容' }).click();
  await expect(page.getByText('已保存在本机', { exact: true })).toBeVisible();
  const left = page.waitForEvent('load');
  await switchWorkspace(page, '导入前工作区');
  await left;
  expect(await profile(page)).not.toBe(imported);
  const back = page.waitForEvent('load');
  await switchWorkspace(page, 'backup.zip');
  await back;
  await page.goto('/film');
  await expect(page.getByRole('button', { name: '打开 这个窗口写的' })).toBeVisible();
});

/** 一段配音要提交、取回、存进本机再结算，比一般的界面变化慢。 */
const voiced = { timeout: 30_000 };

/** 登录好的模拟平台：每个字 100 毫秒，`answers` 按文案换成别的结果。记下每次提交的文案。要给几个标签页共用就传 `context`。 */
async function speechPlatform(target: Page | BrowserContext) {
  const submitted: string[] = [];
  const answers = new Map<string, () => MediaFixtureAnswer | Promise<MediaFixtureAnswer>>();
  const platform = await installMediaFixture(target, request => {
    const { text } = request.postDataJSON() as { text: string };
    submitted.push(text);
    return answers.get(text)?.() ?? speechAnswer(text.length * 100);
  });
  return { platform, submitted, answers };
}

/** 新建有这几句文案的工程，一句一个镜头，图片轮着用。 */
async function createScript(page: Page, texts: readonly string[]) {
  await page.goto('/film');
  await page.getByRole('button', { name: '新建成片' }).click();
  const count = Math.min(texts.length, colors.length);
  for (let n = 1; n <= count; n++) await page.getByRole('button', { name: `选择 素材 ${n}` }).click();
  await page.getByRole('button', { name: `用 ${count} 张图片新建` }).click();
  const shots = page.getByRole('list', { name: '镜头' }).getByRole('listitem');
  await expect(shots).toHaveCount(count);
  for (let n = count; n < texts.length; n++) await page.getByRole('button', { name: `复制第 ${n} 个镜头` }).click();
  for (const [n, text] of texts.entries()) await shots.nth(n).getByLabel('文案，同时是字幕').fill(text);
  await expect(page.getByText('已保存在本机', { exact: true })).toBeVisible();
  return shots;
}

test('按镜头配音：确认后才提交，失败的单独重试，中途关页接着取回，不重复扣积分', async ({ page }) => {
  const { platform, submitted, answers } = await speechPlatform(page);
  await importLibrary(page);
  const shots = await createScript(page, ['第一句话', '第二句', '最后这一句']);
  const generate = page.getByRole('button', { name: '生成配音（3 段，共 6 积分）' });
  let question = '';
  page.once('dialog', dialog => {
    question = dialog.message();
    void dialog.dismiss();
  });
  await generate.click();
  // 先存好工程才问，点完不会马上弹出来
  await expect.poll(() => question).toContain('3 段');
  await expect(generate).toBeVisible();
  expect(question).toContain('6 积分');
  expect(submitted).toEqual([]);

  let release = () => undefined as void;
  const held = new Promise<void>(resolve => (release = resolve));
  answers.set('第二句', () => ({ status: 400 }));
  answers.set('最后这一句', async () => {
    await held;
    return speechAnswer(500);
  });
  page.on('dialog', dialog => void dialog.accept());
  await generate.click();
  await expect(shots.nth(0)).toContainText('已有配音', voiced);
  // 开口前 200 毫秒，说话 400 毫秒，说完再留 250 毫秒，补齐到整帧
  await expect(shots.nth(0)).toContainText('0.9 秒');
  await expect(shots.nth(1)).toContainText('没有生成', voiced);
  await expect.poll(() => submitted, voiced).toEqual(['第一句话', '第二句', '最后这一句']);
  await expect(page.getByText('已保存在本机', { exact: true })).toBeVisible();

  await page.reload();
  release();
  await page.getByRole('button', { name: '打开 第一句话' }).click();
  await expect(shots.nth(2)).toContainText('已有配音', voiced);
  await expect(shots.nth(0)).toContainText('已有配音');
  expect(submitted).toHaveLength(3);
  expect(platform.account.entries).toHaveLength(2);

  answers.delete('第二句');
  await page.getByRole('button', { name: '生成配音（1 段，共 2 积分）' }).click();
  await expect(page.getByText('配音都做好了。')).toBeVisible(voiced);
  expect(submitted).toEqual(['第一句话', '第二句', '最后这一句', '第二句']);
  expect(platform.account.entries.map(entry => entry.delta)).toEqual([-2, -2, -2]);
  expect(platform.account.reserved).toBe(0);

  await shots.nth(1).getByLabel('文案，同时是字幕').fill('第二句改了');
  await expect(shots.nth(1)).toContainText('配音以后改过文案');
  // 导出前也会提示，改回以后就不再拦
  const exporting = page.getByRole('button', { name: '导出视频' });
  await expect(exporting).toBeDisabled();
  await expect(exporting).toHaveAccessibleDescription(/第 2 个镜头的文案改过，和配音对不上/);
  await expect(shots.nth(0)).toContainText('已有配音');
  await expect(shots.nth(2)).toContainText('已有配音');
  await page.getByRole('button', { name: '改回第 2 个镜头的文案' }).click();
  await expect(page.getByText('配音都做好了。')).toBeVisible();
  await expect(exporting).not.toHaveAccessibleDescription(/和配音对不上/);
  expect(submitted).toHaveLength(4);
});

test('两个标签页打开同一个工程：一边排着队，另一边先做好的直接用上，每段只扣一次，都不提示冲突', async ({
  context,
  page
}) => {
  const { platform, submitted, answers } = await speechPlatform(context);
  let release = () => undefined as void;
  const held = new Promise<void>(resolve => (release = resolve));
  answers.set('第一句话', async () => {
    await held;
    return speechAnswer(400);
  });
  await importLibrary(page);
  await createScript(page, ['第一句话', '第二句', '最后这一句']);
  page.on('dialog', dialog => void dialog.accept());
  await page.getByRole('button', { name: '生成配音（3 段，共 6 积分）' }).click();
  await expect.poll(() => submitted, voiced).toEqual(['第一句话']);

  const other = await context.newPage();
  other.on('dialog', dialog => void dialog.accept());
  await other.goto('/film');
  await other.getByRole('button', { name: '打开 第一句话' }).click();
  await other.getByRole('button', { name: '只配这一段，第 3 个镜头' }).click();
  const shots = other.getByRole('list', { name: '镜头' }).getByRole('listitem');
  await expect(shots.nth(2)).toContainText('已有配音', voiced);
  release();
  await expect(page.getByText('配音都做好了。')).toBeVisible(voiced);
  await expect(shots.nth(0)).toContainText('已有配音', voiced);
  for (const tab of [page, other]) {
    await expect(tab.getByText('已保存在本机', { exact: true })).toBeVisible();
    await expect(tab.getByText('另一个窗口改过或删除了这个工程')).toHaveCount(0);
  }
  await other.reload();
  await other.getByRole('button', { name: '打开 第一句话' }).click();
  await expect(other.getByText('配音都做好了。')).toBeVisible();
  expect(submitted).toEqual(['第一句话', '最后这一句', '第二句']);
  expect(platform.account.entries.map(entry => entry.delta)).toEqual([-2, -2, -2]);
  expect(platform.account.reserved).toBe(0);
});

test('刚提交就关页：平台收到了就接着取回，没收到就能再提交，都不重复扣积分', async ({ page }) => {
  const { platform, submitted } = await speechPlatform(page);
  await importLibrary(page);
  const shots = await createScript(page, ['平台收到了', '平台没收到']);
  page.on('dialog', dialog => void dialog.accept());
  /** 点生成，请求发出去、还没有回执时离开页面，再重新打开工程。`arrives` 是平台有没有收到。 */
  const leaveWhileSubmitting = async (button: string, arrives: boolean) => {
    let leave = () => undefined as void;
    const left = new Promise<void>(resolve => (leave = resolve));
    const intercept = async (route: Route) => {
      if (route.request().method() !== 'PUT') return route.fallback();
      await page.goto('about:blank');
      await (arrives ? route.fallback() : route.abort());
      leave();
    };
    await page.route('**/api/relay/tasks/**', intercept);
    await page.getByRole('button', { name: button }).click();
    await left;
    await page.unroute('**/api/relay/tasks/**', intercept);
    await page.goto('/film');
    await page.getByRole('button', { name: '打开 平台收到了' }).click();
  };

  await leaveWhileSubmitting('只配这一段，第 1 个镜头', true);
  await expect(shots.nth(0)).toContainText('已有配音', voiced);
  expect(submitted).toEqual(['平台收到了']);

  await leaveWhileSubmitting('只配这一段，第 2 个镜头', false);
  await expect(shots.nth(1)).toContainText('尚未接单', voiced);
  expect(submitted).toEqual(['平台收到了']);
  await page.getByRole('button', { name: '再试一次，第 2 个镜头' }).click();
  await expect(page.getByText('配音都做好了。')).toBeVisible(voiced);
  expect(submitted).toEqual(['平台收到了', '平台没收到']);
  expect(platform.account.entries.map(entry => entry.delta)).toEqual([-2, -2]);
  expect(platform.account.reserved).toBe(0);
});

test('没能确认结果的配音保持待核查，重新打开、再点生成都不重发', async ({ page }) => {
  const { platform, submitted, answers } = await speechPlatform(page);
  answers.set('不确定的一句', () => ({ status: 500 }));
  await importLibrary(page);
  const shots = await createScript(page, ['不确定的一句', '正常的一句']);
  page.on('dialog', dialog => void dialog.accept());
  await page.getByRole('button', { name: '生成配音（2 段，共 4 积分）' }).click();
  await expect(shots.nth(0)).toContainText('不会自动重做', voiced);
  expect(submitted).toEqual(['不确定的一句']);
  await expect(page.getByText('已保存在本机', { exact: true })).toBeVisible();

  await page.reload();
  await page.getByRole('button', { name: '打开 不确定的一句' }).click();
  await expect(shots.nth(0)).toContainText('不会自动重做');
  await page.getByRole('button', { name: '生成配音（1 段，共 2 积分）' }).click();
  await expect(shots.nth(1)).toContainText('已有配音', voiced);
  await expect(shots.nth(0)).toContainText('不会自动重做');
  expect(submitted).toEqual(['不确定的一句', '正常的一句']);
  expect(platform.account.entries).toHaveLength(1);
});

test('一个工程用过 20 次配音，另一个 20 镜头的工程仍能全部提交，第一个工程的配音不变', async ({ page }) => {
  test.setTimeout(240_000);
  const { platform, submitted } = await speechPlatform(page);
  await importLibrary(page);
  const lines = (name: string) => Array.from({ length: 20 }, (_, n) => `${name}第 ${n + 1} 句`);
  page.on('dialog', dialog => void dialog.accept());
  for (const name of ['甲', '乙']) {
    await createScript(page, lines(name));
    await page.getByRole('button', { name: '生成配音（20 段，共 40 积分）' }).click();
    await expect(page.getByText('配音都做好了。')).toBeVisible({ timeout: 90_000 });
    await expect(page.getByText('已保存在本机', { exact: true })).toBeVisible();
  }
  expect(submitted).toEqual([...lines('甲'), ...lines('乙')]);
  await page.goto('/film');
  await page.getByRole('button', { name: '打开 甲第 1 句' }).click();
  await expect(page.getByText('配音都做好了。')).toBeVisible();
  expect(submitted).toHaveLength(40);
  expect(platform.account.entries).toHaveLength(40);
});

/** 开始量页面放出来的声音，返回现在的音量。要在打开页面之前调用。 */
async function meterSound(page: Page) {
  await page.addInitScript(() => {
    const connect = AudioNode.prototype.connect;
    let meter: AnalyserNode | null = null;
    AudioNode.prototype.connect = function (this: AudioNode, ...target: unknown[]) {
      const { context } = this;
      if (context instanceof AudioContext && target[0] === context.destination) {
        if (meter?.context !== context) meter = context.createAnalyser();
        Reflect.apply(connect, this, [meter]);
      }
      return Reflect.apply(connect, this, target);
    } as typeof connect;
    Object.assign(window, {
      soundLevel: () => {
        const samples = new Float32Array(meter?.fftSize ?? 1);
        meter?.getFloatTimeDomainData(samples);
        return samples.reduce((most, value) => Math.max(most, Math.abs(value)), 0);
      }
    });
  });
  return () => page.evaluate(() => (window as unknown as { soundLevel(): number }).soundLevel());
}

test('选一段本机音频作背景音乐，刷新后还在，预览放得出声音，放完停在片尾', async ({ page }) => {
  const { answers, submitted } = await speechPlatform(page);
  answers.set('念出来的一句', () => speechAnswer(600, 440));
  await importLibrary(page);
  const level = await meterSound(page);
  await createScript(page, ['念出来的一句', '']);
  page.on('dialog', dialog => void dialog.accept());
  await page.getByRole('button', { name: '生成配音（1 段，共 2 积分）' }).click();
  await expect(page.getByText('配音都做好了。')).toBeVisible(voiced);
  await page.getByRole('button', { name: '选择音乐' }).click();
  await page.getByRole('button', { name: '用 念出来的一句' }).click();
  await expect(page.getByText('念出来的一句（配音 · 0.6 秒）')).toBeVisible();
  await expect(page.getByText('已保存在本机', { exact: true })).toBeVisible();

  await page.reload();
  await page.getByRole('button', { name: '打开 念出来的一句' }).click();
  await expect(page.getByText('念出来的一句（配音 · 0.6 秒）')).toBeVisible();
  // 第二个镜头没有配音，声音只能来自循环的音乐
  const position = page.getByRole('slider', { name: '播放位置' });
  await position.fill('45');
  await page.getByRole('button', { name: '播放', exact: true }).click();
  await expect.poll(level).toBeGreaterThan(0.1);
  await expect(page.getByRole('button', { name: '播放', exact: true })).toBeVisible(voiced);
  await expect(position).toHaveValue((await position.getAttribute('max'))!);
  await expect(page.getByText('放不出声音')).toHaveCount(0);
  await expect(page.getByText('读不出来')).toHaveCount(0);
  expect(submitted).toEqual(['念出来的一句']);
});

/**
 * 真的导出要能编码 H.264 和 AAC。开源版 Chromium 和 Linux 上的浏览器编不了，跳过；
 * CI 的 film-export 任务用正式版 Chrome，设了 `AIAO_FILM_EXPORT_REQUIRED`，编不了就算失败。
 */
async function requireEncoders(page: Page) {
  const able = await page.evaluate(async () => {
    if (!('VideoEncoder' in window) || !('AudioEncoder' in window)) return false;
    const [video, audio] = await Promise.all([
      VideoEncoder.isConfigSupported({ codec: 'avc1.640028', width: 1920, height: 1080 }),
      AudioEncoder.isConfigSupported({ codec: 'mp4a.40.2', sampleRate: 48_000, numberOfChannels: 2 })
    ]);
    return !!video.supported && !!audio.supported;
  });
  if (process.env['AIAO_FILM_EXPORT_REQUIRED']) expect(able).toBe(true);
  test.skip(!able, '这个浏览器不能编码 H.264 或 AAC');
}

/** 本机私有文件里和成片有关的：没写完的目录，和作品目录里的视频。 */
const filmFiles = (page: Page) =>
  page.evaluate(async () => {
    const found: string[] = [];
    const root = await navigator.storage.getDirectory();
    for await (const [name, entry] of root.entries()) {
      if (name.startsWith('aiao-media-film-parts-')) found.push(name);
      if (!name.startsWith('aiao-media-v1-') || entry.kind !== 'directory') continue;
      for await (const file of (entry as FileSystemDirectoryHandle).keys())
        if (file.startsWith('film-')) found.push(file);
    }
    return found;
  });

/** 导出要读素材、编码再存盘，机器慢时要一阵。 */
const exported = { timeout: 90_000 };

test('不登录、不用配音也能导出：按手动时长，存进图库可以播放和下载，删除工程后还在', async ({ page }) => {
  test.setTimeout(180_000);
  await importLibrary(page);
  await requireEncoders(page);
  const refused: string[] = [];
  const relayed: string[] = [];
  page.on('console', message => {
    if (message.text().includes('Content Security Policy')) refused.push(message.text());
  });
  page.on('request', request => {
    if (request.url().includes('/api/relay/')) relayed.push(request.url());
  });
  const shots = await createScript(page, ['导出的第一句', '导出的第二句']);
  await page.getByLabel('使用配音').uncheck();
  for (const [n, seconds] of ['1.2', '1.8'].entries()) {
    await shots.nth(n).getByLabel('时长（秒）').fill(seconds);
    await shots.nth(n).getByLabel('时长（秒）').press('Tab');
  }
  await page.getByRole('button', { name: '导出视频' }).click();
  await expect(page.getByText('「导出的第一句」已导出，存在图库里。')).toBeVisible(exported);

  const download = page.waitForEvent('download');
  await page.getByRole('button', { name: '下载视频' }).click();
  const file = await download;
  expect(file.suggestedFilename()).toMatch(/^film-[0-9a-f-]{36}\.mp4$/);
  expect((await readFile(await file.path())).subarray(4, 8).toString()).toBe('ftyp');

  await page.getByRole('button', { name: '去图库看' }).click();
  const card = page.locator('.media-library-card', { hasText: '导出的第一句' });
  await expect(card).toContainText('0:03 · 1920×1080');
  await card.getByRole('button', { name: '播放预览' }).click();
  const video = card.locator('video');
  await expect
    .poll(async () => Math.abs((await video.evaluate((element: HTMLVideoElement) => element.duration)) - 3))
    .toBeLessThan(0.04);
  await video.evaluate((element: HTMLVideoElement) => element.play());
  await expect.poll(() => video.evaluate((element: HTMLVideoElement) => element.currentTime)).toBeGreaterThan(1);
  expect(await video.evaluate((element: HTMLVideoElement) => element.videoWidth)).toBe(1920);

  page.on('dialog', dialog => void dialog.accept());
  await page.goto('/film');
  await page.getByRole('button', { name: '删除 导出的第一句' }).click();
  await expect(page.getByText('还没有成片工程。')).toBeVisible();
  await page.goto('/library');
  await expect(card).toBeVisible();
  await card.getByRole('button', { name: '删除本机' }).click();
  await expect(card).toHaveCount(0);
  expect(await filmFiles(page)).toEqual([]);
  expect(refused).toEqual([]);
  expect(relayed).toEqual([]);
});

test('导出途中取消或关页：不出现不完整的作品，不留文件，工程还能再导出', async ({ page, context }) => {
  test.setTimeout(180_000);
  await importLibrary(page);
  await requireEncoders(page);
  await createFilm(page, '很长的一条');
  await page.getByLabel('使用配音').uncheck();
  await page.getByLabel('时长（秒）').fill('60');
  await page.getByLabel('时长（秒）').press('Tab');
  await expect(page.getByText('已保存在本机', { exact: true })).toBeVisible();
  const start = async () => {
    await page.getByRole('button', { name: '导出视频' }).click();
    const progress = page.getByRole('progressbar', { name: '导出进度' });
    await expect
      .poll(() => progress.evaluate((element: HTMLProgressElement) => element.value), exported)
      .toBeGreaterThan(0);
  };
  await start();
  await page.getByRole('button', { name: '取消导出' }).click();
  await expect(page.getByText('已取消导出「很长的一条」，没有留下文件。')).toBeVisible();
  await expect(page.getByRole('button', { name: '导出视频' })).toBeFocused();
  expect(await filmFiles(page)).toEqual([]);

  await start();
  await page.close();
  const next = await context.newPage();
  await next.goto('/film');
  await next.getByRole('button', { name: '打开 很长的一条' }).click();
  await expect.poll(() => filmFiles(next)).toEqual([]);
  await next.getByLabel('时长（秒）').fill('1');
  await next.getByLabel('时长（秒）').press('Tab');
  await next.getByRole('button', { name: '导出视频' }).click();
  await expect(next.getByText('「很长的一条」已导出，存在图库里。')).toBeVisible(exported);
  await next.getByRole('button', { name: '去图库看' }).click();
  await expect(next.locator('.media-library-card')).toHaveCount(1);
});

test('浏览器不能编码声音时，一进来就说明缺什么、换什么，不能点导出，照常编辑', async ({ page }) => {
  await page.addInitScript(() => {
    if ('AudioEncoder' in window)
      AudioEncoder.isConfigSupported = config => Promise.resolve({ supported: false, config });
  });
  await importLibrary(page);
  await page.goto('/film');
  await expect(page.getByRole('note')).toContainText('声音编码（AAC）');
  await expect(page.getByRole('note')).toContainText('最新的 Chrome 或 Edge');
  await createFilm(page, '只能看不能导出');
  const button = page.getByRole('button', { name: '导出视频' });
  await expect(button).toBeDisabled();
  await expect(button).toHaveAccessibleDescription(/声音编码（AAC）/);
  expect(await filmFiles(page)).toEqual([]);
});
