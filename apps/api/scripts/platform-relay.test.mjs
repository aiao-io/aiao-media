import { createRelayTaskToken, openRelayResult, relayResultKey } from '@aiao-media/api-contracts';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import worker from '../src/local-first-worker.ts';
import { RelayTask } from '../src/relay-task.ts';
import { durableObjectNamespace, r2Bucket } from './cloudflare-stand-ins.mjs';
import { fixtureImage, fixtureProvider, platformFixture } from './fixtures/platform-fixture.ts';

const origin = 'https://app.example.test';
const pixels = fixtureImage();
const body = { model: 'standard', prompt: 'private forest prompt', size: '1024x1024', n: 1 };
function rig(context, upstream = async () => Response.json({ data: [{ b64_json: pixels }] })) {
  const fixture = platformFixture(),
    calls = [];
  context.mock.method(globalThis, 'fetch', fixture.backendFetch);
  const env = Object.assign(fixture.env, {
    RELAY_RESULTS: r2Bucket(),
    ASSETS: { fetch: () => new Response('assets') }
  });
  env.RELAY_TASKS = durableObjectNamespace(
    ctx =>
      new RelayTask(ctx, env, async (url, init) => {
        calls.push({ url, init });
        return upstream(url, init);
      }),
    { autoAlarms: false }
  );
  const id = crypto.randomUUID(),
    token = createRelayTaskToken(),
    name = `relay-task:${id}`;
  const send = (method = 'GET', path = '', payload, headers = {}) =>
    worker.fetch(
      new Request(`${origin}/api/relay/tasks/${id}${path}`, {
        method,
        headers: {
          origin,
          authorization: 'Bearer fixture-session',
          'content-type': 'application/json',
          'x-relay-task-token': token,
          ...headers
        },
        ...(payload === undefined ? {} : { body: JSON.stringify(payload) })
      }),
      env
    );
  return {
    ...fixture,
    env,
    calls,
    id,
    token,
    name,
    send,
    create: (value = body, headers) => send('PUT', '', value, headers),
    settled: () => env.RELAY_TASKS.settled(name)
  };
}
test('平台生图只接受有效账号与平台模型，目录和任务不泄露上游配置', async context => {
  const t = rig(context);
  const catalog = await worker.fetch(new Request(`${origin}/api/models`), t.env);
  assert.equal(catalog.status, 200);
  const text = await catalog.text();
  for (const secret of [
    'fixture-model-private',
    'fixture-service-private',
    fixtureProvider,
    'private-image-model',
    'MEDIA_IMAGE_KEY'
  ])
    assert.ok(!text.includes(secret));
  assert.partialDeepStrictEqual(JSON.parse(text).models[0], {
    id: 'standard',
    name: '平台生图',
    credits: 3,
    protocol: 'openai',
    supportsImageEditing: false,
    counts: [1]
  });
  assert.equal((await t.create(body, { authorization: 'Bearer user-supplied-provider-key' })).status, 401);
  assert.equal((await t.create({ ...body, baseUrl: 'https://evil.test' })).status, 400);
  assert.equal((await t.create({ ...body, model: 'private-image-model' })).status, 400);
  t.ledger.disabled = true;
  assert.equal((await t.create()).status, 403);
  assert.equal(t.calls.length, 0);
});
test('参数或模型有问题时说明原因，和积分不足、服务没准备好分得开', async context => {
  const t = rig(context);
  for (const value of [
    { ...body, model: 'withdrawn-model' },
    { ...body, size: '1x1' },
    { ...body, prompt: '' }
  ]) {
    const refused = await t.create(value);
    assert.equal(refused.status, 400);
    assert.equal((await refused.json()).reason, 'request_invalid');
  }
  t.env.MEDIA_PLATFORM_MODELS = '[]';
  const withdrawn = await t.create();
  assert.equal(withdrawn.status, 503);
  assert.deepEqual(await withdrawn.json(), { error: '平台模型尚未启用。', reason: 'request_invalid' });
  // 配置写坏了不是用户的参数有问题
  t.env.MEDIA_PLATFORM_MODELS = '[{}]';
  const broken = await t.create();
  assert.equal(broken.status, 503);
  assert.equal((await broken.json()).reason, undefined);
  assert.equal(t.calls.length, 0);
  assert.equal(t.ledger.reserved, 0);
});
test('余额不足不发出上游请求，用户会话不会作为模型凭据发送', async context => {
  const t = rig(context);
  t.ledger.balance = 2;
  const short = await t.create();
  assert.equal(short.status, 402);
  assert.deepEqual(await short.json(), { error: '可用积分不足，请查看当前余额。', reason: 'insufficient_credits' });
  assert.equal(t.calls.length, 0);
  assert.equal(t.ledger.reserved, 0);
  const other = rig(context);
  assert.equal((await other.create()).status, 202);
  await other.settled();
  assert.equal(other.calls[0].init.headers.authorization, 'Bearer fixture-model-private');
  assert.equal(other.calls[0].url, `${fixtureProvider}/images/generations`);
  assert.equal(JSON.parse(other.calls[0].init.body).model, 'private-image-model');
});
test('接单只预占，结果一取走就扣一次；重复接单、取回与确认不重复生成或消费', async context => {
  const t = rig(context);
  const receipts = await Promise.all(Array.from({ length: 8 }, () => t.create()));
  assert.ok(receipts.every(receipt => receipt.ok));
  await t.settled();
  assert.equal(t.calls.length, 1);
  assert.equal(t.ledger.balance, 10);
  assert.equal(t.ledger.reserved, 3);
  const result = await t.send('GET', '/result');
  const plain = await openRelayResult(
    await relayResultKey(t.token, t.id, 'decrypt'),
    new Uint8Array(await result.arrayBuffer())
  );
  assert.ok(new TextDecoder().decode(plain).includes(pixels));
  assert.equal(t.ledger.charges, 1);
  const again = await Promise.all(
    Array.from({ length: 8 }, (_, index) => (index % 2 ? t.send('POST', '/confirm') : t.send('GET', '/result')))
  );
  assert.ok(again.every(receipt => receipt.ok));
  assert.equal(t.ledger.charges, 1);
  assert.equal(t.ledger.balance, 7);
  assert.equal(t.ledger.reserved, 0);
  assert.equal((await t.send('POST', '/discard')).status, 409);
  assert.equal((await t.send('DELETE')).status, 204);
  assert.equal((await t.create()).status, 409);
  assert.equal(t.env.RELAY_RESULTS.objects.size, 0);
  const stored = JSON.stringify(t.env.RELAY_TASKS.rows(t.name, 'SELECT * FROM relay_task'));
  for (const secret of [body.prompt, t.token, 'fixture-model-private', 'fixture-session', pixels])
    assert.ok(!stored.includes(secret));
});
test('任务标识只收规范的小写写法，其他写法回 404', async context => {
  const t = rig(context);
  assert.equal((await t.create()).status, 202);
  await t.settled();
  const send = id =>
    worker.fetch(
      new Request(`${origin}/api/relay/tasks/${id}`, {
        method: 'PUT',
        headers: {
          origin,
          authorization: 'Bearer fixture-session',
          'content-type': 'application/json',
          'x-relay-task-token': t.token
        },
        body: JSON.stringify(body)
      }),
      t.env
    );
  assert.equal((await send(t.id.toUpperCase())).status, 404);
  await t.env.RELAY_TASKS.settled(`relay-task:${t.id.toUpperCase()}`);
  assert.equal(t.calls.length, 1);
});
test('明确拒绝、5xx 和没取走就放弃的都释放预占，不消费积分', async context => {
  for (const status of [401, 503]) {
    const t = rig(context, async () => new Response('private-model-error', { status }));
    await t.create();
    await t.settled();
    assert.equal(t.ledger.balance, 10);
    assert.equal(t.ledger.reserved, 0);
    assert.equal(t.ledger.charges, 0);
    assert.equal((await t.send('POST', '/confirm')).status, 409);
    await t.create();
    assert.equal(t.calls.length, 1);
  }
  const t = rig(context);
  await t.create();
  await t.settled();
  assert.equal((await t.send('POST', '/discard')).status, 204);
  assert.equal(t.ledger.reserved, 0);
  assert.equal(t.ledger.charges, 0);
  assert.equal((await (await t.send()).json()).status, 'needs_review');
});
test('未接单的放弃封存任务标识，迟到接单不再生成', async context => {
  const t = rig(context);
  assert.equal((await t.send('POST', '/abandon')).status, 404);
  assert.equal((await t.create()).status, 409);
  assert.equal(t.calls.length, 0);
  assert.equal(t.ledger.reserved, 0);
});
test('到期先释放未结算预占再删除，结果取回前的确认失败不扣积分', async context => {
  const t = rig(context);
  await t.create();
  await t.settled();
  const created = Date.now();
  context.mock.method(Date, 'now', () => created + 24 * 60 * 60 * 1000 + 1);
  await t.env.RELAY_TASKS.alarm(t.name);
  assert.equal(t.ledger.reserved, 0);
  assert.equal(t.ledger.charges, 0);
  assert.equal(t.env.RELAY_RESULTS.objects.size, 0);
  assert.equal((await t.send()).status, 404);
  assert.equal((await t.send('POST', '/confirm')).status, 404);
});
test('预占应答丢失会释放或封存，原标识重试不再调用上游', async context => {
  const t = rig(context);
  context.mock.method(globalThis, 'fetch', async (input, init) => {
    const receipt = await t.backendFetch(input, init);
    if (String(input).endsWith('/media_reserve_generation')) throw new Error('lost reservation receipt');
    return receipt;
  });
  assert.equal((await t.create()).status, 502);
  assert.equal(t.calls.length, 0);
  assert.equal(t.ledger.reserved, 0);
  assert.equal((await (await t.send()).json()).status, 'needs_review');
  assert.equal((await t.create()).status, 200);
  assert.equal(t.calls.length, 0);
});
test('扣费应答丢失仍可幂等确认，放弃也不能回滚已扣任务或隐藏原图', async context => {
  for (const retry of ['confirm', 'discard']) {
    const t = rig(context);
    await t.create();
    await t.settled();
    let lose = true;
    context.mock.method(globalThis, 'fetch', async (input, init) => {
      const receipt = await t.backendFetch(input, init);
      if (String(input).endsWith('/media_settle_credits') && lose) {
        lose = false;
        throw new Error('lost charge receipt');
      }
      return receipt;
    });
    assert.equal((await t.send('POST', '/confirm')).status, 502);
    assert.equal(t.ledger.charges, 1);
    assert.equal((await t.send('POST', `/${retry}`)).status, retry === 'confirm' ? 204 : 409);
    assert.equal((await t.send('GET', '/result')).status, 200);
    assert.equal((await (await t.send()).json()).status, 'received');
    assert.equal((await t.send('POST', '/confirm')).status, 204);
    assert.equal(t.ledger.charges, 1);
    assert.equal(t.ledger.reserved, 0);
  }
});
test('释放账本暂不可用时保留预占并由 alarm 重试，不丢失结算意图', async context => {
  const t = rig(context, async () => new Response('unavailable', { status: 503 }));
  let unavailable = true;
  context.mock.method(globalThis, 'fetch', (input, init) => {
    if (String(input).endsWith('/media_abort_task') && unavailable) throw new Error('ledger unavailable');
    return t.backendFetch(input, init);
  });
  await t.create();
  await t.settled();
  assert.equal(t.ledger.reserved, 3);
  assert.equal(t.ledger.charges, 0);
  assert.equal((await (await t.send()).json()).status, 'needs_review');
  await assert.rejects(t.env.RELAY_TASKS.alarm(t.name), /unavailable/);
  assert.ok(t.env.RELAY_TASKS.alarmAt(t.name) > Date.now());
  unavailable = false;
  await t.env.RELAY_TASKS.alarm(t.name);
  assert.equal(t.ledger.reserved, 0);
  assert.equal(t.ledger.balance, 10);
});
test('实例重置后从密文恢复结果，取回前后都不会重发生成', async context => {
  let respond;
  const t = rig(
    context,
    () =>
      new Promise(resolve => {
        respond = resolve;
      })
  );
  await t.create();
  t.env.RELAY_TASKS.reset(t.name);
  respond(Response.json({ data: [{ b64_json: pixels }] }));
  await t.settled();
  assert.equal(t.env.RELAY_RESULTS.objects.size, 1);
  await t.env.RELAY_TASKS.alarm(t.name);
  assert.equal((await (await t.send()).json()).status, 'received');
  assert.equal(t.ledger.charges, 0);
  assert.equal((await t.send('POST', '/confirm')).status, 204);
  assert.equal(t.ledger.charges, 1);
  assert.equal(t.calls.length, 1);
});
test('预占期间实例重置，不派发上游，恢复时释放迟到的预占', async context => {
  const t = rig(context);
  let reserved, resume;
  const entered = new Promise(resolve => {
    reserved = resolve;
  });
  const pending = new Promise(resolve => {
    resume = resolve;
  });
  context.mock.method(globalThis, 'fetch', async (input, init) => {
    const receipt = await t.backendFetch(input, init);
    if (String(input).endsWith('/media_reserve_generation')) {
      reserved();
      await pending;
    }
    return receipt;
  });
  const creating = t.create();
  await entered;
  t.env.RELAY_TASKS.reset(t.name);
  resume();
  assert.equal((await creating).status, 502);
  assert.equal(t.ledger.reserved, 3);
  assert.equal(t.calls.length, 0);
  assert.equal(t.images.generating.size, 1);
  await t.env.RELAY_TASKS.alarm(t.name);
  assert.equal(t.ledger.reserved, 0);
  assert.equal(t.images.generating.size, 0);
  assert.equal(t.ledger.charges, 0);
  assert.equal((await (await t.send()).json()).status, 'needs_review');
});
test('到期释放失败时不删持久任务和结果，恢复账本后再完成清理', async context => {
  const t = rig(context);
  await t.create();
  await t.settled();
  const now = Date.now();
  context.mock.method(Date, 'now', () => now + 25 * 60 * 60 * 1000);
  let unavailable = true;
  context.mock.method(globalThis, 'fetch', (input, init) => {
    if (String(input).endsWith('/media_abort_task') && unavailable) throw new Error('ledger unavailable');
    return t.backendFetch(input, init);
  });
  await assert.rejects(t.env.RELAY_TASKS.alarm(t.name), /unavailable/);
  assert.equal(t.env.RELAY_RESULTS.objects.size, 1);
  assert.equal(t.env.RELAY_TASKS.rows(t.name, 'SELECT * FROM relay_task').length, 1);
  unavailable = false;
  await t.env.RELAY_TASKS.alarm(t.name);
  assert.equal(t.ledger.reserved, 0);
  assert.equal(t.env.RELAY_RESULTS.objects.size, 0);
});
test('后台模型配置或平台凭据无效时明确停用，不泄露配置细节', async context => {
  const t = rig(context),
    model = JSON.parse(t.env.MEDIA_PLATFORM_MODELS)[0];
  for (const models of [
    '{',
    'null',
    '{}',
    '[]',
    JSON.stringify([model, model]),
    ...[
      { id: 12 },
      { model: 12 },
      { secret: 12 },
      { name: '' },
      { credits: 0 },
      { baseUrl: 'http://127.0.0.1' },
      { secret: 'MISSING_PLATFORM_KEY' }
    ].map(patch => JSON.stringify([{ ...model, ...patch }]))
  ]) {
    t.env.MEDIA_PLATFORM_MODELS = models;
    const response = await worker.fetch(new Request(`${origin}/api/models`), t.env);
    assert.equal(response.status, 503);
    assert.ok(!(await response.text()).includes('fixture-model-private'));
  }
  t.env.MEDIA_PLATFORM_MODELS = JSON.stringify([model]);
  t.env.ALLOWED_PROVIDER_BASE_URLS = '{';
  assert.equal((await worker.fetch(new Request(`${origin}/api/models`), t.env)).status, 200);
  assert.equal(t.calls.length, 0);
});
test('模型目录和接单只看平台配置，不再读旧的供应商运行策略', async context => {
  const t = rig(context),
    model = JSON.parse(t.env.MEDIA_PLATFORM_MODELS)[0];
  const minimax = { ...model, baseUrl: 'https://api.minimax.cn/v1', model: 'image-01' };
  t.env.MEDIA_PLATFORM_MODELS = JSON.stringify([minimax]);
  const paths = [];
  context.mock.method(globalThis, 'fetch', (input, init) => {
    paths.push(new URL(String(input)).pathname);
    return t.backendFetch(input, init);
  });
  const catalog = await (await worker.fetch(new Request(`${origin}/api/models`), t.env)).json();
  assert.equal(catalog.models[0].protocol, 'minimax');
  assert.deepEqual(catalog.models[0].aspectRatios, ['1:1', '3:2', '2:3']);
  assert.equal((await t.create({ ...body, prompt: 'x'.repeat(1501) })).status, 400);
  assert.equal(t.calls.length, 0);
  assert.equal((await t.create({ ...body, size: '1536x1024' })).status, 202);
  await t.settled();
  assert.equal(t.calls.length, 1);
  assert.ok(!paths.includes('/rest/v1/media_public_content'));
});
test('预占和退回都带上能力和模型，用平台目录的标识与名称，不带供应商型号', async context => {
  const t = rig(context, async () => new Response('private-model-error', { status: 400 }));
  const sent = [];
  context.mock.method(globalThis, 'fetch', async (input, init) => {
    const name = new URL(String(input)).pathname.split('/').at(-1);
    if (/^media_(reserve_generation|abort_task)$/.test(name)) sent.push([name, JSON.parse(init.body)]);
    return t.backendFetch(input, init);
  });
  assert.equal((await t.create()).status, 202);
  await t.settled();
  assert.deepEqual(
    sent.map(([name, value]) => [name, value.p_operation, value.p_model_id, value.p_model_label]),
    [
      ['media_reserve_generation', 'text-to-image', 'standard', '平台生图'],
      ['media_abort_task', 'text-to-image', 'standard', '平台生图']
    ]
  );
  assert.equal(t.ledger.reserved, 0);
  assert.ok(!JSON.stringify(sent).includes('private-image-model'));
  // 图片任务的状态视图不因为记了用途就变成音视频的那种
  assert.deepEqual(Object.keys(await (await t.send()).json()), ['status', 'upstreamStatus', 'updatedAt']);
});
test('升级前接的任务没有记过用途，退回时三个描述都为空', async context => {
  let respond;
  const t = rig(
    context,
    () =>
      new Promise(resolve => {
        respond = resolve;
      })
  );
  await t.create();
  // 升级前的任务表没有这几列：重置实例后由新代码补上
  for (const column of ['usage_operation', 'model_id', 'model_label', 'generation_report'])
    t.env.RELAY_TASKS.exec(t.name, `ALTER TABLE relay_task DROP COLUMN ${column}`);
  t.env.RELAY_TASKS.reset(t.name);
  respond(new Response('late', { status: 503 }));
  await t.settled();
  t.holds.delete(t.id);
  t.ledger.reserved = 0;
  await t.env.RELAY_TASKS.alarm(t.name);
  assert.equal((await (await t.send()).json()).status, 'needs_review');
  assert.deepEqual(t.holds.get(t.id), { state: 'released', cost: 3, usage: [null, null, null] });
});
test('数据库还没升级时明确说明，不占积分也不调用上游，升级后自动封存', async context => {
  const t = rig(context);
  let outdated = true;
  context.mock.method(globalThis, 'fetch', async (input, init) =>
    outdated && /\/media_(reserve_generation|abort_task)$/.test(String(input)) ?
      Response.json(
        {
          code: 'PGRST202',
          message: 'Could not find the function public.media_reserve_generation in the schema cache'
        },
        { status: 404 }
      )
    : t.backendFetch(input, init)
  );
  const refused = await t.create();
  assert.equal(refused.status, 503);
  assert.deepEqual(await refused.json(), { error: '数据库版本低于当前服务，请联系管理员先升级数据库。' });
  assert.equal(t.calls.length, 0);
  assert.equal(t.ledger.reserved, 0);
  assert.equal((await (await t.send()).json()).status, 'rejected');
  assert.ok(t.env.RELAY_TASKS.alarmAt(t.name) <= Date.now() + 30_000);
  outdated = false;
  await t.env.RELAY_TASKS.alarm(t.name);
  assert.equal(t.holds.get(t.id).state, 'released');
  assert.equal(t.calls.length, 0);
});
test('确认前密文丢失不消费，过期查询释放积分，旧任务标识不能再次生成', async context => {
  const t = rig(context);
  await t.create();
  await t.settled();
  await t.env.RELAY_RESULTS.delete(t.id);
  assert.equal((await t.send('POST', '/confirm')).status, 410);
  assert.equal(t.ledger.charges, 0);
  const now = Date.now();
  context.mock.method(Date, 'now', () => now + 25 * 60 * 60 * 1000);
  assert.equal((await t.send()).status, 404);
  assert.equal(t.ledger.reserved, 0);
  assert.equal((await t.create()).status, 409);
  assert.equal(t.calls.length, 1);
});
test('即使知道任务令牌，另一个平台账号也不能用原标识接单', async context => {
  const t = rig(context);
  await t.create();
  await t.settled();
  context.mock.method(globalThis, 'fetch', (input, init) =>
    String(input).endsWith('/auth/v1/user') ?
      Response.json({ id: '00000000-0000-4000-8000-000000000002' })
    : t.backendFetch(input, init)
  );
  assert.equal((await t.create()).status, 409);
  assert.equal(t.calls.length, 1);
  assert.equal(t.ledger.charges, 0);
});
/** 记下每次让出名额的调用；`answer` 可以换掉数据库的回答。 */
function reports(context, t, answer = (input, init) => t.backendFetch(input, init)) {
  const sent = [];
  context.mock.method(globalThis, 'fetch', (input, init) => {
    if (!String(input).endsWith('/media_finish_generation')) return t.backendFetch(input, init);
    sent.push(JSON.parse(init.body));
    return answer(input, init);
  });
  return sent;
}
test('图片到账号上限时在调用模型前拒绝，不留预占和记录，同一个标识之后还能提交', async context => {
  const t = rig(context);
  for (let index = 0; index < 3; index++) t.images.generating.add(crypto.randomUUID());
  const refused = await t.create();
  assert.equal(refused.status, 429);
  assert.deepEqual(await refused.json(), {
    error: '同时生成的图片已到账号上限，请等其中一张完成后再提交；本次未扣积分。',
    reason: 'account_limit'
  });
  assert.equal(t.calls.length, 0);
  assert.equal(t.ledger.reserved, 0);
  assert.equal(t.holds.size, 0);
  assert.deepEqual(t.env.RELAY_TASKS.rows(t.name, "SELECT name FROM sqlite_master WHERE type='table'"), []);
  assert.equal(t.env.RELAY_TASKS.alarmAt(t.name), null);
  assert.equal((await t.send()).status, 404);
  t.images.generating.delete([...t.images.generating][0]);
  assert.equal((await t.create()).status, 202);
  await t.settled();
  assert.equal((await t.send('POST', '/confirm')).status, 204);
  assert.equal(t.calls.length, 1);
  assert.equal(t.ledger.charges, 1);
});
test('图片生成好就让出名额，不等设备取回，积分等取走才扣', async context => {
  const t = rig(context);
  const sent = reports(context, t);
  await t.create();
  assert.ok(t.images.generating.has(t.id));
  await t.settled();
  assert.deepEqual(sent, [{ p_task: t.id }]);
  assert.equal(t.images.generating.size, 0);
  assert.equal(t.ledger.reserved, 3);
  // 写成以后不再重试：闹钟只剩到期清理
  assert.ok(t.env.RELAY_TASKS.alarmAt(t.name) > Date.now() + 23 * 60 * 60 * 1000);
  await t.env.RELAY_TASKS.alarm(t.name);
  assert.equal(sent.length, 1);
  assert.equal((await t.send('GET', '/result')).status, 200);
  assert.equal((await t.send('POST', '/confirm')).status, 204);
});
test('数据库连不上时每 30 秒再让一次名额，直到写成', async context => {
  const t = rig(context);
  let respond;
  const sent = reports(
    context,
    t,
    () =>
      new Promise((_, reject) => {
        respond = () => reject(new Error('database unavailable'));
      })
  );
  await t.create();
  while (!sent.length) await new Promise(resolve => setTimeout(resolve, 1));
  // 数据库还没有回答，页面已经能看到图片生成好
  assert.equal((await (await t.send()).json()).status, 'received');
  respond();
  await t.settled();
  assert.ok(t.images.generating.has(t.id));
  assert.ok(t.env.RELAY_TASKS.alarmAt(t.name) <= Date.now() + 30_000);
  const recovered = reports(context, t);
  await t.env.RELAY_TASKS.alarm(t.name);
  assert.equal(recovered.length, 1);
  assert.equal(t.images.generating.size, 0);
  assert.ok(t.env.RELAY_TASKS.alarmAt(t.name) > Date.now() + 23 * 60 * 60 * 1000);
});
test('让名额的请求还没有回答也能取走结果：扣费时一起让出，之后不再重试', async context => {
  const t = rig(context);
  let respond;
  const sent = reports(
    context,
    t,
    () =>
      new Promise((_, reject) => {
        respond = () => reject(new Error('database unavailable'));
      })
  );
  await t.create();
  while (!sent.length) await new Promise(resolve => setTimeout(resolve, 1));
  assert.equal((await t.send('GET', '/result')).status, 200);
  assert.equal(t.images.generating.size, 0);
  respond();
  await t.settled();
  await t.env.RELAY_TASKS.alarm(t.name);
  assert.equal(sent.length, 1);
  assert.equal(t.ledger.charges, 1);
});
test('还没让出名额就已经确认扣费的，不再重试', async context => {
  const t = rig(context);
  const sent = reports(context, t, () => Promise.reject(new Error('database unavailable')));
  await t.create();
  await t.settled();
  assert.equal((await t.send('POST', '/confirm')).status, 204);
  assert.equal(t.images.generating.size, 0);
  await t.env.RELAY_TASKS.alarm(t.name);
  assert.equal(sent.length, 1);
  assert.ok(t.env.RELAY_TASKS.alarmAt(t.name) > Date.now() + 23 * 60 * 60 * 1000);
});
test('看门狗把任务恢复成可取回时也让出名额；数据库里已经没有这笔时不再重试', async context => {
  let respond;
  const t = rig(
    context,
    () =>
      new Promise(resolve => {
        respond = resolve;
      })
  );
  const sent = reports(context, t);
  await t.create();
  t.env.RELAY_TASKS.reset(t.name);
  respond(Response.json({ data: [{ b64_json: pixels }] }));
  await t.settled();
  assert.equal(sent.length, 0);
  t.holds.delete(t.id);
  await t.env.RELAY_TASKS.alarm(t.name);
  assert.equal((await (await t.send()).json()).status, 'received');
  assert.equal(sent.length, 1);
  assert.ok(t.env.RELAY_TASKS.alarmAt(t.name) > Date.now() + 23 * 60 * 60 * 1000);
});
test('升级前接的图片不占名额，生成结束也不去让名额', async context => {
  let respond;
  const t = rig(
    context,
    () =>
      new Promise(resolve => {
        respond = resolve;
      })
  );
  const sent = reports(context, t);
  await t.create();
  t.env.RELAY_TASKS.exec(t.name, 'ALTER TABLE relay_task DROP COLUMN generation_report');
  respond(Response.json({ data: [{ b64_json: pixels }] }));
  await t.settled();
  assert.equal((await (await t.send()).json()).status, 'received');
  await t.env.RELAY_TASKS.alarm(t.name);
  assert.deepEqual(sent, []);
});
/** 取走结果以后，用户能走的每一条不付钱的路。 */
const refunds = {
  放弃: async t => assert.equal((await t.send('POST', '/discard')).status, 409),
  删除: async t => assert.equal((await t.send('DELETE')).status, 204),
  放着等过期: async (t, context) => {
    const created = Date.now();
    context.mock.method(Date, 'now', () => created + 24 * 60 * 60 * 1000 + 1);
    await t.env.RELAY_TASKS.alarm(t.name);
    assert.equal((await t.send()).status, 404);
  }
};
for (const [way, refund] of Object.entries(refunds))
  test(`结果取走以后再${way}，积分不退`, async context => {
    const t = rig(context);
    await t.create();
    await t.settled();
    assert.equal((await t.send('GET', '/result')).status, 200);
    await refund(t, context);
    assert.deepEqual([t.ledger.balance, t.ledger.reserved, t.ledger.charges], [7, 0, 1]);
  });
