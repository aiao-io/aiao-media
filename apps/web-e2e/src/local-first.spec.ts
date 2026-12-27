import { expect, test, type Locator, type Page, type Route } from '@playwright/test';
import { unzipSync } from 'fflate';
import { mkdir, readFile, readdir } from 'node:fs/promises';
import sharp from 'sharp';
import {
  backupText,
  contentBox,
  downloadBackup,
  importBackup,
  key,
  pngFixture,
  profile,
  prompt,
  sealRelayAnswer,
  setParameters,
  verifyImageDownload
} from './local-first.helpers';
import { holdAccountCheck, platformAccount, setupPlatform, taskFixture } from './platform-fixture';
import {
  catalogBody,
  fixtureTemplates,
  parametrizedTemplate,
  routeTemplates,
  templateCatalogStorageKey
} from './template-catalog.fixture.mts';

async function pauseViewTransitions(page: Page) {
  await page.evaluate(() => {
    const start = document.startViewTransition;
    document.startViewTransition = (...args) => {
      const transition = start.apply(document, args);
      void transition.ready.then(
        () => {
          for (const animation of document.getAnimations())
            if (
              animation.effect instanceof KeyframeEffect &&
              animation.effect.pseudoElement?.includes('view-transition')
            )
              animation.pause();
        },
        () => undefined
      );
      return transition;
    };
  });
}

async function finishViewTransitions(page: Page) {
  await page.evaluate(() => {
    for (const animation of document.getAnimations())
      if (animation.effect instanceof KeyframeEffect && animation.effect.pseudoElement?.includes('view-transition'))
        animation.finish();
  });
}

test.beforeEach(async ({ context }) => {
  await setupPlatform(context);
});

test('模板改写可转为普通提示词并保留正文和焦点', async ({ page }) => {
  await page.goto('/');
  await page.getByRole('button', { name: '查看把一杯咖啡，拍成一张好海报', exact: true }).click();
  await page.getByRole('button', { name: '用这个灵感创作', exact: true }).click();
  const editor = page.getByRole('textbox', { name: '创意描述', exact: true });
  await expect(editor).toBeFocused();
  const description = '一只橘猫坐在窗边，温暖的午后阳光\n胶片摄影';
  await editor.fill(description);
  await expect(page.getByText('模板缺少「产品」节点', { exact: false })).toBeVisible();
  await page.getByRole('button', { name: '转为普通提示词', exact: true }).click();
  await expect(editor).toBeFocused();
  await expect(editor).toHaveText(description, { useInnerText: true });
  await expect(page.getByRole('button', { name: '✧ 生成图片' })).toBeEnabled();
  await expect(page.locator('.template-chip')).toHaveCount(0);
  await expect(page.getByText('输入已保存到本机', { exact: true })).toBeVisible();
  await page.reload();
  await expect(editor).toHaveText(description, { useInnerText: true });
  await expect(page.getByRole('button', { name: '✧ 生成图片' })).toBeEnabled();
});

test('首页是图片瀑布流和一行快捷输入：多列错落排开，点开详情完整显示并可用 Esc 关闭', async ({ page }) => {
  await page.goto('/');
  await expect(page.getByRole('textbox', { name: '描述你想要的图片' })).toBeVisible();
  await expect(page.locator('.feed-card')).toHaveCount(12);
  await expect(page.locator('[contenteditable=true]')).toHaveCount(0);
  await expect(page.getByRole('button', { name: '✧ 生成图片' })).toHaveCount(0);
  const columns = await page.locator('.feed-column').evaluateAll(nodes =>
    nodes.map(node => {
      const { left, width } = node.getBoundingClientRect();
      return { left: Math.round(left), width: Math.round(width), cards: node.querySelectorAll('.feed-card').length };
    })
  );
  expect(columns.length).toBeGreaterThanOrEqual(3);
  expect(new Set(columns.map(column => column.left)).size).toBe(columns.length);
  expect(new Set(columns.map(column => column.width)).size).toBe(1);
  expect(columns.every(column => column.cards > 0)).toBe(true);
  const first = page.getByRole('button', { name: '查看把一杯咖啡，拍成一张好海报', exact: true });
  await first.click();
  const dialog = page.getByRole('dialog', { name: '把一杯咖啡，拍成一张好海报' });
  await expect(dialog).toBeVisible();
  const image = dialog.locator('.media-stage img');
  await expect(image).toBeVisible();
  // 详情图按宽高比预留了空间，图片解码前占位就已经可见。
  await image.evaluate((img: HTMLImageElement) => img.decode());
  expect(await image.evaluate((img: HTMLImageElement) => img.naturalWidth)).toBeGreaterThan(0);
  expect(await image.evaluate(element => getComputedStyle(element).objectFit)).toBe('contain');
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await expect(first).toBeFocused();
});

test('首页图片从点击位置过渡到弹窗，关闭时平滑回到卡片', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await page.goto('/');
  // 这里测量可见卡片的来回动画。切换工作区时主区会隐藏，关闭与切换重叠的场景另有锁竞争测试。
  await expect(page.getByRole('button', { name: '我的账号', exact: true })).toBeVisible();
  await expect(page.getByText('创作自动保存在此设备', { exact: true })).toBeAttached();
  await pauseViewTransitions(page);
  await page.addStyleTag({ content: '.feed-cover img { transition: none !important; }' });
  const card = page.getByRole('button', { name: '查看把一杯咖啡，拍成一张好海报', exact: true });
  const cover = card.locator('img');
  await cover.evaluate((image: HTMLImageElement) => image.decode());
  await card.hover();
  const origin = (await card.locator('.feed-cover').boundingBox())!;
  await card.click();
  const dialog = page.getByRole('dialog', { name: '把一杯咖啡，拍成一张好海报' });
  await expect(dialog).toBeVisible();
  const detail = dialog.locator('.media-stage img');
  const destination = (await detail.boundingBox())!;
  const groupFrames = () =>
    page.evaluate(() => {
      const animation = document
        .getAnimations()
        .find(
          animation =>
            animation.effect instanceof KeyframeEffect &&
            animation.effect.pseudoElement === '::view-transition-group(template-image)'
        );
      return animation?.effect instanceof KeyframeEffect ? animation.effect.getKeyframes() : null;
    });
  await expect.poll(groupFrames).toBeTruthy();
  const frames = (await groupFrames())!;
  const firstTransform = await page.evaluate(transform => {
    const matrix = new DOMMatrix(transform);
    return { x: matrix.m41, y: matrix.m42, scaleX: matrix.m11 };
  }, String(frames[0].transform));
  expect(Number.parseFloat(String(frames[0].width)) * firstTransform.scaleX).toBeCloseTo(origin.width, 0);
  expect(firstTransform.x).toBeCloseTo(origin.x, 0);
  expect(firstTransform.y).toBeCloseTo(origin.y, 0);
  expect(destination.width).toBeGreaterThan(origin.width);
  await finishViewTransitions(page);
  await expect(page.locator('html')).not.toHaveClass(/template-image-transition/);
  await expect(detail).toBeVisible();
  await dialog.getByRole('button', { name: '关闭模板详情' }).click();
  await expect(dialog).toHaveCount(0);
  await expect.poll(groupFrames).toBeTruthy();
  const reverse = (await groupFrames())!;
  expect(Number.parseFloat(String(reverse[0].width))).toBeCloseTo(destination.width, 0);
  await finishViewTransitions(page);
  await expect(page.locator('html')).not.toHaveClass(/template-image-transition/);
  await expect(card).toBeFocused();
  await expect(page.locator('[style*="view-transition-name"]')).toHaveCount(0);
});

