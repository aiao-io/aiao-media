import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setup } from '../scripts/fixtures/platform-coordinator.ts';
import worker from '../src/local-first-worker.ts';
import { handlePlatform, paymentEvent } from '../src/platform-api.ts';
import type { WorkerEnv } from '../src/worker-env.ts';

async function signed(payload: unknown, secret = 'webhook-secret', timestamp = Math.floor(Date.now() / 1000)) {
  const raw = JSON.stringify(payload);
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const signature = [
    ...new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(`${timestamp}.${raw}`)))
  ]
    .map(v => v.toString(16).padStart(2, '0'))
    .join('');
  return new Request('https://media.example.com/api/platform/webhook', {
    method: 'POST',
    body: raw,
    headers: { 'stripe-signature': `t=${timestamp},v1=${signature}` }
  });
}
test('支付必须验证原始正文、签名、时间窗，不能以成功跳转替代入账通知', async () => {
  const payload = { id: 'evt_verified', type: 'checkout.session.completed' };
  assert.deepEqual(await paymentEvent(await signed(payload), 'webhook-secret'), payload);
  await assert.rejects(paymentEvent(await signed(payload), 'wrong-secret'), /签名/);
  await assert.rejects(paymentEvent(await signed(payload, 'webhook-secret', 1), 'webhook-secret'), /签名/);
  const response = await handlePlatform(
    new Request('https://media.example.com/api/platform/webhook', { method: 'POST', body: JSON.stringify(payload) }),
    { MEDIA_STRIPE_WEBHOOK_SECRET: 'webhook-secret' }
  );
  assert.equal(response.status, 400);
});
test('未登录和跨 origin 请求在进入任务协调器之前被拒绝', async () => {
  let accessed = false;
  const env = {
    MEDIA_PLATFORM: {
      get() {
        accessed = true;
        throw new Error('unexpected');
      }
    }
  } as unknown as WorkerEnv;
  const unauthenticated = await handlePlatform(new Request('https://media.example.com/api/platform/jobs'), env);
  assert.equal(unauthenticated.status, 401);
  const crossOrigin = await handlePlatform(
    new Request('https://media.example.com/api/platform/jobs', {
      method: 'POST',
      headers: { origin: 'https://evil.example.com', authorization: 'Bearer fake' }
    }),
    env
  );
  assert.equal(crossOrigin.status, 403);
  assert.equal(accessed, false);
});
test('普通账号不能访问平台运维，禁用账号不能接单', async t => {
  const original = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = original;
  });
  const owner = '11111111-1111-4111-8111-111111111111';
  const env = {
    MEDIA_SUPABASE_URL: 'https://auth.example.com',
    MEDIA_SUPABASE_ANON_KEY: 'public',
    MEDIA_SUPABASE_SERVICE_ROLE_KEY: 'private'
  };
  globalThis.fetch = async url => Response.json(String(url).endsWith('/auth/v1/user') ? { id: owner } : false);
  assert.equal(
    (
      await handlePlatform(
        new Request('https://media.example.com/api/platform/admin', { headers: { authorization: 'Bearer verified' } }),
        env
      )
    ).status,
    403
  );
  globalThis.fetch = async url =>
    Response.json(String(url).endsWith('/auth/v1/user') ? { id: owner } : [{ disabled: true }]);
  assert.equal(
    (
      await handlePlatform(
        new Request('https://media.example.com/api/platform/jobs', { headers: { authorization: 'Bearer verified' } }),
        env
      )
    ).status,
    403
  );
});

test('支付验签覆盖未经解码的原始请求字节', async () => {
  const event = { id: 'evt_test', type: 'checkout.session.completed' };
  const original = await signed(event);
  const modified = new Request(original.url, {
    method: 'POST',
    headers: original.headers,
    body: '\ufeff' + JSON.stringify(event)
  });
  await assert.rejects(paymentEvent(modified, 'webhook-secret'), /签名/);
});

