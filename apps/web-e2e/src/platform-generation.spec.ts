import type { PlatformModel } from '@aiao-media/api-contracts';
import { expect, test, type Page, type Request } from '@playwright/test';
import {
  backupText,
  chooseModel,
  downloadBackup,
  pngFixture,
  prompt,
  setParameters,
  verifyImageDownload
} from './local-first.helpers';
import { platformAccount, platformModel, setupPlatform, taskFixture } from './platform-fixture';
import { parametrizedTemplate } from './template-catalog.fixture.mts';

test.use({ serviceWorkers: 'block' });

test('常规 fixture 服务不读取真实账号套件留下的开发配置', async ({ request }) => {
  const response = await request.get('/api/installation');
  expect(response.ok()).toBe(true);
  const state = (await response.json()) as { initialized: boolean; auth: unknown };
  expect(state.initialized).toBe(true);
  expect(state.auth === null).toBe(true);
});

test('重复初始化平台 fixture 保留同一会话和账本状态', async ({ context }) => {
  const original = await setupPlatform(context);
  const issued =
    (JSON.parse(Buffer.from(original.token.split('.')[1], 'base64url').toString()) as { exp: number }).exp - 3600;
  original.balance = 40;
  await expect.poll(() => Math.floor(Date.now() / 1000)).toBeGreaterThan(issued);

  const repeated = await setupPlatform(context, { protocol: 'minimax' });

  expect(repeated.token === original.token).toBe(true);
  expect(repeated.balance).toBe(40);
});

test('未登录可以编辑草稿，生成引导平台登录，不出现 Key 配置', async ({ context, page }) => {
  await setupPlatform(context, { signedIn: false });
  const relay = await taskFixture(context, () => {
    throw new Error('未登录不应生成');
  });
  await page.goto('/images');
  await page.getByRole('textbox', { name: '创意描述' }).fill('未登录的本机草稿');
  await page.getByRole('button', { name: '登录后生成图片' }).click();
  await expect(page.getByRole('dialog', { name: '我的账号' }).getByRole('heading', { name: '登录账号' })).toBeVisible();
  expect(relay.calls).toBe(0);
  await expect(page.locator('#provider-key, #provider-base')).toHaveCount(0);
});

/** 能力各不相同的几个模型。第一个就是 fixture 会生成图片的那个。 */
const models: PlatformModel[] = [
  {
    ...platformModel,
    sizes: ['1024x1024', '1536x1024', '1024x1536', '1536x864', '864x1536'],
    qualities: ['low', 'medium', 'high'],
    complexities: ['low', 'medium', 'high'],
    counts: [1, 2, 4],
    supportsImageEditing: true
  },
  { id: 'plain', name: '名字特别长的朴素图片模型，写不下时要省略', credits: 5, protocol: 'minimax', counts: [1, 2] },
  {
    id: 'wide',
    name: '宽屏模型',
    credits: 8,
    protocol: 'gemini',
    imageOptions: [
      { aspectRatio: '1:1', resolution: '1K', outputSize: '1024x1024' },
      { aspectRatio: '16:9', resolution: '4K', outputSize: '4096x2304' }
    ],
    thinkingLevels: ['minimal', 'high']
  }
];
const summary = (page: Page) => page.locator('#image-parameters');
const generateButton = (page: Page) => page.locator('.generate-button');
/** 按请求的尺寸缩小了的图：画幅对不上的结果，页面不收。 */
const picture = async (request: Request) => {
  const [width, height] = (request.postDataJSON() as { size: string }).size.split('x').map(side => Number(side) / 16);
  return { json: { data: [{ b64_json: (await pngFixture(width, height)).toString('base64') }] } };
};

for (const [width, height] of [
  [1440, 900],
  [1024, 768],
  [390, 844]
])
  for (const [kind, catalog] of Object.entries({ 只有一个模型: undefined, 有几个模型: models }))
    for (const signedIn of [true, false])
      test(`${width}×${height}、${kind}、${signedIn ? '已登录' : '没登录'}：不滚动就能看到提示词、模型、参数和生成按钮，套用模板后也一样`, async ({
        context,
        page
      }) => {
        await page.setViewportSize({ width, height });
        await setupPlatform(context, { signedIn, models: catalog });
        const fits = async () => {
          for (const part of [
            page.getByRole('textbox', { name: '创意描述' }),
            page.locator('#selected-model'),
            summary(page),
            generateButton(page)
          ]) {
            await expect(part).toBeInViewport({ ratio: 1 });
            // 没有被固定在屏幕底部的部分盖住
            expect(
              await part.evaluate(node => {
                const box = node.getBoundingClientRect();
                const top = document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2);
                return node.contains(top);
              })
            ).toBe(true);
          }
          expect(
            await page.evaluate(() => [
              scrollY,
              document.documentElement.scrollWidth - document.documentElement.clientWidth
            ])
          ).toEqual([0, 0]);
        };
        await page.goto('/images');
        await expect(page.locator('#selected-model')).toHaveAttribute('data-value', platformModel.id);
        await expect(generateButton(page)).toHaveText(signedIn ? '✧ 生成图片 · 3 积分' : '登录后生成图片');
        if (signedIn) await expect(page.getByText(/可用积分 1000/)).toBeVisible();
        await fits();
        await page.screenshot({ path: test.info().outputPath('create.png') });
        await page.goto('/');
        await page.getByRole('button', { name: `查看${parametrizedTemplate.title}`, exact: true }).click();
        await page.getByRole('button', { name: '用这个灵感创作', exact: true }).click();
        await expect(page.locator('.template-chip')).toContainText(parametrizedTemplate.title);
        await expect(page.locator('#selected-model')).toHaveAttribute('data-value', platformModel.id);
        await expect(page.getByText('输入已保存到本机', { exact: true })).toBeVisible();
        await fits();
        await page.screenshot({ path: test.info().outputPath('template.png') });
      });