for (const viewport of [
  { width: 1280, height: 720 },
  { width: 390, height: 844 }
]) {
  test(`灵感详情慢网加载图片时标题和图片位置保持不变（${viewport.width}px）`, async ({ page }) => {
    await page.setViewportSize(viewport);
    await page.emulateMedia({ reducedMotion: 'reduce' });
    let release!: () => void;
    const imageGate = new Promise<void>(resolve => (release = resolve));
    await page.route('**/image-examples/coffee.jpg', async route => {
      await imageGate;
      await route.fallback();
    });
    await page.goto('/', { waitUntil: 'domcontentloaded' });
    await page.getByRole('button', { name: '查看把一杯咖啡，拍成一张好海报', exact: true }).click();
    const dialog = page.getByRole('dialog');
    const image = dialog.locator('.media-stage img');
    const title = dialog.getByRole('heading');
    await expect(title).toBeVisible();
    const before = { title: await title.boundingBox(), image: await image.boundingBox() };
    release();
    await image.evaluate((img: HTMLImageElement) => img.decode());
    expect(await title.boundingBox()).toEqual(before.title);
    expect(await image.boundingBox()).toEqual(before.image);
  });
}

test('灵感详情打开期间从桌面缩到手机宽度，按 Esc 后仍能聚焦同一模板', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.goto('/');
  const columns = page.locator('.feed-column');
  const card = columns.nth(2).getByRole('button').first();
  const name = await card.getAttribute('aria-label');
  await card.click();
  await expect(page.getByRole('dialog')).toBeVisible();
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(columns).toHaveCount(2);
  await page.keyboard.press('Escape');
  await expect(page.getByRole('button', { name: name!, exact: true })).toBeFocused();
});

for (const reducedMotion of ['no-preference', 'reduce'] as const) {
  test(`核对本机工作区时页面照常，按 Esc 关闭灵感详情后焦点回到原卡片，核对完也不丢（${reducedMotion}）`, async ({
    page
  }) => {
    await page.emulateMedia({ reducedMotion });
    const check = await holdAccountCheck(page);
    await page.goto('/');
    await expect(page.getByText('创作自动保存在此设备', { exact: true })).toBeAttached();
    const card = page.getByRole('button', { name: '查看把一杯咖啡，拍成一张好海报', exact: true });
    await card.click();
    await expect(page.getByRole('dialog')).toBeVisible();
    await expect(page.locator('html')).not.toHaveClass(/template-image-transition/);
    await check.start();
    await expect(page.getByText('正在切换本机工作区…')).toHaveCount(0);
    await page.keyboard.press('Escape');
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(page.locator('html')).not.toHaveClass(/template-image-transition/);
    await expect(card).toBeFocused();
    await check.finish();
    await expect(card).toBeFocused();
  });
}

test('首页图片过渡结束后弹窗不重播入场动画，图片位置保持不变', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  // 示例大图扣到弹窗打开之后才放行：慢网络下图片晚于弹窗到达是常态（CI 曾因此在两次测量之间换了布局）。
  let release!: () => void;
  const arrived = new Promise<void>(resolve => (release = resolve));
  await page.route('**/image-examples/coffee.jpg', async route => {
    await arrived;
    await route.fallback();
  });
  await page.goto('/');
  await pauseViewTransitions(page);
  await page.evaluate(() => {
    document.documentElement.dataset.templateDialogAnimations = '';
    document.addEventListener('animationstart', event => {
      if (event.target instanceof HTMLDialogElement && event.target.classList.contains('template-panel'))
        document.documentElement.dataset.templateDialogAnimations += event.animationName;
    });
  });
  await page.getByRole('button', { name: '查看把一杯咖啡，拍成一张好海报', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: '把一杯咖啡，拍成一张好海报' });
  const image = dialog.locator('.media-stage img');
  await expect(dialog).toBeVisible();
  release();
  // 另有慢网测试覆盖解码前的占位，这里只验证动画结束时的布局。
  await expect.poll(() => image.evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth > 0)).toBe(true);
  const before = (await image.boundingBox())!;
  await expect
    .poll(() =>
      page.evaluate(() =>
        document
          .getAnimations()
          .some(
            animation =>
              animation.effect instanceof KeyframeEffect &&
              animation.effect.pseudoElement === '::view-transition-group(template-image)'
          )
      )
    )
    .toBe(true);
  await finishViewTransitions(page);
  await expect(page.locator('html')).not.toHaveClass(/template-image-transition/);
  await page.evaluate(
    () => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))
  );
  await expect(page.locator('html')).not.toHaveAttribute('data-template-dialog-animations', /dialog-in/);
  const after = (await image.boundingBox())!;
  expect(after.x).toBeCloseTo(before.x, 1);
  expect(after.y).toBeCloseTo(before.y, 1);
  expect(after.width).toBeCloseTo(before.width, 1);
  expect(after.height).toBeCloseTo(before.height, 1);
});

test('首页详情文字在图片接近落位后才淡入', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await page.goto('/');
  await pauseViewTransitions(page);
  await page.getByRole('button', { name: '查看把一杯咖啡，拍成一张好海报', exact: true }).click();
  await expect(page.getByRole('dialog', { name: '把一杯咖啡，拍成一张好海报' })).toBeVisible();
  await expect
    .poll(() =>
      page.evaluate(() =>
        document
          .getAnimations()
          .some(animation => animation instanceof CSSAnimation && animation.animationName === 'template-copy-in')
      )
    )
    .toBe(true);
  const timing = await page.evaluate(() => {
    const animation = document
      .getAnimations()
      .find(animation => animation instanceof CSSAnimation && animation.animationName === 'template-copy-in')!;
    const settings = animation.effect!.getTiming();
    const delay = Number(settings.delay);
    const duration = Number(settings.duration);
    const sample = (time: number) => {
      animation.currentTime = time;
      return Number(getComputedStyle(document.documentElement, '::view-transition-new(template-copy)').opacity);
    };
    return {
      delay,
      duration,
      before: sample(delay - 1),
      middle: sample(delay + duration / 2),
      after: sample(delay + duration)
    };
  });
  expect(timing.delay).toBeGreaterThanOrEqual(200);
  expect(timing.duration).toBeLessThanOrEqual(200);
  expect(timing.before).toBe(0);
  expect(timing.middle).toBeGreaterThan(0);
  expect(timing.middle).toBeLessThan(1);
  expect(timing.after).toBe(1);
  await finishViewTransitions(page);
  await expect(page.locator('html')).not.toHaveClass(/template-image-transition/);
});

test('首页图片还在放大时按 Esc 能关闭并再次打开', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await page.goto('/');
  await page.addStyleTag({
    content: ':root::view-transition-group(template-image) { animation-duration: 1s !important; }'
  });
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  const card = page.getByRole('button', { name: '查看把一杯咖啡，拍成一张好海报', exact: true });
  const dialog = page.getByRole('dialog', { name: '把一杯咖啡，拍成一张好海报' });
  await card.click();
  await expect(dialog).toBeVisible();
  await expect(page.locator('html')).toHaveClass(/template-image-transition/);
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await expect(page.locator('html')).not.toHaveClass(/template-image-transition/);
  await expect(card).toBeFocused();
  await card.click();
  await expect(dialog).toBeVisible();
  await expect(page.locator('html')).not.toHaveClass(/template-image-transition/);
  expect(errors).toEqual([]);
});

