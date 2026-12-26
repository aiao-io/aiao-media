import { expect, test } from '@playwright/test';
import { asrWav, chooseAudio, installMediaFixture } from './multimodal-fixture.ts';
import { holdAccountCheck } from './platform-fixture.ts';

for (const width of [1280, 390]) {
  test(`作品库音频标签避开播放器，${width}px 下可点击播放已保存的 WAV`, async ({ page }) => {
    await page.setViewportSize({ width, height: 850 });
    await installMediaFixture(page);
    await page.goto('/tts');
    await page.locator('#media-prompt').fill('播放按钮回归');
    await page.getByRole('button', { name: '生成媒体', exact: true }).click();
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

test('账号还在核对时先不能提交媒体任务，写的字留着，核对完就能提交', async ({ page }) => {
  await installMediaFixture(page);
  const check = await holdAccountCheck(page);
  await page.goto('/tts');
  await expect(page.getByText('创作自动保存在此设备', { exact: true })).toBeAttached();
  await check.start();
  const text = page.locator('#media-prompt');
  await text.fill('核对期间写的配音');
  const submit = page.getByRole('button', { name: '生成媒体', exact: true });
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
  await expect(page.getByRole('button', { name: '生成媒体', exact: true })).toBeEnabled();
});

test('结果说不准的媒体任务只有本人登录后才能记录已核查，刷新以后也一样', async ({ page }) => {
  const platform = await installMediaFixture(page, () => ({ status: 500 }));
  await page.goto('/tts');
  await page.locator('#media-prompt').fill('说不准的配音');
  await page.getByRole('button', { name: '生成媒体', exact: true }).click();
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