test('参数面板只列模型开放的选项，摘要跟着变；按 Esc、点空白处和点完成都能关上，焦点回到原来的按钮', async ({
  context,
  page
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await setupPlatform(context, { models });
  await page.goto('/images');
  const trigger = summary(page);
  const panel = page.getByRole('dialog', { name: '参数', exact: true });
  await expect(trigger).toHaveText('1:1 · 1024 × 1024 · 1 张');
  await trigger.click();
  await expect(panel.locator('.ratio')).toHaveText(['1:1', '3:2', '2:3', '16:9', '9:16']);
  // 1440×900 下五种宽高比、四个下拉框和「完成」都不用滚动
  await expect(panel.getByRole('button', { name: '完成', exact: true })).toBeInViewport({ ratio: 1 });
  await expect(panel.locator('select')).toHaveCount(4);
  await expect(panel.locator('#image-quality option')).toHaveText(['low', 'medium', 'high']);
  await expect(panel.locator('#image-complexity option')).toHaveText(['low', 'medium', 'high']);
  await expect(panel.locator('#image-count option')).toHaveText(['1 张', '2 张', '4 张']);
  await panel.getByRole('button', { name: '16:9', exact: true }).click();
  await panel.locator('#image-count').selectOption('4');
  await expect(trigger).toHaveText('16:9 · 1536 × 864 · 4 张');
  await expect(generateButton(page)).toHaveText('✧ 生成图片 · 12 积分');

  // 点过面板里的文字以后焦点不在面板里，Esc 照样能关
  await panel.getByText('宽高比', { exact: true }).click();
  await page.keyboard.press('Escape');
  await expect(panel).toHaveCount(0);
  await expect(trigger).toBeFocused();
  await trigger.click();
  await page.locator('.composer .field-label').first().click();
  await expect(panel).toHaveCount(0);
  await expect(trigger).toBeFocused();
  await setParameters(page, box => box.locator('#image-quality').selectOption('high'));
  await expect(trigger).toBeFocused();
  // 点的是输入框，光标就该在输入框里
  await trigger.click();
  await page.getByRole('textbox', { name: '创意描述' }).click();
  await expect(panel).toHaveCount(0);
  await expect(page.getByRole('textbox', { name: '创意描述' })).toBeFocused();
});

for (const [width, height] of [
  [1440, 900],
  [390, 844]
])
  test(`${width}×${height}：模型和参数面板整个在屏幕里，内容再多也能滚到最后一项`, async ({ context, page }) => {
    await page.setViewportSize({ width, height });
    await setupPlatform(context, {
      models: Array.from({ length: 20 }, (_, index) => ({ ...models[0], id: `m${index}`, name: `模型 ${index}` }))
    });
    await page.goto('/images');
    for (const [trigger, last] of [
      ['#image-parameters', '.form-panel > button'],
      ['#selected-model', '[data-model="m19"]']
    ]) {
      await page.locator(trigger).click();
      const panel = page.locator('.form-panel');
      await expect(panel).toBeVisible();
      const box = (await panel.boundingBox())!;
      expect(box.x).toBeGreaterThanOrEqual(0);
      expect(box.x + box.width).toBeLessThanOrEqual(width);
      await page.locator(last).scrollIntoViewIfNeeded();
      // 边缘落在半个像素上时不算整个可见
      await expect(page.locator(last)).toBeInViewport({ ratio: 0.98 });
      await page.locator(last).click();
      await expect(panel).toHaveCount(0);
    }
    await expect(page.locator('#selected-model')).toHaveAttribute('data-value', 'm19');
  });

test('模型卡片写明名称、积分和能力；换模型时支持的参数和参考图留着，不支持的说明换掉了', async ({ context, page }) => {
  await setupPlatform(context, { models });
  await page.goto('/images');
  await page.locator('#selected-model').click();
  await expect(page.locator('.model-card')).toHaveText([
    /平台测试模型\s*3 积分 \/ 张\s*支持参考图\s*最高 1536 × 1024\s*最多 4 张/,
    /名字特别长.*5 积分 \/ 张\s*最高 1536 × 1024\s*最多 2 张/,
    /宽屏模型\s*8 积分 \/ 张\s*最高 4K\s*最多 1 张/
  ]);
  await expect(page.locator('[data-model="standard"]')).toHaveAttribute('aria-pressed', 'true');
  await page.keyboard.press('Escape');
  await setParameters(page, async panel => {
    await panel.getByRole('button', { name: '2:3', exact: true }).click();
    await panel.locator('#image-quality').selectOption('high');
    await panel.locator('#image-count').selectOption('2');
  });
  await page
    .locator('#reference-image-upload')
    .setInputFiles({ name: '参考.png', mimeType: 'image/png', buffer: await pngFixture() });
  await expect(page.getByAltText('参考图片预览')).toBeVisible();
  await chooseModel(page, 'plain');
  await expect(summary(page)).toHaveText('2:3 · 1024 × 1536 · 2 张');
  await expect(generateButton(page)).toHaveText('✧ 生成图片 · 10 积分');
  await expect(page.locator('.composer-note')).toContainText('不支持原来选的质量');
  await expect(page.locator('.composer-note')).toContainText('不支持参考图，已移除');
  await expect(page.getByAltText('参考图片预览')).toHaveCount(0);
});

test('刷新、断网重开和重新联网后模型和参数都在；另一个标签页改了画幅，载入草稿后跟着变；备份里没有参数', async ({
  context,
  page
}) => {
  await setupPlatform(context, { models });
  await platformAccount(page);
  await prompt(page, '记住参数');
  await chooseModel(page, 'plain');
  await chooseModel(page, 'standard');
  await setParameters(page, async panel => {
    await panel.getByRole('button', { name: '16:9', exact: true }).click();
    await panel.locator('#image-quality').selectOption('high');
    await panel.locator('#image-complexity').selectOption('medium');
    await panel.locator('#image-count').selectOption('4');
  });
  const kept = async (target: Page) => {
    await expect(summary(target)).toHaveText('16:9 · 1536 × 864 · 4 张');
    await setParameters(target, async panel => {
      await expect(panel.locator('#image-quality')).toHaveValue('high');
      await expect(panel.locator('#image-complexity')).toHaveValue('medium');
    });
    await expect(target.locator('[contenteditable=true]')).toHaveText('记住参数');
  };
  await expect(page.getByText('输入已保存到本机', { exact: true })).toBeVisible();
  await page.reload();
  await kept(page);

  await context.route('**/api/models', route => route.abort('internetdisconnected'));
  await page.reload();
  await expect(page.locator('[contenteditable=true]')).toHaveText('记住参数');
  await expect(summary(page)).toHaveCount(0);
  await expect(page.locator('#selected-model')).toHaveText('暂无可用模型');
  await expect(page.locator('.composer-note')).toHaveText('平台模型暂不可用，请稍后刷新。');
  await context.unroute('**/api/models');
  await setupPlatform(context, { models });
  await page.getByRole('button', { name: '刷新模型', exact: true }).click();
  await kept(page);

  // 套用模板不改参数
  await page.goto('/');
  await page.getByRole('button', { name: `查看${parametrizedTemplate.title}`, exact: true }).click();
  page.once('dialog', dialog => dialog.accept());
  await page.getByRole('button', { name: '用这个灵感创作', exact: true }).click();
  await expect(page.locator('.template-chip')).toBeVisible();
  await expect(summary(page)).toHaveText('16:9 · 1536 × 864 · 4 张');
  await expect(page.getByText('输入已保存到本机', { exact: true })).toBeVisible();

  const backup = backupText(await downloadBackup(page));
  expect(backup).not.toContain('image-options-v1');
  expect(backup).not.toContain('platform-model-v1');
  expect(backup).not.toContain('complexity');

  await page.goto('/images');
  await expect(summary(page)).toHaveText('16:9 · 1536 × 864 · 4 张');
  const other = await context.newPage();
  await other.goto('/images');
  await expect(summary(other)).toHaveText('16:9 · 1536 × 864 · 4 张');
  await setParameters(other, panel => panel.getByRole('button', { name: '9:16', exact: true }).click());
  await expect(other.getByText('输入已保存到本机', { exact: true })).toBeVisible();
  await page.reload();
  await expect(summary(page)).toHaveText('9:16 · 864 × 1536 · 4 张');
  await other.close();
});

test('上次用的模型和选项不再开放时换成能用的并说明，提交的请求里没有目录以外的选项', async ({ context, page }) => {
  await setupPlatform(context, { models });
  await platformAccount(page);
  await prompt(page, '下架');
  await setParameters(page, async panel => {
    await panel.locator('#image-quality').selectOption('high');
    await panel.locator('#image-count').selectOption('4');
  });
  await chooseModel(page, 'wide');
  await chooseModel(page, 'standard');
  await setParameters(page, async panel => {
    await panel.locator('#image-quality').selectOption('high');
    await panel.locator('#image-count').selectOption('4');
  });
  await setupPlatform(context, { models: [{ ...models[0], qualities: ['medium'], counts: [1] }, models[1]] });
  await page.reload();
  await expect(page.locator('.composer-note')).toHaveText(/质量、张数.*换成默认值/);
  await expect(summary(page)).toHaveText('1:1 · 1024 × 1024 · 1 张');
  const bodies: unknown[] = [];
  const png = await pngFixture();
  await taskFixture(context, request => {
    bodies.push(request.postDataJSON());
    return { json: { data: [{ b64_json: png.toString('base64') }] } };
  });
  await generateButton(page).click();
  await expect(page.getByText('已保存到本机', { exact: true })).toBeVisible();
  expect(bodies).toEqual([expect.objectContaining({ model: 'standard', quality: 'medium', size: '1024x1024' })]);

  await setupPlatform(context, { models: [models[1]] });
  await page.reload();
  await expect(page.locator('.composer-note')).toContainText('上次用的模型已经不开放，换成了');
  await expect(page.locator('#selected-model')).toHaveAttribute('data-value', 'plain');
});

test('一次生成 4 张时可以准备下一次：改提示词、参数和参考图，再套用模板，4 张都按提交时的生成', async ({
  context,
  page
}) => {
  await setupPlatform(context, { models });
  const releases: (() => void)[] = [];
  const bodies: { prompt: string; size: string; quality: string }[] = [];
  const relay = await taskFixture(context, async request => {
    bodies.push(request.postDataJSON());
    await new Promise<void>(resolve => releases.push(resolve));
    return picture(request);
  });
  await platformAccount(page);
  await prompt(page, '第一次的提示词');
  await setParameters(page, async panel => {
    await panel.getByRole('button', { name: '3:2', exact: true }).click();
    await panel.locator('#image-quality').selectOption('high');
    await panel.locator('#image-count').selectOption('4');
  });
  await generateButton(page).click();
  await expect.poll(() => bodies.length).toBe(1);
  await expect(generateButton(page)).toBeDisabled();
  await expect(generateButton(page)).toHaveAccessibleDescription('这一次完成后才能再提交。现在改的内容用在下一次。');

  await page.locator('[contenteditable=true]').fill('下一次的提示词');
  await setParameters(page, async panel => {
    await panel.getByRole('button', { name: '2:3', exact: true }).click();
    await panel.locator('#image-quality').selectOption('low');
    await panel.locator('#image-count').selectOption('2');
  });
  await page
    .locator('#reference-image-upload')
    .setInputFiles({ name: '下一次.png', mimeType: 'image/png', buffer: await pngFixture() });
  await expect(page.getByAltText('参考图片预览')).toBeVisible();
  releases[0]();
  await expect.poll(() => bodies.length).toBe(2);

  await page.getByRole('link', { name: '发现灵感' }).first().click();
  await page.getByRole('button', { name: `查看${parametrizedTemplate.title}`, exact: true }).click();
  page.once('dialog', dialog => dialog.accept());
  await page.getByRole('button', { name: '用这个灵感创作', exact: true }).click();
  await expect(page.locator('.template-chip')).toContainText(parametrizedTemplate.title);
  for (const index of [1, 2, 3]) {
    await expect.poll(() => releases.length).toBeGreaterThan(index);
    releases[index]();
  }
  await expect(page.getByText('已保存到本机', { exact: true })).toBeVisible();
  await expect.poll(() => relay.account.balance).toBe(1000 - 12);
  expect(bodies).toHaveLength(4);
  for (const body of bodies)
    expect(body).toMatchObject({ prompt: '第一次的提示词', size: '1536x1024', quality: 'high' });
  // 新准备的都还在
  await expect(page.locator('.template-chip')).toContainText(parametrizedTemplate.title);
  await expect(summary(page)).toHaveText('2:3 · 1024 × 1536 · 2 张');
  await expect(page.getByAltText('参考图片预览')).toBeVisible();
  await expect(generateButton(page)).toBeEnabled();
});

test('手机上一次生成几张：提交后滚到结果，回头准备下一次时不再把页面滚走；页脚不会被固定的按钮盖住', async ({
  context,
  page
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await setupPlatform(context, { models });
  const releases: (() => void)[] = [];
  await taskFixture(context, async request => {
    await new Promise<void>(resolve => releases.push(resolve));
    return picture(request);
  });
  await platformAccount(page);
  await prompt(page, '手机上的第一次');
  await setParameters(page, panel => panel.locator('#image-count').selectOption('2'));
  const result = page.getByRole('region', { name: '生成结果' });
  await generateButton(page).click();
  await expect.poll(() => releases.length).toBe(1);
  await expect(result).toBeInViewport({ ratio: 0.5 });

  const editor = page.locator('[contenteditable=true]');
  await editor.click();
  await editor.fill('手机上的下一次');
  await expect(editor).toBeInViewport({ ratio: 1 });
  const position = await page.evaluate(() => scrollY);
  releases[0]();
  await expect.poll(() => releases.length).toBe(2);
  releases[1]();
  await expect(page.getByText('已保存到本机', { exact: true })).toBeAttached();
  await expect(generateButton(page)).toBeEnabled();
  expect(await page.evaluate(() => scrollY)).toBe(position);
  await expect(editor).toBeInViewport({ ratio: 1 });

  await page.evaluate(() => scrollTo(0, document.documentElement.scrollHeight));
  await page.getByRole('button', { name: '反馈建议', exact: true }).click({ timeout: 5000 });
  await expect(page.getByRole('dialog').getByText('反馈', { exact: false }).first()).toBeVisible();
});

test('生成中途刷新：新写的提示词和参数还在，已经建立的任务照常取回', async ({ context, page }) => {
  await setupPlatform(context, { models });
  let release!: () => void;
  const pending = new Promise<void>(resolve => (release = resolve));
  const relay = await taskFixture(context, async request => {
    await pending;
    return picture(request);
  });
  await platformAccount(page);
  await prompt(page, '刷新前提交的');
  await generateButton(page).click();
  await expect.poll(() => relay.calls).toBe(1);
  await page.locator('[contenteditable=true]').fill('刷新后还要用的');
  await setParameters(page, async panel => {
    await panel.getByRole('button', { name: '16:9', exact: true }).click();
    await panel.locator('#image-count').selectOption('2');
  });
  await expect(page.getByText('输入已保存到本机', { exact: true })).toBeVisible();
  await page.reload();
  await expect(page.locator('[contenteditable=true]')).toHaveText('刷新后还要用的');
  await expect(summary(page)).toHaveText('16:9 · 1536 × 864 · 2 张');
  release();
  await expect(page.getByText('已保存到本机', { exact: true })).toBeVisible();
  expect(relay.calls).toBe(1);
  await expect(page.locator('[contenteditable=true]')).toHaveText('刷新后还要用的');
  await expect(page.locator('.library-card').first()).toContainText('刷新前提交的');
});

test('只用键盘：选模型，改参数，连按两次 Ctrl/⌘ + 回车只提交一次，单独按回车只换行', async ({ context, page }) => {
  await setupPlatform(context, { models: [models[1], models[0]] });
  const bodies: { prompt: string; size: string }[] = [];
  let release!: () => void;
  const pending = new Promise<void>(resolve => (release = resolve));
  const relay = await taskFixture(context, async request => {
    bodies.push(request.postDataJSON());
    await pending;
    return picture(request);
  });
  await platformAccount(page);
  await prompt(page, '第一行');
  await expect(page.locator('#selected-model')).toBeEnabled();
  await page.locator('#selected-model').focus();
  await page.keyboard.press('Enter');
  await expect(page.locator('.form-panel')).toBeVisible();
  await page.keyboard.press('Tab');
  await page.keyboard.press('Tab');
  await expect(page.locator('[data-model="standard"]')).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page.locator('#selected-model')).toHaveAttribute('data-value', 'standard');
  await expect(page.locator('#selected-model')).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(summary(page)).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page.locator('.form-panel')).toBeVisible();
  await page.keyboard.press('Tab');
  await page.keyboard.press('Tab');
  await page.keyboard.press('Space');
  await expect(summary(page)).toHaveText('3:2 · 1536 × 1024 · 1 张');
  await page.keyboard.press('Escape');
  await expect(summary(page)).toBeFocused();

  const editor = page.locator('[contenteditable=true]');
  await editor.focus();
  await page.keyboard.press('ControlOrMeta+End');
  await page.keyboard.press('End');
  await page.keyboard.press('Enter');
  await page.keyboard.type('第二行');
  await expect(editor.locator('p')).toHaveText(['第一行', '第二行']);
  expect(relay.calls).toBe(0);
  await page.keyboard.press('ControlOrMeta+Enter');
  await page.keyboard.press('ControlOrMeta+Enter');
  await expect.poll(() => relay.calls).toBe(1);
  release();
  await expect(page.getByText('已保存到本机', { exact: true })).toBeVisible();
  expect(relay.calls).toBe(1);
  expect(bodies).toEqual([expect.objectContaining({ prompt: '第一行\n第二行', size: '1536x1024' })]);
  await expect(editor.locator('p')).toHaveText(['第一行', '第二行']);
});