test('减少动态效果时首页图片直接打开和关闭详情', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.goto('/');
  const card = page.getByRole('button', { name: '查看把一杯咖啡，拍成一张好海报', exact: true });
  await card.click();
  const dialog = page.getByRole('dialog', { name: '把一杯咖啡，拍成一张好海报' });
  await expect(dialog).toBeVisible();
  await expect(page.locator('html')).not.toHaveClass(/template-image-transition/);
  await expect(page.locator('[style*="view-transition-name"]')).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await expect(card).toBeFocused();
});

test('平台生图的草稿和图片经刷新仍在', async ({ page }) => {
  const oldApi: string[] = [];
  page.on('request', r => {
    if (/\/api\/(auth|generations|image-config)/.test(r.url())) oldApi.push(r.url());
  });
  const png = await sharp({
    create: { width: 64, height: 64, channels: 3, background: '#8a9c62' }
  })
    .png()
    .toBuffer();
  let calls = 0;
  await taskFixture(page, request => {
    calls++;
    expect(request.headers()['cookie']).toBeUndefined();
    return {
      json: { data: [{ b64_json: png.toString('base64') }] }
    };
  });
  await platformAccount(page);
  await prompt(page);
  await page.reload();
  await expect(page.locator('[contenteditable="true"]')).toContainText('一片绿色的森林');
  await page.getByRole('button', { name: '✧ 生成图片' }).click();
  await expect(page.getByText('已保存到本机', { exact: true })).toBeVisible();
  await expect(page.getByAltText('本次生成的图片')).toBeVisible();
  const downloadEvent = page.waitForEvent('download');
  await page.getByRole('region', { name: '生成结果' }).getByRole('link', { name: '下载图片' }).click();
  expect((await downloadEvent).suggestedFilename()).toMatch(/\.png$/);
  await page.getByRole('link', { name: '我的图片', exact: true }).click();
  await expect(page.getByAltText('本机生成作品')).toBeVisible();
  await page.reload();
  await expect(page.getByAltText('本机生成作品')).toBeVisible();
  await page.getByText('本机任务记录', { exact: false }).click();
  await expect(page.locator('.task-history')).toContainText('有本机保存记录');
  expect(calls).toBe(1);
  expect(oldApi).toEqual([]);
});
test('MiniMax JPEG 原图可保存、按真实后缀下载、刷新回读和备份恢复', async ({ page }) => {
  const jpeg = await sharp({ create: { width: 64, height: 64, channels: 3, background: '#b74e28' } })
    .jpeg({ progressive: true })
    .toBuffer();
  let calls = 0;
  let reads = 0;
  await setupPlatform(page.context(), { protocol: 'minimax' });
  await taskFixture(page, () => {
    calls++;
    return {
      json: { base_resp: { status_code: 0 }, data: { image_urls: ['https://results.example.test/original.png'] } }
    };
  });
  await page.route('https://results.example.test/original.png', route => {
    reads++;
    for (const name of ['authorization', 'cookie', 'referer']) expect(route.request().headers()[name]).toBeUndefined();
    return route.fulfill({ contentType: 'image/jpeg', body: jpeg });
  });
  await platformAccount(page);
  await prompt(page, 'JPEG 原图完整交付');
  await page.getByRole('button', { name: '✧ 生成图片' }).click();
  await expect(page.getByText('已保存到本机', { exact: true })).toBeVisible();
  const resultDownload = page.waitForEvent('download');
  await page.getByRole('region', { name: '生成结果' }).getByRole('link', { name: '下载图片' }).click();
  const downloaded = await resultDownload;
  expect(downloaded.suggestedFilename()).toMatch(/\.jpg$/);
  expect(await readFile((await downloaded.path())!)).toEqual(jpeg);
  await page.goto('/library');
  await page.reload();
  const card = page.locator('.library-card').filter({ hasText: 'JPEG 原图完整交付' });
  await expect(card.getByAltText('本机生成作品')).toBeVisible();
  await verifyImageDownload(page, card, jpeg);
  await expect(card).toContainText('image/jpeg');
  await expect(card.locator('.card-caption > p')).toContainText('JPEG');
  expect(
    await page.evaluate(() =>
      localStorage.getItem(`aiao-local-schema-${localStorage.getItem('aiao-local-profile-v1')}`)
    )
  ).toBe('2');
  const originalProfile = await profile(page);
  const backup = await downloadBackup(page);
  expect(backupText(backup)).not.toContain(key);
  const reloaded = page.waitForEvent('load');
  await importBackup(page, backup);
  await reloaded;
  await expect.poll(() => profile(page)).not.toBe(originalProfile);
  await page.goto('/library');
  await expect(card.getByAltText('本机生成作品')).toBeVisible();
  await verifyImageDownload(page, card, jpeg);
  expect(calls).toBe(1);
  expect(reads).toBe(1);
});
test('未知结果刷新后仍锁定，不会自动重复提交或切换代理；只有本人登录后才能解除', async ({ page }) => {
  let calls = 0;
  await taskFixture(page, () => {
    calls++;
    return { failure: 'network failed' };
  });
  await platformAccount(page);
  await prompt(page);
  await page.getByRole('button', { name: '✧ 生成图片' }).click();
  await expect(page.getByRole('heading', { name: '请核对平台任务' })).toBeVisible();
  await page.reload();
  await expect(page.getByRole('heading', { name: '请核对平台任务' })).toBeVisible();
  await expect(page.getByRole('button', { name: '请先核对原请求' })).toBeDisabled();
  await page.goto('/providers');
  await expect(page.locator('#provider-key, #provider-base')).toHaveCount(0);
  expect(calls).toBe(1);
  // 没登录的人不能替本人解除，但仍能导出备份；导入要先核对
  const unlock = page.getByRole('button', { name: '已核对，解除本机锁定' });
  await expect(unlock).toBeEnabled();
  await page.getByRole('button', { name: '我的账号', exact: true }).click();
  await page.getByRole('button', { name: '退出账号', exact: true }).click();
  await expect(page.getByRole('button', { name: '登录账号', exact: true })).toBeVisible();
  await page.getByRole('button', { name: '关闭账号窗口' }).click();
  await expect(unlock).toBeDisabled();
  await expect(unlock).toHaveAccessibleDescription('请用提交这个任务的账号登录，再解除锁定。登录方式：邮箱和密码。');
  const backup = JSON.parse(backupText(await downloadBackup(page))) as { tasks: unknown[] };
  expect(backup.tasks).toEqual([]);
  await expect(page.locator('input[type=file]')).toBeDisabled();
  await page.goto('/images');
  await expect(unlock).toBeDisabled();
  await page.getByRole('button', { name: '登录账号', exact: true }).click();
  await page.getByLabel('邮箱', { exact: true }).fill('generation@example.test');
  await page.getByLabel('密码', { exact: true }).fill('generation-fixture-password');
  await page.getByRole('button', { name: '登录', exact: true }).click();
  await expect(page.getByRole('heading', { name: '已登录', exact: true })).toBeVisible();
  await page.getByRole('button', { name: '关闭账号窗口' }).click();
  page.once('dialog', d => d.accept());
  await unlock.click();
  await prompt(page, '解除锁定后的新提示词');
  await expect(page.getByRole('button', { name: '✧ 生成图片' })).toBeEnabled();
});
test('代理生成中刷新页面，回来后接着取回并保存结果，任务只创建一次', async ({ page }) => {
  const png = await pngFixture();
  const seen = { created: 0, abandoned: 0, deleted: 0, polls: 0 };
  let task = { id: '', token: '' },
    ready = false;
  const view = () => ({
    status: ready ? 'received' : 'dispatched',
    upstreamStatus: ready ? 200 : null,
    updatedAt: new Date().toISOString()
  });
  await page.route('**/api/relay/tasks/**', async (route: Route) => {
    const request = route.request();
    const [, id, action = ''] = /\/api\/relay\/tasks\/([^/?]+)(\/\w+)?/.exec(new URL(request.url()).pathname) ?? [];
    const headers = request.headers();
    if (request.method() === 'PUT') {
      seen.created++;
      task = { id, token: headers['x-relay-task-token'] };
      expect(headers['authorization']).toMatch(/^Bearer [A-Za-z0-9_.-]+$/);
      expect(headers['x-provider-base']).toBeUndefined();
      expect(request.postDataJSON().model).toBe('standard');
      expect(task.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
      return route.fulfill({ status: 202, json: view() });
    }
    // After a reload the page holds no Key; the stored token alone reaches the task.
    expect([id, headers['x-relay-task-token'], headers['authorization']]).toEqual([task.id, task.token, undefined]);
    if (request.method() === 'DELETE') {
      seen.deleted++;
      return route.fulfill({ status: 204 });
    }
    if (action === '/abandon') {
      seen.abandoned++;
      return route.fulfill({ status: 404, json: { error: 'Task not found' } });
    }
    if (action === '/confirm') return route.fulfill({ json: view() });
    if (action === '/result')
      return route.fulfill({
        contentType: 'application/octet-stream',
        body: await sealRelayAnswer(task, { data: [{ b64_json: png.toString('base64') }] })
      });
    seen.polls++;
    await new Promise(resolve => setTimeout(resolve, 200));
    return route.fulfill({ json: view() });
  });
  await platformAccount(page);
  await prompt(page);
  await page.getByRole('button', { name: '✧ 生成图片' }).click();
  await expect(page.getByText('平台正在生成，可以刷新或关闭页面。')).toBeVisible();
  await expect.poll(() => seen.polls).toBeGreaterThan(0);
  await page.reload();
  await expect(page.getByText('平台正在生成，可以刷新或关闭页面。')).toBeVisible();
  await expect(page.getByRole('heading', { name: '请核对平台任务' })).toHaveCount(0);
  ready = true;
  await expect(page.getByText('已保存到本机', { exact: true })).toBeVisible();
  await expect(page.getByAltText('本次生成的图片')).toBeVisible();
  await expect.poll(() => seen.deleted).toBe(1);
  expect([seen.created, seen.abandoned]).toEqual([1, 0]);
  await page.goto('/library');
  await expect(page.getByAltText('本机生成作品')).toBeVisible();
});
test('接单回执不明时刷新：本站没有收到就解除锁定，原请求以后也不会发出', async ({ page }) => {
  const ids = new Set<string>();
  let abandoned = 0;
  await page.route('**/api/relay/tasks/**', (route: Route) => {
    const request = route.request();
    if (request.method() === 'PUT') {
      ids.add(new URL(request.url()).pathname);
      return route.abort('failed');
    }
    if (request.url().endsWith('/abandon')) abandoned++;
    return route.fulfill({ status: 404, json: { error: 'Task not found' } });
  });
  await platformAccount(page);
  await prompt(page);
  await page.getByRole('button', { name: '✧ 生成图片' }).click();
  // 接单应答丢失时只重试同一任务；刷新后用原设备令牌封存未接单标识。
  await expect.poll(() => ids.size, { timeout: 10000 }).toBe(1);
  await page.waitForTimeout(1500);
  expect(ids.size).toBe(1);
  await page.reload();
  await expect(page.getByRole('heading', { name: '这次图片没有生成成功' })).toBeVisible();
  await expect(page.getByText('请求尚未接单，原标识已封存；本次未扣积分，可以重新生成。')).toBeVisible();
  expect(abandoned).toBe(1);
  await prompt(page, '解除锁定后的新提示词');
  await expect(page.getByRole('button', { name: '✧ 生成图片' })).toBeEnabled();
});
test('首次缓存后四条页面离线可打开，设置和草稿仍可读', async ({ page, context }) => {
  await platformAccount(page);
  await prompt(page, '离线也能继续的创作');
  await page.evaluate(async () => {
    await navigator.serviceWorker.ready;
  });
  await expect.poll(() => page.evaluate(() => Boolean(navigator.serviceWorker.controller))).toBe(true);
  await context.setOffline(true);
  for (const path of ['/providers', '/images', '/library', '/']) {
    await page.goto(path);
    if (path === '/providers') await expect(page.getByRole('heading', { name: '平台生图与积分' })).toBeVisible();
    if (path === '/images') await expect(page.locator('[contenteditable="true"]')).toContainText('离线也能继续的创作');
    await expect(page.getByRole('link', { name: 'Aiao Images 首页' })).toBeVisible();
  }
});
test('从创作页首次安装后，离线冷开首页仍可解码六张参考图', async ({ page, context }) => {
  await page.goto('/images');
  await page.evaluate(async () => {
    await navigator.serviceWorker.ready;
  });
  await expect.poll(() => page.evaluate(() => Boolean(navigator.serviceWorker.controller))).toBe(true);
  // 没打开过首页，目录也已经在创作页读到并存下。
  await expect.poll(() => page.evaluate(key => localStorage.getItem(key), templateCatalogStorageKey)).not.toBeNull();
  await context.setOffline(true);
  // 被用例接管的请求不受断网影响，这里让目录接口也读不到。
  await routeTemplates(context, route => route.abort('internetdisconnected'));
  const offline = await context.newPage();
  await page.close();
  const response = await offline.goto('/');
  expect(response?.fromServiceWorker()).toBe(true);
  const referenceIds = ['coffee', 'ceramic', 'map', 'illustration', 'vr', 'portrait'];
  for (const id of referenceIds) {
    const image = offline.locator(`.feed-card img[src="/image-examples/${id}.jpg"]`);
    await image.scrollIntoViewIfNeeded();
    await expect(image).toBeVisible();
    await expect
      .poll(() => image.evaluate((element: HTMLImageElement) => element.complete && element.naturalWidth > 0))
      .toBe(true);
  }
  await expect(offline.getByText('示例图暂时无法加载，可继续查看提示词')).toHaveCount(0);
  await expect(offline.getByText('在线灵感暂时读不到，显示的是上次加载的内容。')).toBeVisible();
});
test('移动端首页、供应商页和创作页不产生横向溢出', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await platformAccount(page);
  await prompt(page);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.goto('/providers');
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.goto('/');
  await expect(page.locator('.feed-column')).toHaveCount(2);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});

