import { expect, test } from '@playwright/test';
import { backupText, downloadBackup, pngFixture, prompt, verifyImageDownload } from './local-first.helpers';
import { platformAccount, platformModel, setupPlatform, taskFixture } from './platform-fixture';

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

for (const [width, height, columns] of [
  [1440, 900, 1],
  [1024, 768, 1],
  [900, 900, 2],
  [390, 844, 1]
])
  test(`创作表单的设置在 ${width}×${height} 下不被挤窄，宽高比横着排，模型名写得下`, async ({ context, page }) => {
    await page.setViewportSize({ width, height });
    await setupPlatform(context, { signedIn: false });
    await page.goto('/images');
    await expect(page.getByLabel('平台模型')).toHaveValue(platformModel.id);
    const layout = await page.locator('.composer-settings').evaluate(settings => {
      const gap = parseFloat(getComputedStyle(settings).columnGap);
      const width = (selector: string) => settings.querySelector(selector)!.getBoundingClientRect().width;
      const model = settings.querySelector<HTMLSelectElement>('#selected-model')!;
      const text = document.createElement('canvas').getContext('2d')!;
      text.font = getComputedStyle(model).font;
      return {
        whole: settings.getBoundingClientRect().width,
        gap,
        ratio: width('.ratio-setting'),
        options: width('.model-options'),
        provider: width('.provider-setting'),
        rows: new Set([...settings.querySelectorAll('.ratio')].slice(0, 3).map(item => (item as HTMLElement).offsetTop))
          .size,
        modelRoom: model.clientWidth - text.measureText(model.selectedOptions[0].text.trim()).width
      };
    });
    const each = (layout.whole - layout.gap * (columns - 1)) / columns;
    expect(layout.ratio).toBeCloseTo(each, 0);
    expect(layout.provider).toBeCloseTo(each, 0);
    expect(layout.options).toBeCloseTo(layout.whole, 0);
    expect(layout.rows).toBe(1);
    // 左右内边距和下拉箭头约 40 像素
    expect(layout.modelRoom).toBeGreaterThan(40);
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
  await page.locator('#image-count').selectOption('3');
  await expect(page.getByText(/本次最多预占 9 积分/)).toBeVisible();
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
  await page.locator('#image-count').selectOption('3');
  await expect(page.getByText(/本次最多预占 9 积分/)).toBeVisible();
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