test('没有取走的结果，删除后积分全退', async context => {
  const t = rig(context);
  await t.create();
  await t.settled();
  assert.equal((await t.send('DELETE')).status, 204);
  assert.deepEqual([t.ledger.balance, t.ledger.reserved, t.ledger.charges], [10, 0, 0]);
});
test('扣不成就不交出结果；账本恢复后再取一次，只扣一次', async context => {
  const t = rig(context);
  await t.create();
  await t.settled();
  let unavailable = true;
  context.mock.method(globalThis, 'fetch', (input, init) => {
    if (String(input).endsWith('/media_settle_credits') && unavailable) throw new Error('ledger unavailable');
    return t.backendFetch(input, init);
  });
  const refused = await t.send('GET', '/result');
  assert.equal(refused.status, 502);
  assert.ok(refused.headers.get('content-type').includes('application/json'));
  assert.equal(t.ledger.charges, 0);
  unavailable = false;
  assert.equal((await t.send('GET', '/result')).status, 200);
  assert.equal((await t.send('GET', '/result')).status, 200);
  assert.equal(t.ledger.charges, 1);
});
test('账本已经退回的，不再交出结果', async context => {
  const t = rig(context);
  await t.create();
  await t.settled();
  t.holds.get(t.id).state = 'released';
  assert.equal((await t.send('GET', '/result')).status, 409);
  assert.equal(t.ledger.charges, 0);
});
const broken = Buffer.from(pixels, 'base64');
for (const [label, answer, status] of [
  ['没有图片', { data: [] }, 'needs_review'],
  ['不是图片', { data: [{ b64_json: 'bm90IGFuIGltYWdl' }] }, 'needs_review'],
  ['图片只传来一半', { data: [{ b64_json: broken.subarray(0, 50).toString('base64') }] }, 'needs_review'],
  ['画幅和选的不一样', { data: [{ b64_json: fixtureImage(1536, 1024) }] }, 'needs_review'],
  ['供应商在 200 里说出错了', { error: { code: 500 } }, 'needs_review'],
  ['给的链接不是 https', { data: [{ url: 'http://cdn.example.test/a.png' }] }, 'needs_review']
])
  test(`生成的图不能交付（${label}）：不存、不扣费，积分马上退回`, async context => {
    const t = rig(context, async () => Response.json(answer));
    await t.create();
    await t.settled();
    assert.equal((await (await t.send()).json()).status, status);
    assert.equal((await t.send('GET', '/result')).status, 409);
    assert.equal(t.env.RELAY_RESULTS.objects.size, 0);
    assert.deepEqual([t.ledger.balance, t.ledger.reserved, t.ledger.charges], [10, 0, 0]);
    assert.equal(t.calls.length, 1);
  });