test('手机宽度的首页是图片卡片和一行快捷输入，点开能看到整张图，Esc 关闭回到卡片', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/');
  await expect(page.getByRole('textbox', { name: '描述你想要的图片' })).toBeVisible();
  await expect(page.locator('.feed-card')).toHaveCount(12);
  await expect(page.locator('[contenteditable=true]')).toHaveCount(0);
  await expect(page.getByRole('button', { name: '✧ 生成图片' })).toHaveCount(0);
  const card = page.getByRole('button', { name: '查看把一杯咖啡，拍成一张好海报', exact: true });
  await card.click();
  const dialog = page.getByRole('dialog', { name: '把一杯咖啡，拍成一张好海报' });
  const image = dialog.locator('.media-stage img');
  await expect(image).toBeInViewport({ ratio: 1 });
  expect(await image.evaluate((element: HTMLImageElement) => element.naturalWidth > 0)).toBe(true);
  expect(await image.evaluate(element => getComputedStyle(element).objectFit)).toBe('contain');
  expect(await dialog.evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true);
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await expect(card).toBeFocused();
});

const near = (actual: number, expected: number) => expect(Math.abs(actual - expected)).toBeLessThanOrEqual(1);

test('超宽屏首页：瀑布流按列数上限铺满主区，更宽的窗口里内容居中，页面不横向溢出', async ({ page }) => {
  await page.setViewportSize({ width: 3440, height: 1440 });
  await page.goto('/');
  await expect(page.locator('.feed-card')).toHaveCount(12);
  // 3440 宽：主区内容宽 3168 小于默认上限 3200，内容铺满主区，右侧没有空带；列数封顶在 8，卡片放大。
  await expect(page.locator('.feed-column')).toHaveCount(8);
  let box = await contentBox(page);
  near(box.left, box.sidebar + 32);
  near(box.right, 3440 - 32);
  const feed = await page.locator('.feed').evaluate(node => {
    const { left, right } = node.getBoundingClientRect();
    return { left, right };
  });
  near(feed.left, box.left);
  near(feed.right, box.right);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  // 5120 宽：内容限在 3200 宽并居中，两侧留白相等；列数仍是 8。
  await page.setViewportSize({ width: 5120, height: 1440 });
  await expect(page.locator('.feed-column')).toHaveCount(8);
  box = await contentBox(page);
  near(box.width, 3200);
  near(box.left - box.sidebar, 5120 - box.right);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  // 1440 宽：与此前一样 5 列，内容区只受窗口限制。
  await page.setViewportSize({ width: 1440, height: 900 });
  await expect(page.locator('.feed-column')).toHaveCount(5);
  box = await contentBox(page);
  near(box.left, box.sidebar + 32);
  near(box.right, 1440 - 32);
});