test('没登录时不写提示词也能点去登录；写好提示词和参数，登录回来都在', async ({ context, page }) => {
  await setupPlatform(context, { signedIn: false, models });
  const relay = await taskFixture(context, () => {
    throw new Error('未登录不应生成');
  });
  await page.goto('/images');
  const dialog = page.getByRole('dialog', { name: '我的账号' });
  await page.getByRole('button', { name: '登录后生成图片' }).click();
  await expect(dialog.getByRole('heading', { name: '登录账号' })).toBeVisible();
  await page.getByRole('button', { name: '关闭账号窗口' }).click();
  // 窗口关上后焦点回到按钮，这之前打的字到不了输入框
  await expect(page.getByRole('button', { name: '登录后生成图片' })).toBeFocused();
  await page.getByRole('textbox', { name: '创意描述' }).fill('登录前写好的');
  await setParameters(page, async panel => {
    await panel.getByRole('button', { name: '9:16', exact: true }).click();
    await panel.locator('#image-count').selectOption('2');
  });
  await expect(page.getByRole('textbox', { name: '创意描述' })).toHaveText('登录前写好的');
  await page.getByRole('button', { name: '登录后生成图片' }).click();
  await dialog.getByLabel('邮箱', { exact: true }).fill('creator@example.test');
  await dialog.getByLabel('密码', { exact: true }).fill('generation-fixture-password');
  await dialog.getByRole('button', { name: '登录', exact: true }).click();
  await expect(page.getByRole('heading', { name: '已登录', exact: true })).toBeVisible();
  await page.getByRole('button', { name: '关闭账号窗口' }).click();
  await expect(page.getByRole('textbox', { name: '创意描述' })).toHaveText('登录前写好的');
  await expect(summary(page)).toHaveText('9:16 · 864 × 1536 · 2 张');
  await expect(generateButton(page)).toHaveText('✧ 生成图片 · 6 积分');
  expect(relay.calls).toBe(0);
});

