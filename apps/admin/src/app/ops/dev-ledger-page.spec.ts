import type { BillingOverview } from '@aiao-media/api-contracts';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import { ProductRequestError } from '../product-client';
import DevLedgerPage from './dev-ledger-page';
import { fakeAccess, member, mountPage, operator } from './testing';

const overview: BillingOverview = {
  pack: { credits: 20, amount: 500, currency: 'usd' },
  orders: [
    { id: 'order-paid', owner: member, credits: 20, amount: 500, currency: 'usd', paid: true, refundStatus: null },
    { id: 'order-new', owner: member, credits: 20, amount: 600, currency: 'usd', paid: false, refundStatus: null },
    { id: 'order-back', owner: member, credits: 5, amount: 90, currency: 'cny', paid: true, refundStatus: 'succeeded' }
  ],
  jobs: [{ id: 'job', status: 'completed', credits: 3 }],
  ledger: [{ reference: 'purchase', action: 'credit', amount: 20, created_at: 1 }],
  budget: [{ day: '2026-12-02', used: 7 }],
  audit: [{ id: 1, actor: operator, action: 'price', target: 'credit-pack' }]
};
let access: ReturnType<typeof fakeAccess>;
let billing: Mock<typeof access.client.billing>;
const writes = () => billing.mock.calls.filter(call => call[1] !== 'admin');

beforeEach(() => {
  access = fakeAccess();
  billing = vi.spyOn(access.client, 'billing').mockResolvedValue(overview);
});
afterEach(() => {
  document.body.replaceChildren();
  vi.restoreAllMocks();
});
const mount = () => mountPage(DevLedgerPage, access);

describe('测试账本', () => {
  it('进入页面读取订单、流水和操作记录，已退款的订单没有退款按钮', async () => {
    const page = await mount();
    const region = page.text('section[aria-label="测试账本"]');
    expect(region).toContain(`order-paid · ${member} · 20 积分 · USD 5.00 · 已支付`);
    expect(region).toContain('USD 6.00 · 待付款');
    expect(region).toContain('退款状态 succeeded');
    expect(region).toContain(`${operator} · price · credit-pack`);
    expect(region).toContain('2026-12-02 · 7 微单位');
    expect(page.root.querySelectorAll('li button')).toHaveLength(1);
    expect(page.field('价格（分）').value).toBe('500');
  });

  it('调价要写原因，保存后重新读取并清空原因', async () => {
    const page = await mount();
    await page.fill('价格（分）', '600');
    expect(page.button('保存测试价格').disabled).toBe(true);
    await page.fill('调价或退款原因', '验收调价');
    billing.mockResolvedValue({ ...overview, pack: { ...overview.pack!, amount: 600 } });
    await page.click('保存测试价格');
    expect(writes()).toEqual([
      [operator, 'admin/price', { pack: { credits: 20, amount: 600, currency: 'usd' }, note: '验收调价' }]
    ]);
    expect(page.field('调价或退款原因').value).toBe('');
    expect(page.field('价格（分）').value).toBe('600');
  });

  it('退款要确认，取消不发请求', async () => {
    const page = await mount();
    await page.fill('调价或退款原因', '原单全额退款');
    await page.click('全额退款');
    expect(page.dialog()!.textContent).toContain('order-paid');
    await page.click('取消');
    expect(writes()).toEqual([]);
    await page.click('全额退款');
    await page.click('退款 USD 5.00');
    expect(writes()).toEqual([[operator, 'admin/refund', { orderId: 'order-paid', note: '原单全额退款' }]]);
  });

  it('提交没有得到答复时保留内容和原因，请操作者先核对', async () => {
    const page = await mount();
    await page.fill('调价或退款原因', '验收调价');
    billing.mockRejectedValueOnce(new ProductRequestError(0, '服务没有及时响应，请重试。'));
    await page.click('保存测试价格');
    expect(page.text('[role="alert"]')).toContain('可能已经生效，请先刷新测试账本核对');
    expect(page.field('调价或退款原因').value).toBe('验收调价');
    expect(page.text()).toContain('order-paid');
  });

  it.each([401, 403])('得到 %i 时清空订单', async status => {
    const page = await mount();
    billing.mockRejectedValueOnce(new ProductRequestError(status, '账号或权限已失效，远程操作已暂停。'));
    await page.click('刷新测试账本');
    expect(page.text()).not.toContain('order-paid');
    expect(page.root.querySelector('section[aria-label="测试账本"]')).toBeNull();
  });
});