test('设置里的「显示」：页面宽度、卡片大小、对齐立即生效，刷新后保留，恢复默认回到出厂排版', async ({ page }) => {
  await page.setViewportSize({ width: 3440, height: 1440 });
  await page.goto('/providers#display');
  const tab = page.getByRole('tab', { name: '显示', exact: true });
  await expect(tab).toHaveAttribute('aria-selected', 'true');
  const panel = page.getByRole('tabpanel', { name: '显示' });
  const root = page.locator('app-root');
  const radio = (name: RegExp) => panel.getByRole('radio', { name });
  await expect(radio(/^超宽/)).toBeChecked();
  await expect(radio(/^中/)).toBeChecked();
  await expect(radio(/^居中/)).toBeChecked();
  await expect(panel.getByRole('button', { name: '恢复默认' })).toBeDisabled();
  // 紧凑居中：内容区 1200 宽，两侧留白相等。
  await radio(/^紧凑/).check();
  await expect(root).toHaveAttribute('data-page-width', 'compact');
  let box = await contentBox(page);
  near(box.width, 1200);
  near(box.left - box.sidebar, 3440 - box.right);
  // 靠左：内容区紧贴导航，仍是 1200 宽。
  await radio(/^靠左/).check();
  await expect(root).toHaveAttribute('data-align', 'start');
  box = await contentBox(page);
  near(box.left, box.sidebar + 32);
  near(box.width, 1200);
  // 刷新后选择仍在，页面直接按它排版。
  await page.reload();
  await expect(radio(/^紧凑/)).toBeChecked();
  await expect(radio(/^靠左/)).toBeChecked();
  box = await contentBox(page);
  near(box.left, box.sidebar + 32);
  near(box.width, 1200);
  // 卡片大小：「特大」在 3440 宽的首页最多 4 列。
  await radio(/^铺满窗口/).check();
  await radio(/^特大/).check();
  await page.goto('/');
  await expect(page.locator('.feed-column')).toHaveCount(4);
  box = await contentBox(page);
  near(box.right, 3440 - 32);
  // 恢复默认：属性、存储和选项都回到出厂值。
  await page.goto('/providers#display');
  await panel.getByRole('button', { name: '恢复默认' }).click();
  await expect(root).toHaveAttribute('data-page-width', 'ultra');
  await expect(root).toHaveAttribute('data-align', 'center');
  await expect(radio(/^中/)).toBeChecked();
  await expect(panel.getByRole('button', { name: '恢复默认' })).toBeDisabled();
  expect(await page.evaluate(() => localStorage.getItem('aiao-media-display-v1'))).toBeNull();
  // 手机宽度：分区不横向溢出，每个选项都有足够大的触点。
  await page.setViewportSize({ width: 390, height: 844 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  const heights = await panel
    .locator('.choice')
    .evaluateAll(nodes => nodes.map(node => node.getBoundingClientRect().height));
  expect(heights).toHaveLength(11);
  expect(Math.min(...heights)).toBeGreaterThanOrEqual(44);
});

test('另一个标签页改了显示偏好，已打开的页面立即跟着变', async ({ page, context }) => {
  await page.goto('/');
  await expect(page.locator('app-root')).toHaveAttribute('data-page-width', 'ultra');
  const other = await context.newPage();
  await other.goto('/providers#display');
  await other.getByRole('radio', { name: /^紧凑/ }).check();
  await expect(page.locator('app-root')).toHaveAttribute('data-page-width', 'compact');
  await other.getByRole('button', { name: '恢复默认' }).click();
  await expect(page.locator('app-root')).toHaveAttribute('data-page-width', 'ultra');
});

test('连续导入保留各工作区，原图与草稿可离线读取并从界面切回', async ({ page, context }) => {
  const png = await sharp({
    create: { width: 64, height: 64, channels: 3, background: '#8a9c62' }
  })
    .png()
    .toBuffer();
  await taskFixture(page, () => ({ json: { data: [{ b64_json: png.toString('base64') }] } }));
  await platformAccount(page);
  await prompt(page, '备份中的原始提示词');
  await page.getByRole('button', { name: '✧ 生成图片' }).click();
  await expect(page.getByText('已保存到本机', { exact: true })).toBeVisible();
  await page.getByRole('link', { name: '设置', exact: true }).click();
  await page.getByRole('tab', { name: '本机数据', exact: true }).click();
  const downloadEvent = page.waitForEvent('download');
  await page.getByRole('button', { name: '导出本机备份' }).click();
  const downloaded = await downloadEvent;
  const { readFile } = await import('node:fs/promises');
  const contents = await readFile((await downloaded.path()) as string);
  expect(downloaded.suggestedFilename()).toMatch(/\.zip$/);
  expect(backupText(contents)).not.toContain(key);
  const backup = JSON.parse(backupText(contents));
  const entries = unzipSync(contents);
  expect(backup.version).toBe(2);
  expect(backup.images).toHaveLength(1);
  expect(Object.keys(entries).sort()).toEqual(['backup.json', backup.images[0].path].sort());
  expect(backup.images[0].path).toMatch(/^images\/[\da-f-]+\.png$/);
  expect(backup.images[0]).not.toHaveProperty('base64');
  expect(Buffer.from(entries[backup.images[0].path])).toEqual(png);
  const originalId = await page.evaluate(() => localStorage.getItem('aiao-local-profile-v1'));
  await prompt(page, '原工作区未导出的草稿');
  await page.goto('/providers#data');
  await expect(page.locator('input[type=file]')).toBeEnabled();
  const reloaded = page.waitForEvent('load');
  page.once('dialog', dialog => dialog.accept());
  await page.locator('input[type=file]').setInputFiles({
    name: 'backup.zip',
    mimeType: 'application/zip',
    buffer: contents
  });
  await reloaded;
  await expect.poll(() => page.evaluate(() => localStorage.getItem('aiao-local-profile-v1'))).not.toBe(originalId);
  const firstImportedId = await profile(page);
  await expect(page.getByText('备份已导入当前工作区。原工作区已保留，可在下方切回。')).toBeVisible();
  await page.getByRole('tab', { name: '平台生图', exact: true }).click();
  await expect(page.getByRole('heading', { name: '平台生图与积分' })).toBeVisible();
  await expect(page.locator('#provider-key, #provider-base')).toHaveCount(0);
  await expect.poll(() => page.evaluate(() => Boolean(navigator.serviceWorker.controller))).toBe(true);
  await context.setOffline(true);
  await page.goto('/library');
  await expect(page.getByAltText('本机生成作品')).toBeVisible();
  await page.goto('/images');
  await expect(page.locator('[contenteditable="true"]')).toContainText('备份中的原始提示词');
  await page.goto('/providers#data');
  const importedAgain = page.waitForEvent('load');
  await importBackup(page, contents);
  await importedAgain;
  await expect.poll(() => profile(page)).not.toBe(firstImportedId);
  expect(await profile(page)).not.toBe(originalId);
  await expect(page.getByRole('button', { name: '返回工作区：导入前工作区', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: '返回工作区：backup.zip', exact: true })).toBeVisible();
  page.once('dialog', dialog => dialog.accept());
  await Promise.all([
    page.waitForEvent('load'),
    page.getByRole('button', { name: '返回工作区：导入前工作区', exact: true }).click()
  ]);
  await expect.poll(() => profile(page)).toBe(originalId);
  await page.goto('/images');
  await expect(page.locator('[contenteditable="true"]')).toContainText('原工作区未导出的草稿');
  await page.goto('/providers');
  await expect(page.locator('#provider-key, #provider-base')).toHaveCount(0);
  await page.goto('/providers#data');
  const firstCopy = page.locator('.provider-actions').filter({ hasText: firstImportedId!.slice(-8) });
  page.once('dialog', dialog => dialog.accept());
  await Promise.all([
    page.waitForEvent('load'),
    firstCopy.getByRole('button', { name: '返回工作区：backup.zip', exact: true }).click()
  ]);
  await expect.poll(() => profile(page)).toBe(firstImportedId);
  await page.goto('/images');
  await expect(page.locator('[contenteditable="true"]')).toContainText('备份中的原始提示词');
});

test('损坏的备份不会改变当前工作区或清除现有设置', async ({ page }) => {
  await platformAccount(page);
  const original = await page.evaluate(() => localStorage.getItem('aiao-local-profile-v1'));
  await page.getByRole('tab', { name: '本机数据', exact: true }).click();
  await page.locator('input[type=file]').setInputFiles({
    name: 'broken.json',
    mimeType: 'application/json',
    buffer: Buffer.from('{"format":"aiao-local-backup","version":999}')
  });
  await expect(page.getByText('不支持的备份格式或版本。')).toBeVisible();
  expect(await page.evaluate(() => localStorage.getItem('aiao-local-profile-v1'))).toBe(original);
  await page.getByRole('tab', { name: '平台生图', exact: true }).click();
  await expect(page.getByRole('heading', { name: '平台生图与积分' })).toBeVisible();
});

test('三个画幅均能保存原图，每次用户操作只产生一个请求', async ({ page }) => {
  await platformAccount(page);
  await prompt(page);
  const sizes: string[] = [];
  await taskFixture(page, async request => {
    const body = request.postDataJSON();
    sizes.push(body.size);
    const landscape = body.size === '1536x1024',
      portrait = body.size === '1024x1536';
    const png = await sharp({
      create: {
        width: landscape ? 96 : 64,
        height: portrait ? 96 : 64,
        channels: 3,
        background: '#8a9c62'
      }
    })
      .png()
      .toBuffer();
    return {
      json: { data: [{ b64_json: png.toString('base64') }] }
    };
  });
  for (const [index, label] of ['1:1', '3:2', '2:3'].entries()) {
    await setParameters(page, panel => panel.getByRole('button', { name: label, exact: true }).click());
    await page.getByRole('button', { name: '✧ 生成图片' }).click();
    await expect.poll(() => sizes.length).toBe(index + 1);
    await expect(page.getByText('已保存到本机', { exact: true })).toBeVisible();
  }
  expect(sizes).toEqual(['1024x1024', '1536x1024', '1024x1536']);
  await page.getByRole('link', { name: '我的图片', exact: true }).click();
  await expect(page.getByAltText('本机生成作品')).toHaveCount(3);
});

test('两标签页并发点击不会重复付费请求', async ({ page, context }) => {
  const png = await sharp({
    create: { width: 64, height: 64, channels: 3, background: '#8a9c62' }
  })
    .png()
    .toBuffer();
  let release: () => void = () => undefined;
  const hold = new Promise<void>(resolve => {
    release = resolve;
  });
  let calls = 0;
  await taskFixture(context, async () => {
    calls++;
    await hold;
    return {
      json: { data: [{ b64_json: png.toString('base64') }] }
    };
  });
  await platformAccount(page);
  await prompt(page);
  const other = await context.newPage();
  await other.goto('/images');
  await expect(other.getByRole('button', { name: '✧ 生成图片' })).toBeEnabled();
  await Promise.all([
    page.getByRole('button', { name: '✧ 生成图片' }).click(),
    other.getByRole('button', { name: '✧ 生成图片' }).click()
  ]);
  await expect.poll(() => calls).toBe(1);
  release();
  await expect
    .poll(
      async () =>
        (await page
          .getByRole('region', { name: '生成结果', exact: true })
          .getByRole('link', { name: '下载图片' })
          .count()) +
        (await other
          .getByRole('region', { name: '生成结果', exact: true })
          .getByRole('link', { name: '下载图片' })
          .count())
    )
    .toBe(1);
  await expect
    .poll(
      async () =>
        (await page.getByText('已保存到本机', { exact: true }).count()) > 0 ||
        (await other.getByText('已保存到本机', { exact: true }).count()) > 0,
      { timeout: 10000 }
    )
    .toBe(true);
  await page.goto('/library');
  await expect(page.getByAltText('本机生成作品')).toHaveCount(1);
  expect(calls).toBe(1);
});

// 测试账号没有远端工作区。等本机工作区选定、草稿可写后再开始编辑。
async function waitForLocalWorkspace(page: Page) {
  await page.getByRole('button', { name: '我的账号', exact: true }).click();
  await page.getByRole('button', { name: '启用同步', exact: true, disabled: false }).waitFor();
  await page.getByRole('button', { name: '关闭账号窗口' }).click();
}

async function verifySaveRetry(page: Page) {
  const png = await sharp({
    create: { width: 64, height: 64, channels: 3, background: '#8a9c62' }
  })
    .png()
    .toBuffer();
  let calls = 0;
  await taskFixture(page, () => {
    calls++;
    return {
      json: { data: [{ b64_json: png.toString('base64') }] }
    };
  });
  await platformAccount(page);
  await waitForLocalWorkspace(page);
  await prompt(page);
  await page.evaluate(() => {
    const prototype = FileSystemDirectoryHandle.prototype;
    const original = prototype.getFileHandle;
    Object.defineProperty(window, '__restoreOpfs', {
      value: () => {
        prototype.getFileHandle = original;
      },
      configurable: true
    });
    prototype.getFileHandle = async () => {
      throw new DOMException('fixture quota', 'QuotaExceededError');
    };
  });
  await page.getByRole('button', { name: '✧ 生成图片' }).click();
  const result = page.getByRole('region', { name: '生成结果' });
  await expect(result.getByText('图片已生成，本机保存失败。请先下载，再释放空间并重试保存。')).toBeVisible();
  await expect(result.getByRole('link', { name: '下载图片' })).toBeVisible();
  await page.evaluate(() => {
    (window as unknown as { __restoreOpfs: () => void }).__restoreOpfs();
  });
  await page.getByRole('button', { name: '重试保存' }).click();
  await expect(page.getByText('已保存到本机', { exact: true })).toBeVisible();
  expect(calls).toBe(1);
}

test('本机写入失败时保留可下载结果，重试保存不再生成', async ({ page }) => {
  await verifySaveRetry(page);
});

test.describe('移动触控隔离验收', () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

  test('存储被拒绝后保留结果与下载入口，重试不重复生成', async ({ page }) => {
    await verifySaveRetry(page);
  });

  test('浏览器拒绝下载时不宣称成功，恢复后可重试原图和 ZIP 备份', async ({ page, context }, testInfo) => {
    const png = await pngFixture();
    const text = '雾中的山林';
    let requests = 0;
    await taskFixture(page, () => {
      requests++;
      return { json: { data: [{ b64_json: png.toString('base64') }] } };
    });
    await platformAccount(page);
    await waitForLocalWorkspace(page);
    await prompt(page, text);
    await page.getByRole('button', { name: '✧ 生成图片' }).tap();
    await expect(page.getByText('已保存到本机', { exact: true })).toBeVisible();

    // 只修改本用例的独立浏览器上下文。下载被拒绝时，网页本身收不到操作系统的保存回执。
    const session = await context.newCDPSession(page);
    const {
      targetInfo: { browserContextId }
    } = await session.send('Target.getTargetInfo');
    if (!browserContextId) throw new Error('缺少隔离的浏览器上下文。');
    const downloadPath = testInfo.outputPath('downloads');
    await mkdir(downloadPath, { recursive: true });
    const download = async (control: Locator, behavior: 'deny' | 'allow') => {
      await session.send('Browser.setDownloadBehavior', {
        behavior,
        browserContextId,
        downloadPath,
        eventsEnabled: true
      });
      const [file] = await Promise.all([page.waitForEvent('download'), control.tap()]);
      expect(await file.failure()).toBe(behavior === 'deny' ? 'canceled' : null);
      return file.suggestedFilename();
    };
    const image = page.getByRole('region', { name: '生成结果' }).getByRole('link', { name: '下载图片' });
    await download(image, 'deny');
    expect(await readdir(downloadPath)).toEqual([]);
    await expect.soft(page.locator('#toast')).toContainText('下载记录');
    const original = await download(image, 'allow');
    expect(await readFile(testInfo.outputPath('downloads', original))).toEqual(png);

    await page.goto('/providers#data');
    const backup = page.getByRole('button', { name: '导出本机备份' });
    await download(backup, 'deny');
    expect(await readdir(downloadPath)).toEqual([original]);
    const notice = page.getByRole('status').filter({ hasText: 'ZIP 备份' });
    await expect(notice).not.toContainText('已导出');
    await expect(notice).toContainText('下载记录');
    const archive = await download(backup, 'allow');
    const bytes = await readFile(testInfo.outputPath('downloads', archive));
    const manifest = JSON.parse(backupText(bytes));
    expect(JSON.stringify(manifest.draft)).toContain(text);
    expect(manifest.images).toHaveLength(1);
    expect(Buffer.from(unzipSync(bytes)[manifest.images[0].path])).toEqual(png);
    expect(requests).toBe(1);
  });

  test('正文组字跨自动保存，紧接粘贴可单独撤销，恢复后按预览生成一次', async ({ page, context }) => {
    const png = await pngFixture();
    const prompts: string[] = [];
    await taskFixture(page, request => {
      prompts.push(request.postDataJSON().prompt);
      return { json: { data: [{ b64_json: png.toString('base64') }] } };
    });
    await platformAccount(page);
    await waitForLocalWorkspace(page);
    await page.getByRole('link', { name: '生成图片', exact: true }).tap();
    const editor = page.getByRole('textbox', { name: '创意描述', exact: true });
    const saved = page.locator('.draft-status');
    await expect(saved).toHaveText('输入会自动保存到本机');
    await editor.tap();
    const session = await context.newCDPSession(page);
    const candidate = 'shangu';
    await session.send('Input.imeSetComposition', {
      text: candidate,
      selectionStart: candidate.length,
      selectionEnd: candidate.length
    });
    await expect(editor).toHaveText(candidate);
    await expect(saved).toHaveText('输入已保存到本机');
    await expect(editor).toBeFocused();
    await session.send('Input.insertText', { text: '山谷' });
    await expect(editor).toHaveText('山谷');
    await expect(editor).toBeFocused();
    // 不触碰主机剪贴板，交给编辑器处理浏览器粘贴事件中的纯文本。
    await editor.evaluate(element => {
      const clipboardData = new DataTransfer();
      clipboardData.setData('text/plain', '，雾气弥漫');
      clipboardData.setData('text/html', '<b>忽略格式</b>');
      element.dispatchEvent(new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }));
    });
    const expected = '山谷，雾气弥漫';
    await expect(editor).toHaveText(expected);
    await expect(editor).toBeFocused();
    await page.getByRole('button', { name: '撤销', exact: true }).tap();
    await expect(editor).toHaveText('山谷');
    await page.getByRole('button', { name: '重做', exact: true }).tap();
    await expect(editor).toHaveText(expected);
    await expect(saved).toHaveText('输入已保存到本机');
    await page.reload();
    await expect(editor).toHaveText(expected);
    await page.getByRole('button', { name: '预览最终提示词' }).tap();
    await expect(page.getByLabel('最终提示词预览')).toHaveText(expected);
    await page.getByRole('button', { name: '✧ 生成图片' }).tap();
    await expect(page.getByText('已保存到本机', { exact: true })).toBeVisible();
    expect(prompts).toEqual([expected]);
  });

  test('中文组字后一次撤销和重做，生成参数、离线作品和下载字节一致', async ({ page, context }) => {
    const png = await pngFixture();
    const prompts: string[] = [];
    await taskFixture(page, request => {
      prompts.push(request.postDataJSON().prompt);
      return { json: { data: [{ b64_json: png.toString('base64') }] } };
    });
    await page.goto('/');
    await waitForLocalWorkspace(page);
    await page.getByRole('button', { name: '查看把一杯咖啡，拍成一张好海报', exact: true }).tap();
    await page.getByRole('button', { name: '用这个灵感创作' }).tap();
    const product = page.getByRole('textbox', { name: '模板参数：产品' });
    await product.tap();
    await product.evaluate((field: HTMLInputElement) => {
      field.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
      field.value = '桂花拿铁';
      field.dispatchEvent(new InputEvent('input', { bubbles: true, isComposing: true }));
      field.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: field.value }));
      field.dispatchEvent(new InputEvent('input', { bubbles: true }));
    });
    await expect(product).toBeFocused();
    await page.getByRole('button', { name: '撤销', exact: true }).tap();
    await expect(product).toHaveValue('手冲咖啡');
    await page.getByRole('button', { name: '重做', exact: true }).tap();
    await expect(product).toHaveValue('桂花拿铁');
    await expect(page.locator('.draft-status')).toHaveText('输入已保存到本机');
    await page.reload();
    // 编辑器会先挂载空文档，草稿恢复后才会有模板字段。
    await page
      .locator('.draft-status')
      .filter({ hasText: /输入会自动保存到本机|输入已保存到本机/ })
      .waitFor();
    await expect(product).toHaveValue('桂花拿铁');
    await page.getByRole('button', { name: '✧ 生成图片' }).tap();
    await expect(page.getByText('已保存到本机', { exact: true })).toBeVisible();
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain('桂花拿铁');
    await expect.poll(() => page.evaluate(() => Boolean(navigator.serviceWorker.controller))).toBe(true);
    await context.setOffline(true);
    await page.close();
    const reopened = await context.newPage();
    expect((await reopened.goto('/library'))?.fromServiceWorker()).toBe(true);
    const card = reopened.locator('.library-card').filter({ hasText: '桂花拿铁' });
    await expect(card.getByAltText('本机生成作品')).toBeVisible();
    await verifyImageDownload(reopened, card, png);
    expect(prompts).toHaveLength(1);
  });
});