test('平台没有开放的音视频能力在入口和页面都写明；断网时说的是网络', async ({ context, page }) => {
  await setupPlatform(context, { signedIn: false });
  await context.route('**/api/media/capabilities', route => route.fulfill({ status: 404 }));
  await page.goto('/');
  const nav = page.getByRole('navigation', { name: '主导航' });
  const video = nav.getByRole('link', { name: '生成视频 未开放', exact: true });
  await expect(nav.getByText('未开放', { exact: true })).toHaveCount(4);
  // 标签不能把入口名挤成两行，也不能超出入口
  const plain = (await nav.getByRole('link', { name: '发现灵感' }).boundingBox())!;
  expect((await video.boundingBox())!.height).toBe(plain.height);
  expect(await video.evaluate(link => link.scrollWidth - link.clientWidth)).toBe(0);
  await video.click();
  const notice = page.getByRole('status').filter({ hasText: '平台还没有开放「生成视频」' });
  await expect(notice).toBeVisible();
  await expect(page.locator('.media-form')).toHaveCount(0);

  await context.route('**/api/media/capabilities', route => route.abort('internetdisconnected'));
  await page.reload();
  await expect(page.getByRole('alert').filter({ hasText: '请检查网络后重新读取' })).toBeVisible();
  await expect(notice).toHaveCount(0);
  await expect(nav.getByText('未开放', { exact: true })).toHaveCount(0);
});

