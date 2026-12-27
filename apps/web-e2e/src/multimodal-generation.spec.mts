import { expect, test } from '@playwright/test';
import {
  asrWav,
  chooseAudio,
  defaultMediaAnswer,
  installMediaFixture,
  multimodalCatalog
} from './multimodal-fixture.ts';
import { holdAccountCheck } from './platform-fixture.ts';

for (const width of [1280, 390]) {
  test(`作品库音频标签避开播放器，${width}px 下可点击播放已保存的 WAV`, async ({ page }) => {
    await page.setViewportSize({ width, height: 850 });
    await installMediaFixture(page);
    await page.goto('/tts');
    await page.locator('#media-prompt').fill('播放按钮回归');
    await page.getByRole('button', { name: '生成媒体' }).click();
    await expect(page.getByRole('status').filter({ hasText: '已保存到本机' })).toBeVisible();
    await page.goto('/library');
    const card = page.getByRole('article').filter({ hasText: '播放按钮回归' });
    await card.getByRole('button', { name: '加载预览' }).click();
    const audio = card.getByLabel('播放音频：播放按钮回归');
    const player = (await audio.boundingBox())!;
    const tag = (await card.getByText('音频', { exact: true }).boundingBox())!;
    expect(tag.y + tag.height).toBeLessThanOrEqual(player.y);
    expect(player.x + player.width).toBeLessThanOrEqual(await card.evaluate(el => el.getBoundingClientRect().right));
    await audio.click({ position: { x: 24, y: player.height / 2 } });
    await expect.poll(() => audio.evaluate(el => (el as HTMLAudioElement).ended)).toBe(true);
  });
}

for (const [width, height] of [
  [1440, 900],
  [390, 844]
])
  test(`${width}×${height}：四个媒体页的表单和创作页一样宽、一样的样式，不滚动就能看到输入、参数和写着积分的按钮`, async ({
    page
  }) => {
    await page.setViewportSize({ width, height });
    await installMediaFixture(page);
    const look = () =>
      page.evaluate(() => {
        const pick = (selector: string, names: (keyof CSSStyleDeclaration)[]) => {
          const element = document.querySelector(selector)!;
          const style = getComputedStyle(element);
          return [element.getBoundingClientRect().width, ...names.map(name => style[name])];
        };
        return {
          form: pick('.composer', ['padding', 'borderRadius', 'backgroundColor', 'borderColor']),
          label: pick('.composer .field-label', ['fontSize', 'fontWeight', 'color']).slice(1),
          submit: pick('.composer .generate-button', ['height', 'fontSize', 'borderRadius']),
          bar: pick('.composer-submit', ['position'])
        };
      });
    await page.goto('/images');
    await expect(page.locator('.generate-button')).toHaveText('✧ 生成图片 · 3 积分');
    const image = await look();
    for (const [path, input, credits] of [
      ['/tts', '#media-prompt', 2],
      ['/asr', 'label.secondary[for="media-audio-file"]', 1],
      ['/music', '#media-prompt', 4],
      ['/video', '#media-prompt', 8]
    ] as const) {
      await page.goto(path);
      const submit = page.getByRole('button', { name: `✧ 生成媒体 · ${credits} 积分`, exact: true });
      await expect(submit).toBeVisible();
      await expect(page.getByText(/^可用积分/)).toBeVisible();
      expect(await look()).toEqual(image);
      for (const part of [page.locator(input), submit, ...(await page.locator('.media-form select').all())])
        await expect(part).toBeInViewport({ ratio: 1 });
      expect(
        await page.evaluate(() => [
          scrollY,
          document.documentElement.scrollWidth - document.documentElement.clientWidth
        ])
      ).toEqual([0, 0]);
      await page.screenshot({ path: test.info().outputPath(`${path.slice(1)}.png`) });
    }
  });

for (const [path, credits] of [
  ['/tts', 2],
  ['/asr', 1],
  ['/music', 4],
  ['/video', 8]
] as const)
  test(`${path} 提交后中途刷新：接着取回原来的任务，只提交一次、只扣一次`, async ({ page }) => {
    let release!: () => void;
    const pending = new Promise<void>(resolve => (release = resolve));
    const platform = await installMediaFixture(page, async request => {
      await pending;
      return defaultMediaAnswer(request);
    });
    await page.goto(path);
    const submit = page.getByRole('button', { name: /生成媒体|正在处理/ });
    if (path === '/asr') await chooseAudio(page, 'short.wav', asrWav(), page.getByText('short.wav', { exact: true }));
    else await page.locator('#media-prompt').fill('刷新前提交的');
    await submit.click();
    await expect.poll(() => platform.calls).toBe(1);
    await expect(submit).toHaveText('正在处理…');
    await expect(submit).toBeDisabled();
    expect(platform.account.reserved).toBe(credits);
    await page.reload();
    release();
    await expect(page.getByRole('status').filter({ hasText: '已保存到本机' }).first()).toBeVisible({ timeout: 20000 });
    await expect.poll(() => platform.account.balance).toBe(1000 - credits);
    expect([platform.calls, platform.confirmCalls, platform.account.reserved]).toEqual([1, 1, 0]);
  });

