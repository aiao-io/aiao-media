import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setup } from '../scripts/fixtures/platform-coordinator.ts';
import { PlatformCoordinator } from '../src/platform-coordinator.ts';
import type { WorkerEnv } from '../src/worker-env.ts';

const owner = '11111111-1111-4111-8111-111111111111';
const other = '22222222-2222-4222-8222-222222222222';
const input = () => ({
  requestId: crypto.randomUUID(),
  model: 'test',
  prompt: '一杯咖啡',
  size: '1024x1024',
  billing: 'free'
});
test('原子预占：并发第三笔免费请求被拒，重复提交返回原任务且参数不能变化', async () => {
  const { engine } = setup();
  const request = input();
  const first = await engine.submit(owner, request);
  assert.equal((await engine.submit(owner, request)).id, first.id);
  await assert.rejects(engine.submit(owner, { ...request, prompt: 'changed' }), /重复标识/);
  await engine.submit(owner, input());
  await assert.rejects(engine.submit(owner, input()), /免费额度/);
  assert.equal(engine.account(owner).freeRemaining, 0);
});
test('取消仅允许未执行任务；他人不能读取、取消或获取原图', async () => {
  const { engine } = setup();
  const job = await engine.submit(owner, input());
  assert.throws(() => engine.job(other, job.id), /不存在/);
  assert.throws(() => engine.cancel(other, job.id), /不存在/);
  engine.cancel(owner, job.id);
  engine.cancel(owner, job.id);
  assert.equal(engine.account(owner).freeRemaining, 2);
  assert.equal(engine.job(owner, job.id).status, 'cancelled');
});
test('上游 5xx 结果未知，重启与重复 alarm 不会再次生图或释放预占', async () => {
  let calls = 0;
  const { engine, storage, env } = setup({}, async () => {
    calls++;
    return new Response('', { status: 500 });
  });
  const job = await engine.submit(owner, input());
  await engine.alarm();
  const restarted = new PlatformCoordinator({ storage }, env as unknown as WorkerEnv, async () => {
    calls++;
    throw new Error('unexpected');
  });
  await restarted.alarm();
  assert.equal(calls, 1);
  assert.equal(engine.job(owner, job.id).status, 'needs_review');
  assert.equal(engine.account(owner).freeRemaining, 1);
  engine.resolve(owner, job.id, 'failed', '供应商已核对失败');
  engine.resolve(owner, job.id, 'failed', '重复核对');
  assert.equal(engine.account(owner).freeRemaining, 2);
});
test('明确拒绝释放额度；持久化执行状态后崩溃仍保留待核对而非重发', async () => {
  const { engine, db } = setup({}, async () => new Response('', { status: 429 }));
  const job = await engine.submit(owner, input());
  await engine.alarm();
  assert.equal(engine.job(owner, job.id).status, 'failed');
  assert.equal(engine.account(owner).freeRemaining, 2);
  const second = await engine.submit(owner, input());
  db.prepare("UPDATE platform_jobs SET status='generating', started_at=1 WHERE id=?").run(second.id);
  await engine.alarm();
  assert.equal(engine.job(owner, second.id).status, 'needs_review');
});
test('平台停单、容量、预算与上游允许列表在接单前检查', async () => {
  const { engine } = setup({ MEDIA_PLATFORM_DAILY_BUDGET_MICROS: '10' });
  await engine.submit(owner, input());
  await assert.rejects(engine.submit(other, input()), /预算/);
  engine.setPolicy(
    owner,
    { enabled: false, concurrency: 1, capacity: 20, freeDaily: 2, dailyBudgetMicros: 100 },
    '停单'
  );
  await assert.rejects(engine.submit(other, input()), /暂停/);
  const bad = setup({
    MEDIA_PLATFORM_MODELS: JSON.stringify([
      { id: 'test', baseUrl: 'http://127.0.0.1', secret: 'TEST_PROVIDER_KEY', model: 'x', credits: 1, costMicros: 1 }
    ])
  });
  await assert.rejects(bad.engine.submit(owner, input()), /配置/);
});
test('支付凭证金额和归属由订单确定；回调重放只入账一次', () => {
  const { engine } = setup({ MEDIA_CREDIT_PACK: JSON.stringify({ credits: 20, amount: 500, currency: 'usd' }) });
  const order = engine.order(owner, crypto.randomUUID());
  assert.throws(() => engine.creditPayment('evt-1', order.id, { amount: 1, currency: 'usd', paid: true }), /金额/);
  engine.creditPayment('evt-2', order.id, { amount: 500, currency: 'usd', paid: true });
  engine.creditPayment('evt-2', order.id, { amount: 500, currency: 'usd', paid: true });
  engine.creditPayment('evt-3', order.id, { amount: 500, currency: 'usd', paid: true });
  assert.equal(engine.account(owner).credits, 20);
});
test('退款先冻结未消费积分，未知结果不释放；重复回执不能重复退积分或退款', () => {
  const { engine } = setup({ MEDIA_CREDIT_PACK: JSON.stringify({ credits: 20, amount: 500, currency: 'usd' }) });
  const order = engine.order(owner, crypto.randomUUID());
  engine.creditPayment('evt_paid', order.id, { amount: 500, currency: 'usd', paid: true, paymentIntent: 'pi_example' });
  const refund = engine.prepareRefund(other, order.id, '用户申请退款');
  assert.equal(engine.account(owner).credits, 0);
  assert.equal(engine.prepareRefund(other, order.id, '重复核对').requestId, refund.requestId);
  engine.finishRefund(other, order.id, refund.requestId, 'pending');
  assert.equal(engine.account(owner).credits, 0);
  engine.finishRefund(other, order.id, refund.requestId, 'failed');
  engine.finishRefund(other, order.id, refund.requestId, 'failed');
  assert.equal(engine.account(owner).credits, 20);
});
test('成功原图原样入 R2；响应不泄露供应商配置；重复任务不再调用上游', async () => {
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jV1kAAAAASUVORK5CYII=';
  let calls = 0,
    stored: Uint8Array | undefined;
  const { engine } = setup(
    {
      MEDIA_RESULTS: {
        async put(_id: string, bytes: Uint8Array) {
          stored = bytes;
        }
      }
    },
    async (url, init) => {
      calls++;
      assert.equal(url, 'https://api.example.com/v1/images/generations');
      assert.equal(init.redirect, 'manual');
      assert.equal(new Headers(init.headers).get('authorization'), 'Bearer private-key');
      assert.deepEqual(JSON.parse(String(init.body)), {
        model: 'test-image',
        prompt: '一杯咖啡',
        n: 1,
        size: '1024x1024',
        quality: 'auto',
        output_format: 'png'
      });
      return Response.json({ data: [{ b64_json: png }] });
    }
  );
  const params = input();
  const job = await engine.submit(owner, params);
  await engine.alarm();
  assert.equal(engine.job(owner, job.id).status, 'completed');
  assert.ok(stored);
  assert.deepEqual(Buffer.from(stored), Buffer.from(png, 'base64'));
  assert.ok(!JSON.stringify(engine.job(owner, job.id)).includes('private-key'));
  assert.ok(!JSON.stringify(engine.catalog()).includes('TEST_PROVIDER_KEY'));
  await engine.submit(owner, params);
  await engine.alarm();
  assert.equal(calls, 1);
});
test('真实并发提交在同一事务域中受免费额度限制', async () => {
  const { engine } = setup();
  const results = await Promise.allSettled([
    engine.submit(owner, input()),
    engine.submit(owner, input()),
    engine.submit(owner, input())
  ]);
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 2);
  assert.equal(results.filter(result => result.status === 'rejected').length, 1);
  assert.equal(engine.account(owner).freeRemaining, 0);
});