test('积分为零明确阻止接单且不创建任务', async ({ context, page }) => {
  await setupPlatform(context, { balance: 0 });
  const relay = await taskFixture(context, () => {
    throw new Error('余额不足不应生成');
  });
  await platformAccount(page);
  await prompt(page);
  await page.getByRole('button', { name: '✧ 生成图片' }).click();
  await expect(page.getByRole('alert').filter({ hasText: '可用积分不足' })).toBeVisible();
  expect(relay.calls).toBe(0);
  expect(relay.account.balance).toBe(0);
  expect(relay.tasks.size).toBe(0);
});

for (const [reason, error] of [
  ['account_limit', '同时生成的图片已到账号上限，请等其中一张完成后再提交；本次未扣积分。'],
  ['server_busy', '服务器正忙，请稍后再提交；本次未扣积分。']
])
  test(`接单被拒（${reason}）时这一张记为失败，不变成待核对，之后照常生成`, async ({ context, page }) => {
    await setupPlatform(context, { balance: 10 });
    const png = await pngFixture();
    const relay = await taskFixture(context, () => ({ json: { data: [{ b64_json: png.toString('base64') }] } }));
    let refused = 0;
    await context.route('**/api/relay/tasks/**', route => {
      if (refused || route.request().method() !== 'PUT') return route.fallback();
      refused++;
      return route.fulfill({ status: 429, json: { error, reason } });
    });
    await platformAccount(page);
    await prompt(page);
    const generate = page.getByRole('button', { name: '✧ 生成图片' });
    await generate.click();
    const result = page.getByRole('region', { name: '生成结果' });
    await expect(result.getByRole('heading', { name: '这次图片没有生成成功' })).toBeVisible();
    await expect(result).toContainText('本次未扣积分');
    await expect(page.getByText('待核对')).toHaveCount(0);
    expect(refused).toBe(1);
    expect(relay.tasks.size).toBe(0);
    expect(relay.account).toMatchObject({ balance: 10, reserved: 0 });

    await generate.click();
    await expect(page.getByText('已保存到本机', { exact: true })).toBeVisible();
    await expect.poll(() => relay.account.balance).toBe(7);
    expect(relay.calls).toBe(1);
  });