test('只开放配音时，其余三页写明没有开放，不显示填写和提交部分', async ({ page }) => {
  await installMediaFixture(page);
  await page.route('**/api/media/capabilities', route =>
    route.fulfill({
      json: {
        ...multimodalCatalog,
        capabilities: multimodalCatalog.capabilities.filter(item => item.operation === 'text-to-speech')
      }
    })
  );
  await page.goto('/tts');
  await expect(page.getByRole('button', { name: '✧ 生成媒体 · 2 积分', exact: true })).toBeVisible();
  for (const [path, label] of Object.entries({ '/asr': 'ASR 转写', '/music': '生成音乐', '/video': '生成视频' })) {
    await page.goto(path);
    await expect(page.getByRole('status').filter({ hasText: `平台还没有开放「${label}」` })).toBeVisible();
    await expect(page.locator('.media-form, .composer-submit')).toHaveCount(0);
  }
});

test('账号还在核对时先不能提交媒体任务，写的字留着，核对完就能提交', async ({ page }) => {
  await installMediaFixture(page);
  const check = await holdAccountCheck(page);
  await page.goto('/tts');
  await expect(page.getByText('创作自动保存在此设备', { exact: true })).toBeAttached();
  await check.start();
  const text = page.locator('#media-prompt');
  await text.fill('核对期间写的配音');
  const submit = page.getByRole('button', { name: '生成媒体' });
  await expect(submit).toBeVisible();
  await expect(submit).toBeDisabled();
  await expect(page.getByText('登录平台账号并取得积分后即可生成媒体。')).toHaveCount(0);
  await check.finish();
  await expect(submit).toBeEnabled();
  await expect(text).toHaveValue('核对期间写的配音');
});

test('账号还在核对时先不能选音频，核对完就能选，选好就能提交', async ({ page }) => {
  await installMediaFixture(page);
  const check = await holdAccountCheck(page);
  await page.goto('/asr');
  await expect(page.getByText('创作自动保存在此设备', { exact: true })).toBeAttached();
  await check.start();
  const input = page.locator('#media-audio-file');
  await expect(page.getByText('正在核对本机工作区，核对完就能提交。', { exact: true })).toBeVisible();
  await expect(input).toBeDisabled();
  await check.finish();
  await expect(input).toBeEnabled();
  await chooseAudio(page, 'short.wav', asrWav(), page.getByText('short.wav', { exact: true }));
  await expect(page.getByRole('button', { name: '生成媒体' })).toBeEnabled();
});

test('结果说不准的媒体任务只有本人登录后才能记录已核查，刷新以后也一样', async ({ page }) => {
  const platform = await installMediaFixture(page, () => ({ status: 500 }));
  await page.goto('/tts');
  await page.locator('#media-prompt').fill('说不准的配音');
  await page.getByRole('button', { name: '生成媒体' }).click();
  const review = page.getByRole('button', { name: '记录已核查', exact: true });
  await expect(review).toBeEnabled();
  await page.getByRole('button', { name: '我的账号', exact: true }).click();
  await page.getByRole('button', { name: '退出账号', exact: true }).click();
  await expect(page.getByRole('button', { name: '登录账号', exact: true })).toBeVisible();
  await page.getByRole('button', { name: '关闭账号窗口' }).click();
  await expect(review).toBeDisabled();
  await page.reload();
  await expect(review).toBeDisabled();
  await expect(review).toHaveAccessibleDescription('请用提交这个任务的账号登录，再记录核查。登录方式：邮箱和密码。');
  expect([platform.calls, platform.tasks.size]).toEqual([1, 1]);
  await page.getByRole('button', { name: '登录账号', exact: true }).click();
  await page.getByLabel('邮箱', { exact: true }).fill('generation@example.test');
  await page.getByLabel('密码', { exact: true }).fill('generation-fixture-password');
  await page.getByRole('button', { name: '登录', exact: true }).click();
  await expect(page.getByRole('heading', { name: '已登录', exact: true })).toBeVisible();
  await page.getByRole('button', { name: '关闭账号窗口' }).click();
  await review.click();
  await expect(page.getByText('已记录待核查结果，不会自动重新生成。', { exact: true })).toBeVisible();
  await expect(review).toHaveCount(0);
  await expect.poll(() => platform.tasks.size).toBe(0);
});

test.describe('aiao-media 图片工作台', () => {
  test('图片页只展示图片工作台，主导航可进入各自的媒体生成页', async ({ page }) => {
    await page.goto('/images');
    const nav = page.getByRole('navigation', { name: '主导航' });
    const panel = page.getByRole('region', { name: '多模态媒体生成' });
    await expect(nav).toBeVisible();
    await expect(panel).toHaveCount(0);
    for (const [path, label] of Object.entries({
      '/tts': 'TTS 配音',
      '/asr': 'ASR 转写',
      '/music': '生成音乐',
      '/video': '生成视频'
    })) {
      await nav.getByRole('link', { name: label, exact: true }).click();
      await expect(page).toHaveURL(path);
      await expect(panel.getByRole('heading', { name: label, exact: true })).toBeVisible();
    }
  });
});