test.describe('灵感只来自线上目录', () => {
  const cards = (page: Page) => page.locator('.feed-card');
  const cardOf = (page: Page, title: string) => page.getByRole('button', { name: `查看${title}`, exact: true });
  const [, withdrawn, kept] = fixtureTemplates;

  test('后台撤下的模板下次打开就消失；全部撤下时如实说明，刷新也不会回来', async ({ page }) => {
    let listed = fixtureTemplates;
    await routeTemplates(page, route => route.fulfill({ json: catalogBody(listed) }));
    await page.goto('/');
    await expect(cards(page)).toHaveCount(fixtureTemplates.length);
    await expect(cardOf(page, withdrawn.title)).toBeVisible();

    listed = fixtureTemplates.filter(template => template.id !== withdrawn.id);
    await page.reload();
    await expect(cards(page)).toHaveCount(fixtureTemplates.length - 1);
    await expect(cardOf(page, withdrawn.title)).toHaveCount(0);
    await expect(cardOf(page, kept.title)).toBeVisible();

    listed = [];
    for (let visit = 0; visit < 2; visit++) {
      await page.reload();
      await expect(page.getByText('现在没有上架的灵感。', { exact: true })).toBeVisible();
      await expect(cards(page)).toHaveCount(0);
    }
    await page.locator('.feed-section').getByRole('link', { name: '去生成图片', exact: true }).click();
    await expect(page).toHaveURL(/\/images$/);
  });

  test('读不到目录时先显示上次的内容，失败后才加说明，重试成功后说明消失', async ({ page }) => {
    await page.goto('/');
    await expect(cards(page)).toHaveCount(fixtureTemplates.length);

    let release = () => undefined as void;
    const held = new Promise<void>(resolve => (release = resolve));
    await routeTemplates(page, async route => {
      await held;
      await route.fulfill({ status: 503, json: { error: 'unavailable' } });
    });
    await page.reload();
    const note = page.getByText('在线灵感暂时读不到，显示的是上次加载的内容。', { exact: true });
    await expect(cards(page)).toHaveCount(fixtureTemplates.length);
    await expect(note).toHaveCount(0);
    release();
    await expect(note).toBeVisible();
    await expect(cards(page)).toHaveCount(fixtureTemplates.length);

    await routeTemplates(page, route => route.fulfill({ json: catalogBody(fixtureTemplates.slice(0, 3)) }));
    const retry = page.getByRole('button', { name: '重试', exact: true });
    await retry.focus();
    await page.keyboard.press('Enter');
    await expect(note).toHaveCount(0);
    await expect(cards(page)).toHaveCount(3);
    await expect(page.locator('#feed-title')).toBeFocused();
  });

  test('第一次打开就读不到目录：提示联网后再试，其他页面照常，恢复联网后自动加载', async ({ page, context }) => {
    let online = false;
    await routeTemplates(context, route =>
      online ? route.fulfill({ json: catalogBody() }) : route.abort('internetdisconnected')
    );
    await page.goto('/');
    await expect(page.getByText('灵感需要联网加载，请联网后再试。', { exact: true })).toBeVisible();
    await expect(cards(page)).toHaveCount(0);
    await expect(page.locator('.feed-toolbar')).toHaveCount(0);
    await platformAccount(page);
    await prompt(page, '没有灵感目录也能写的提示词');
    await expect(page.getByRole('button', { name: '✧ 生成图片' })).toBeEnabled();
    await page.goto('/library');
    await expect(page.getByRole('heading', { name: '我的图片', exact: true })).toBeVisible();

    await page.goto('/');
    await expect(page.getByText('灵感需要联网加载，请联网后再试。', { exact: true })).toBeVisible();
    await context.setOffline(true);
    online = true;
    await context.setOffline(false);
    await expect(cards(page)).toHaveCount(fixtureTemplates.length);
  });

  test('草稿来自已经撤下的模板：仍能打开、改参数和生成，本机存储只多出目录这一项', async ({ page }) => {
    const png = await pngFixture();
    const prompts: string[] = [];
    await taskFixture(page, request => {
      prompts.push(request.postDataJSON().prompt);
      return { json: { data: [{ b64_json: png.toString('base64') }] } };
    });
    // 旧版本把 coffee 打包在产物里，本机草稿记的就是这个标识。
    await routeTemplates(page, route =>
      route.fulfill({ json: catalogBody([{ ...parametrizedTemplate, id: 'coffee' }]) })
    );
    await page.goto('/');
    await cardOf(page, parametrizedTemplate.title).click();
    await page.getByRole('button', { name: '用这个灵感创作', exact: true }).click();
    const product = page.getByRole('textbox', { name: '模板参数：产品' });
    await product.fill('桂花拿铁');
    await expect(page.locator('.draft-status')).toHaveText('输入已保存到本机');
    // 模拟从旧版本升级：没有目录的缓存，线上也没有 coffee。
    await page.evaluate(key => localStorage.removeItem(key), templateCatalogStorageKey);
    const storage = () => page.evaluate(() => Object.fromEntries(Object.entries(localStorage)));
    const before = await storage();
    const online = fixtureTemplates.slice(1);
    await routeTemplates(page, route => route.fulfill({ json: catalogBody(online) }));

    for (let visit = 0; visit < 2; visit++) {
      await page.reload();
      await expect(product).toHaveValue('桂花拿铁');
      await expect
        .poll(async () => Object.keys(await storage()).filter(key => !(key in before)))
        .toEqual([templateCatalogStorageKey]);
      expect(await storage()).toMatchObject(before);
    }
    await page.getByRole('button', { name: '✧ 生成图片' }).click();
    await expect(page.getByText('已保存到本机', { exact: true })).toBeVisible();
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain('主体是桂花拿铁，');
    await page.getByRole('link', { name: '发现灵感', exact: true }).click();
    await expect(cards(page)).toHaveCount(online.length);
    await expect(cardOf(page, parametrizedTemplate.title)).toHaveCount(0);
  });
});