test('成功后仅消费模型配置积分，流水与任务一致，备份不含会话和设备令牌', async ({ context, page }) => {
  const account = await setupPlatform(context, { balance: 10 });
  const png = await pngFixture();
  const relay = await taskFixture(context, () => ({ json: { data: [{ b64_json: png.toString('base64') }] } }));
  await platformAccount(page);
  await prompt(page);
  await page.getByRole('button', { name: '✧ 生成图片' }).click();
  await expect(page.getByText('已保存到本机', { exact: true })).toBeVisible();
  await expect.poll(() => relay.account.balance).toBe(7);
  expect(account.entries).toHaveLength(1);
  expect(account.entries[0].delta).toBe(-platformModel.credits);
  await page.goto('/library');
  await verifyImageDownload(page, page.locator('.library-card'), png);
  const backup = backupText(await downloadBackup(page));
  expect(backup).not.toContain(account.token);
  expect(backup).not.toContain('fixture-platform-refresh');
  expect(backup).not.toContain('relay-tasks-v1');
  expect(backup).not.toContain('generation-auth.example.test');
  await page.goto('/images');
  await page.getByRole('button', { name: '我的账号', exact: true }).click();
  await expect(page.getByRole('dialog').getByRole('region', { name: '平台积分' })).toContainText('可用积分 7');
  expect(relay.calls).toBe(1);
});

