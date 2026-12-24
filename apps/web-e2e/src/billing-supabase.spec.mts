import { expect, test, type Locator } from '@playwright/test';
import { createHmac } from 'node:crypto';
import { fixtureAccount, isolatedDatabase, login } from './capability-fixture.mts';

test('隔离账号经本机 Worker 下单、按原价入账、退款和撤权，生图账本保持独立', async ({
  page,
  browser,
  baseURL,
  request
}) => {
  const db = isolatedDatabase();
  const secret = process.env['AIAO_FIXTURE_WEBHOOK'];
  if (!secret || baseURL !== 'http://127.0.0.1:4497') throw new Error('需要本机隔离支付环境。');
  const [actor, member] = await Promise.all([fixtureAccount(db), fixtureAccount(db)]);
  await db.from('media_admin_memberships').insert({ user_id: actor.id }).throwOnError();
  await login(page, actor.credentials, true);
  const admin = page.getByRole('region', { name: '测试账本' });
  // 读到的价格会填回表单，等页面画完再填写，否则填好的内容会被覆盖
  const settled = () => expect(admin.getByText(/正在(读取|提交)…/)).toHaveCount(0);
  const refreshAdmin = async (status = 200) => {
    const [result] = await Promise.all([
      page.waitForResponse('**/api/platform/admin'),
      admin.getByRole('button', { name: '刷新测试账本' }).click()
    ]);
    expect(result.status()).toBe(status);
    await settled();
  };
  await Promise.all([page.waitForResponse('**/api/platform/admin'), page.goto('/admin/dev-ledger?billing=test')]);
  await settled();
  const note = admin.getByLabel('调价或退款原因');
  // 调价和退款由写入请求触发二次读取。确认两次响应后再检查渲染出的快照。
  const change = async (button: Locator, action: 'price' | 'refund') => {
    const [write, read] = await Promise.all([
      page.waitForResponse('**/api/platform/admin/' + action),
      page.waitForResponse('**/api/platform/admin'),
      button.click()
    ]);
    expect(write.status()).toBe(200);
    expect(read.status()).toBe(200);
    await settled();
  };
  const setPrice = async (amount: string) => {
    await admin.getByLabel('积分数').fill('20');
    await admin.getByLabel('价格（分）').fill(amount);
    await note.fill('隔离验收调价');
    await change(admin.getByRole('button', { name: '保存测试价格' }), 'price');
    await expect(note).toHaveValue('');
    await expect(admin.getByLabel('价格（分）')).toHaveValue(amount);
  };
  await refreshAdmin();
  await setPrice('500');
  await expect(admin).toContainText(actor.id + ' · price · credit-pack');

  const web = await browser.newPage({ baseURL, serviceWorkers: 'block' });
  try {
    await login(web, member.credentials, false);
    await web.goto('/providers?billing=test');
    await web.getByRole('button', { name: '我的账号', exact: true }).click();
    const dialog = web.getByRole('dialog', { name: '我的账号' });
    const refresh = async (credits: number) => {
      const [account, catalog] = await Promise.all([
        web.waitForResponse('**/api/platform/account'),
        web.waitForResponse('**/api/platform/catalog'),
        dialog.getByRole('button', { name: '刷新测试账本' }).click()
      ]);
      expect(account.status()).toBe(200);
      expect(catalog.status()).toBe(200);
      expect((await account.json()).credits).toBe(credits);
      await expect(dialog).toContainText('测试余额 ' + credits + ' 积分');
    };
    await expect(dialog).toContainText('可用积分 0');
    await refresh(0);
    const [response] = await Promise.all([
      web.waitForResponse('**/api/platform/checkout'),
      dialog.getByRole('button', { name: '创建测试订单 · 20 积分 / USD 5.00' }).click()
    ]);
    expect(response.status()).toBe(200);
    const { orderId } = await response.json();
    const link = dialog.getByRole('link', { name: '前往 Stripe 测试结账' });
    await expect(link).toHaveAttribute('href', 'https://checkout.stripe.com/c/pay/cs_test_fixture');
    await setPrice('600');
    const order = admin.getByRole('listitem').filter({ hasText: orderId + ' · ' + member.id });
    await expect(order).toContainText('20 积分 · USD 5.00 · 待付款');

    const data = JSON.stringify({
      id: 'evt_fixture',
      livemode: false,
      type: 'checkout.session.completed',
      data: {
        object: {
          mode: 'payment',
          payment_status: 'paid',
          client_reference_id: orderId,
          payment_intent: 'pi_' + orderId.replaceAll('-', ''),
          amount_total: 500,
          currency: 'usd'
        }
      }
    });
    const timestamp = Math.floor(Date.now() / 1000);
    const signature = createHmac('sha256', secret)
      .update(timestamp + '.' + data)
      .digest('hex');
    const headers = { 'stripe-signature': 't=' + timestamp + ',v1=' + signature, 'content-type': 'application/json' };
    for (let attempt = 0; attempt < 2; attempt++) {
      const receipt = await request.post('/api/platform/webhook', { headers, data });
      expect(receipt.status()).toBe(200);
      expect(await receipt.json()).toEqual({ received: true });
    }
    await refresh(20);
    await expect(dialog.getByText('purchase · 20 · ' + orderId)).toHaveCount(1);
    await expect(dialog).toContainText('创建测试订单 · 20 积分 / USD 6.00');
    await expect(link).toHaveCount(0);
    await expect(dialog).toContainText('可用积分 0');

    await refreshAdmin();
    await expect(order).toContainText('20 积分 · USD 5.00 · 已支付');
    await note.fill('隔离验收原单全额退款');
    await order.getByRole('button', { name: '全额退款' }).click();
    const confirmation = page.getByRole('alertdialog', { name: '确认全额退款' });
    await change(confirmation.getByRole('button', { name: '退款 USD 5.00' }), 'refund');
    await expect(order).toContainText('退款状态 succeeded');
    await expect(admin).toContainText(actor.id + ' · refund_prepare · ' + orderId);
    await expect(admin).toContainText(actor.id + ' · refund_settle · ' + orderId);
    await refresh(0);
    await expect(dialog).toContainText('refund_reserve · -20 · ' + orderId);
    await expect(dialog).toContainText('refund_settle · 0 · ' + orderId);
    const ledger = await db.from('media_credit_ledger').select('delta').eq('user_id', member.id).throwOnError();
    expect(ledger.data).toEqual([]);

    await db.from('media_admin_memberships').update({ enabled: false }).eq('user_id', actor.id).throwOnError();
    await refreshAdmin(403);
    await expect(admin).toHaveCount(0);
    await expect(page.getByText(orderId, { exact: false })).toHaveCount(0);
  } finally {
    await web.close();
  }
});