test('调价保留订单快照，拒绝已付订单再次结账，退款结果未知时再次查询不重复发起', () => {
  const { engine } = setup({ MEDIA_CREDIT_PACK: JSON.stringify({ credits: 20, amount: 500, currency: 'usd' }) });
  const request = crypto.randomUUID();
  const order = engine.order(owner, request);
  engine.setPack(other, { credits: 30, amount: 600, currency: 'eur' }, '调整价格');
  assert.deepEqual(engine.order(owner, request), order);
  assert.equal(engine.order(owner, crypto.randomUUID()).currency, 'eur');
  engine.creditPayment('evt_paid', order.id, { amount: 500, currency: 'usd', paid: true, paymentIntent: 'pi_example' });
  assert.throws(() => engine.order(owner, request), /已支付/);
  const prepared = engine.prepareRefund(other, order.id, '用户申请退款');
  assert.equal(prepared.dispatch, true);
  assert.equal(engine.prepareRefund(other, order.id, '用户申请退款').dispatch, false);
  assert.equal(engine.account(owner).credits, 0);
});

test('测试账本与生成模型配置独立，不能把同一支付凭证记到两张订单', async t => {
  const pack = { credits: 20, amount: 500, currency: 'usd' };
  const { engine, db } = setup({
    MEDIA_CREDIT_PACK: JSON.stringify(pack),
    MEDIA_BILLING_MODE: 'test',
    MEDIA_PLATFORM_MODELS: JSON.stringify([{ id: 'relay-only' }])
  });
  t.after(() => db.close());
  const catalog = await engine.fetch(
    new Request('https://platform.internal/catalog', { headers: { 'x-media-owner': owner } })
  );
  assert.equal(catalog.status, 200);
  assert.deepEqual(await catalog.json(), { pack });
  const first = engine.order(owner, crypto.randomUUID());
  const second = engine.order(other, crypto.randomUUID());
  const receipt = { amount: 500, currency: 'usd', paid: true, paymentIntent: 'pi_same' };
  engine.creditPayment('evt_first', first.id, receipt);
  assert.throws(() => engine.creditPayment('evt_second', second.id, receipt), /支付凭证/);
  assert.throws(
    () => engine.creditPayment('evt_third', first.id, { ...receipt, paymentIntent: 'pi_different' }),
    /支付凭证/
  );
  assert.equal(engine.account(other).credits, 0);
  const refund = engine.prepareRefund(other, first.id, '确认整单退款');
  engine.finishRefund(other, first.id, refund.requestId, 'succeeded');
  engine.finishRefund(other, first.id, refund.requestId, 'failed');
  assert.equal(engine.account(owner).credits, 0);
  assert.equal(engine.account(owner).ledger.length, 3);
});