for (const status of [401, 502]) {
  test(`上游 HTTP ${status} 不消费积分，不重复生成`, async ({ context, page }) => {
    await setupPlatform(context, { balance: 10 });
    const relay = await taskFixture(context, () => ({ status, json: { error: 'private-provider-key' } }));
    await platformAccount(page);
    await prompt(page);
    await page.getByRole('button', { name: '✧ 生成图片' }).click();
    await expect(
      page.getByRole('heading', { name: status === 401 ? '这次图片没有生成成功' : '请核对平台任务' })
    ).toBeVisible();
    await page.reload();
    await expect(page.locator('body')).not.toContainText('private-provider-key');
    expect(relay.account.balance).toBe(10);
    expect(relay.account.reserved).toBe(0);
    expect(relay.account.entries).toHaveLength(0);
    expect(relay.calls).toBe(1);
  });
}

test('校验失败释放预占，不扣积分、不保存假图片', async ({ context, page }) => {
  await setupPlatform(context, { balance: 10 });
  const png = await pngFixture();
  const relay = await taskFixture(context, () => ({
    json: { data: [{ b64_json: png.subarray(0, 33).toString('base64') }] }
  }));
  await platformAccount(page);
  await prompt(page);
  await page.getByRole('button', { name: '✧ 生成图片' }).click();
  await expect(page.getByRole('heading', { name: '请核对平台任务' })).toBeVisible();
  expect(relay.account.balance).toBe(10);
  expect(relay.account.reserved).toBe(0);
  expect(relay.account.entries).toHaveLength(0);
  expect(relay.calls).toBe(1);
});

test('三张生成在首张已接单时关页，重开只取回这一张', async ({ context, page }) => {
  await setupPlatform(context, { balance: 10, counts: [1, 3] });
  const png = await pngFixture();
  let release!: () => void;
  const pending = new Promise<void>(resolve => {
    release = resolve;
  });
  const relay = await taskFixture(context, async () => {
    await pending;
    return { json: { data: [{ b64_json: png.toString('base64') }] } };
  });
  await platformAccount(page);
  await prompt(page);
  await setParameters(page, panel => panel.locator('#image-count').selectOption('3'));
  await expect(generateButton(page)).toHaveText('✧ 生成图片 · 9 积分');
  await page.getByRole('button', { name: '✧ 生成图片' }).click();
  await expect.poll(() => relay.calls).toBe(1);
  expect(relay.account.balance).toBe(10);
  expect(relay.account.reserved).toBe(3);
  await page.close();
  const next = await context.newPage();
  await next.goto('/images');
  release();
  await expect(next.getByText('已保存到本机', { exact: true })).toBeVisible();
  expect(relay.account.balance).toBe(7);
  expect(relay.account.entries).toHaveLength(1);
  await next.goto('/library');
  await verifyImageDownload(next, next.locator('.library-card'), png);
  expect(relay.calls).toBe(1);
});