const link = 'https://cdn.example.test/original.png';
const linked = download => async url => (url === link ? download() : Response.json({ data: [{ url: link }] }));
test('供应商只给链接时由服务端下载，不带凭据，交给用户的是图片本身', async context => {
  const t = rig(
    context,
    linked(() => new Response(broken))
  );
  await t.create();
  await t.settled();
  assert.equal(t.calls.length, 2);
  assert.equal(t.calls[1].init.headers, undefined);
  assert.equal(t.calls[1].init.redirect, 'manual');
  const plain = await openRelayResult(
    await relayResultKey(t.token, t.id, 'decrypt'),
    new Uint8Array(await (await t.send('GET', '/result')).arrayBuffer())
  );
  assert.deepEqual(JSON.parse(new TextDecoder().decode(plain)), { data: [{ b64_json: pixels }] });
  assert.equal(t.ledger.charges, 1);
});
for (const [label, download] of [
  ['已经失效', () => new Response('expired', { status: 403 })],
  ['跳转到别处', () => new Response(null, { status: 302, headers: { location: 'https://internal.example.test/' } })],
  ['连不上', () => Promise.reject(new TypeError('network'))],
  ['下载下来是坏图', () => new Response(broken.subarray(0, 50))]
])
  test(`供应商给的链接${label}时不扣费，积分马上退回`, async context => {
    const t = rig(context, linked(download));
    await t.create();
    await t.settled();
    assert.equal((await (await t.send()).json()).status, 'needs_review');
    assert.deepEqual([t.ledger.balance, t.ledger.reserved, t.ledger.charges], [10, 0, 0]);
    assert.equal(t.calls.length, 2);
  });