test('隔离结账、调价、异步入账、退款与后台复核经真实路由和 SQLite 事务完成', async t => {
  const origin = 'http://127.0.0.1:8787';
  const owner = '11111111-1111-4111-8111-111111111111';
  const { engine, db } = setup({ MEDIA_CREDIT_PACK: JSON.stringify({ credits: 20, amount: 500, currency: 'usd' }) });
  t.after(() => db.close());
  let admin = true;
  const requests: URLSearchParams[] = [];
  const refunds: URLSearchParams[] = [];
  const env = {
    MEDIA_PLATFORM: {
      idFromName(name: string) {
        assert.equal(name, 'billing-test-v1');
        return name;
      },
      get() {
        return { fetch: (request: Request) => engine.fetch(request) };
      }
    },
    MEDIA_BILLING_MODE: 'test',
    MEDIA_STRIPE_SECRET_KEY: 'sk_test_fixture',
    MEDIA_STRIPE_WEBHOOK_SECRET: 'webhook-secret',
    MEDIA_SUPABASE_URL: 'https://auth.example.test',
    MEDIA_SUPABASE_ANON_KEY: 'fixture',
    MEDIA_SUPABASE_SERVICE_ROLE_KEY: 'fixture-service'
  } as unknown as WorkerEnv;
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    const dest = new URL(url);
    if (dest.origin === 'https://auth.example.test') {
      if (dest.pathname === '/auth/v1/user') return Response.json({ id: owner });
      if (dest.pathname === '/rest/v1/media_accounts') return Response.json([{ disabled: false }]);
      if (dest.pathname === '/rest/v1/rpc/media_admin_authorized') return Response.json(admin);
    }
    if (dest.origin === 'https://api.stripe.com') {
      const form = new URLSearchParams(String(init.body));
      if (dest.pathname === '/v1/checkout/sessions') {
        requests.push(form);
        return Response.json({ url: 'https://checkout.stripe.com/c/pay/cs_test_fixture' });
      }
      if (dest.pathname === '/v1/refunds') {
        refunds.push(form);
        if (form.get('payment_intent') === 'pi_second')
          return Response.json({ payment_intent: 'pi_second', currency: 'eur', amount: 900, status: 'succeeded' });
        return new Response(null, { status: 503 });
      }
    }
    throw new Error('Unexpected request');
  });
  const send = (path: string, payload?: unknown, overrides?: Partial<WorkerEnv>) =>
    worker.fetch(
      new Request(origin + '/api/platform/' + path, {
        method: payload === undefined ? 'GET' : 'POST',
        headers: { origin, authorization: 'Bearer verified', 'content-type': 'application/json' },
        body: JSON.stringify(payload)
      }),
      { ...env, ...overrides }
    );
  const notify = async (event: object) =>
    worker.fetch(new Request(origin + '/api/platform/webhook', await signed({ livemode: false, ...event })), env);
  const balance = async () => ((await (await send('account')).json()) as { credits: number }).credits;
  const requestId = crypto.randomUUID();
  const offer = { requestId, pack: { credits: 20, amount: 500, currency: 'usd' } };
  assert.equal((await send('checkout', offer, { MEDIA_BILLING_MODE: undefined })).status, 404);
  assert.equal((await send('checkout', offer, { MEDIA_STRIPE_SECRET_KEY: 'not-a-test-key' })).status, 404);
  assert.equal((await send('jobs', {})).status, 404);
  assert.equal((await worker.fetch(new Request('https://media.example.com/api/platform/account'), env)).status, 404);
  assert.equal(requests.length, 0);
  const checkout = await send('checkout', offer);
  assert.equal(checkout.status, 200);
  const { orderId } = (await checkout.json()) as { orderId: string };
  const price = { pack: { credits: 40, amount: 900, currency: 'eur' }, note: '更新测试价格' };
  assert.equal((await send('admin/price', price)).status, 200);
  assert.equal((await send('checkout', { ...offer, requestId: crypto.randomUUID() })).status, 409);
  assert.equal((await send('checkout', offer)).status, 200);
  assert.equal(requests.length, 2);
  for (const form of requests) {
    assert.equal(form.get('client_reference_id'), orderId);
    assert.equal(form.get('line_items[0][price_data][unit_amount]'), '500');
    assert.equal(form.get('line_items[0][price_data][currency]'), 'usd');
  }
  assert.equal(await balance(), 0);
  const session = {
    mode: 'payment',
    client_reference_id: orderId,
    amount_total: 500,
    currency: 'usd',
    payment_intent: 'pi_fixture',
    payment_status: 'paid'
  };
  const event = { id: 'evt_test1', type: 'checkout.session.completed', data: { object: session } };
  assert.equal((await notify({ ...event, livemode: true })).status, 400);
  assert.equal((await notify({ ...event, data: { object: { ...session, amount_total: 501 } } })).status, 400);
  assert.equal((await notify({ ...event, data: { object: { ...session, payment_status: 'unpaid' } } })).status, 200);
  assert.equal(await balance(), 0);
  const completed = { ...event, id: 'evt_test2', type: 'checkout.session.async_payment_succeeded' };
  for (let i = 0; i < 2; i++) assert.equal((await notify(completed)).status, 200);
  assert.equal(await balance(), 20);
  const refund = { orderId, note: '核实用户退款申请' };
  admin = false;
  for (const [path, data] of [
    ['price', price],
    ['policy', {}],
    ['refund', refund],
    ['resolve', {}]
  ] as const)
    assert.equal((await send('admin/' + path, data)).status, 403);
  assert.equal(refunds.length, 0);
  admin = true;
  assert.equal((await send('admin/refund', refund)).status, 502);
  assert.equal(await balance(), 0);
  assert.deepEqual(await (await send('admin/refund', refund)).json(), { status: 'pending' });
  assert.equal(refunds.length, 1);
  const received = {
    payment_intent: 'pi_fixture',
    amount: 500,
    currency: 'usd',
    status: 'failed',
    metadata: { media_order: orderId, media_request: refunds[0].get('metadata[media_request]') }
  };
  const failed = { id: 'evt_test3', type: 'refund.updated', data: { object: received } };
  assert.equal((await notify({ ...failed, data: { object: { ...received, amount: 1 } } })).status, 409);
  assert.equal(await balance(), 0);
  for (let i = 0; i < 2; i++) assert.equal((await notify(failed)).status, 200);
  assert.equal(await balance(), 20);
  const job = await engine.submit(owner, {
    requestId: crypto.randomUUID(),
    model: 'test',
    prompt: '不应进入后台的私有内容',
    size: '1024x1024',
    billing: 'free'
  });
  const dashboard = (await (await send('admin')).json()) as {
    pack: unknown;
    jobs: { id: string }[];
    budget: { used: number }[];
    audit: { actor: string; action: string }[];
    ledger: { action: string }[];
  };
  assert.deepEqual(
    dashboard.ledger.map(e => e.action),
    ['reserve', 'refund_settle', 'refund_reserve', 'purchase']
  );
  assert.deepEqual(
    dashboard.audit.map(e => e.actor),
    ['stripe', owner, owner]
  );
  assert.deepEqual(dashboard.pack, price.pack);
  assert.equal(dashboard.jobs[0].id, job.id);
  assert.equal(dashboard.budget[0].used, 10);
  assert.doesNotMatch(JSON.stringify(dashboard), /pi_fixture|sk_test_|webhook-secret|私有内容|private-key/);

  const another = await send('checkout', { requestId: crypto.randomUUID(), pack: price.pack });
  const { orderId: second } = (await another.json()) as { orderId: string };
  const paid = {
    ...session,
    client_reference_id: second,
    payment_intent: 'pi_second',
    currency: 'eur',
    amount_total: 900
  };
  assert.equal((await notify({ ...event, id: 'evt_paid2', data: { object: paid } })).status, 200);
  assert.equal(await balance(), 60);
  for (let i = 0; i < 2; i++) {
    const result = await send('admin/refund', { orderId: second, note: '全额退款复验' });
    assert.deepEqual(await result.json(), { status: 'succeeded' });
    assert.equal(await balance(), 20);
  }
  assert.equal(refunds.length, 2);
  const receipt = {
    ...received,
    status: 'succeeded',
    payment_intent: 'pi_second',
    currency: 'eur',
    amount: 900,
    metadata: { media_order: second, media_request: refunds[1].get('metadata[media_request]') }
  };
  assert.equal((await notify({ id: 'evt_refund2', type: 'refund.created', data: { object: receipt } })).status, 200);
  assert.equal(await balance(), 20);
});