test('同一工作区两个标签页只允许一个平台生图任务', async ({ context, page }) => {
  await setupPlatform(context, { balance: 10 });
  const png = await pngFixture();
  let release!: () => void;
  const pending = new Promise<void>(resolve => {
    release = resolve;
  });
  const relay = await taskFixture(context, async () => {
    await pending;
    return { json: { data: [{ b64_json: png.toString('base64') }] } };
  });

  await platformAccount(page);
  await prompt(page);
  await page.getByRole('button', { name: '✧ 生成图片' }).click();
  await expect.poll(() => relay.calls).toBe(1);
  expect(relay.account.balance).toBe(10);
  expect(relay.account.reserved).toBe(3);

  const second = await context.newPage();
  try {
    await second.goto('/images');
    const generate = second.getByRole('button', { name: /生成图片/ });
    await expect(generate).toBeDisabled();
    await expect(second.getByText(/平台正在生成，可以刷新或关闭页面/)).toBeVisible();
    expect(relay.calls).toBe(1);

    release();
    await expect(page.getByText('已保存到本机', { exact: true })).toBeVisible();
    await expect.poll(() => relay.account.balance).toBe(7);
    expect(relay.account.entries).toHaveLength(1);
    expect(relay.calls).toBe(1);
  } finally {
    await second.close();
  }
});

test('批量生成先验总预算，第二张失败时保留首张并停止第三张', async ({ context, page }) => {
  const account = await setupPlatform(context, { balance: 8, counts: [1, 3] });
  const png = await pngFixture();
  const attempts: string[] = [];
  const relay = await taskFixture(context, request => {
    attempts.push(new URL(request.url()).pathname);
    return attempts.length === 1 ?
        { json: { data: [{ b64_json: png.toString('base64') }] } }
      : { status: 400, json: { error: 'fixture rejection' } };
  });
  await platformAccount(page);
  await prompt(page);
  await setParameters(page, panel => panel.locator('#image-count').selectOption('3'));
  await expect(generateButton(page)).toHaveText('✧ 生成图片 · 9 积分');
  await page.getByRole('button', { name: '✧ 生成图片' }).click();
  await expect(page.getByRole('alert').filter({ hasText: '本次最多需要 9' })).toBeVisible();
  expect(relay.calls).toBe(0);
  account.balance = 10;
  await page.getByRole('button', { name: '✧ 生成图片' }).click();
  await expect(page.getByRole('heading', { name: '这次图片没有生成成功' })).toBeVisible();
  await page.reload();
  await page.goto('/library');
  await expect(page.locator('.library-card')).toHaveCount(1);
  await verifyImageDownload(page, page.locator('.library-card'), png);
  expect(new Set(attempts).size).toBe(2);
  expect(relay.calls).toBe(2);
  expect(account.balance).toBe(7);
  expect(account.reserved).toBe(0);
  expect(account.entries.map(entry => entry.delta)).toEqual([-3]);
});

test('本机支付必须显式开启，测试结账与生图积分分开，回跳不代表付款', async ({ context, page }) => {
  const account = await setupPlatform(context, { balance: 7 });
  const pack = { credits: 20, amount: 500, currency: 'usd' };
  const orderId = '10000000-0000-4000-8000-000000000006';
  let purchases = 0;
  let paid = false;
  await page.route('**/api/platform/**', route => {
    const req = route.request();
    expect(req.headers()['authorization']).toBe('Bearer ' + account.token);
    switch (new URL(req.url()).pathname) {
      case '/api/platform/catalog':
        return route.fulfill({ json: { pack } });
      case '/api/platform/account':
        return route.fulfill({
          json: {
            credits: paid ? 20 : 0,
            ledger: paid ? [{ reference: orderId, action: 'purchase', amount: 20, created_at: 1 }] : []
          }
        });
      case '/api/platform/checkout':
        expect(req.postDataJSON()).toEqual({ requestId: expect.any(String), pack });
        purchases++;
        return route.fulfill({ json: { orderId, url: 'https://checkout.stripe.com/c/pay/cs_test_fixture' } });
      default:
        throw new Error('测试账本不允许调用其他服务');
    }
  });
  const dialog = page.getByRole('dialog', { name: '我的账号' });
  const openAccount = async () => {
    await page.getByRole('button', { name: '我的账号', exact: true }).click();
    await expect(dialog).toContainText('可用积分 7');
  };
  await platformAccount(page);
  await openAccount();
  const reload = dialog.getByRole('button', { name: '刷新测试账本' });
  await expect(reload).toHaveCount(0);
  await page.goto('/providers?billing=test&payment=returned');
  await openAccount();
  await reload.click();
  await expect(dialog).toContainText('测试余额 0 积分');
  const create = dialog.getByRole('button', { name: /创建测试订单/ });
  await create.click();
  const checkout = dialog.getByRole('link', { name: '前往 Stripe 测试结账' });
  await expect(checkout).toHaveAttribute('href', 'https://checkout.stripe.com/c/pay/cs_test_fixture');
  await expect(create).toBeDisabled();
  paid = true;
  await reload.click();
  await expect(dialog).toContainText('测试余额 20 积分');
  await expect(dialog).toContainText('可用积分 7');
  await expect(checkout).toHaveCount(0);
  await expect(create).toBeEnabled();
  expect(purchases).toBe(1);
});
