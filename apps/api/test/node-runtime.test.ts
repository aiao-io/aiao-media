import { createRelayTaskToken, openRelayResult, relayResultKey, relayTaskTokenHash } from '@aiao-media/api-contracts';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { TestContext } from 'node:test';
import { test } from 'node:test';
import { fixtureImage, platformFixture } from '../scripts/fixtures/platform-fixture.ts';
import worker from '../src/local-first-worker.ts';
import { fixtureMediaEnvironment, fixtureWav } from '../src/media-fixtures.ts';
import { nodeMediaInputs } from '../src/node-media-inputs.ts';
import { NodeRelayRuntime } from '../src/node-runtime.ts';
import type { WorkerRequest } from '../src/worker-env.ts';

const origin = 'https://47.103.117.118';
const provider = 'https://provider.example.test/v1';
const body = { model: 'standard', prompt: 'private prompt', n: 1, size: '1024x1024' };
const busy = { error: '服务器正忙，请稍后再提交；本次未扣积分。', reason: 'server_busy' };

const pixels = fixtureImage();
async function fixture(
  context: TestContext,
  request: WorkerRequest = async () => Response.json({ data: [{ b64_json: pixels }] }),
  limits: { maxConcurrent?: number; maxResultBytes?: number } = {}
) {
  const directory = await mkdtemp(join(tmpdir(), 'aiao-node-runtime-'));
  const platform = platformFixture();
  context.mock.method(globalThis, 'fetch', platform.backendFetch);
  const runtime = new NodeRelayRuntime({ directory, request, env: platform.env, ...limits });
  await runtime.start();
  const id = crypto.randomUUID();
  const token = createRelayTaskToken();
  const env = { ...platform.env, ...runtime.bindings(), ALLOWED_PROVIDER_BASE_URLS: JSON.stringify([provider]) };
  const send = (method: string, suffix = '', taskId = id, taskToken = token, payload: unknown = body) =>
    worker.fetch(
      new Request(`${origin}/api/relay/tasks/${taskId}${suffix}`, {
        method,
        headers: {
          origin,
          authorization: 'Bearer fixture-session',
          'content-type': 'application/json',
          'x-provider-base': provider,
          'x-relay-task-token': taskToken
        },
        ...(method === 'PUT' ? { body: JSON.stringify(payload) } : {})
      }),
      env
    );
  return {
    directory,
    platform,
    runtime,
    id,
    token,
    env,
    send,
    async dispose() {
      await runtime.close();
      await rm(directory, { recursive: true, force: true });
    }
  };
}

test('国内任务持久化密文与状态，重启后可取回，同标识重放不再调用上游', async context => {
  let calls = 0;
  const t = await fixture(context, async () => {
    calls++;
    return Response.json({ data: [{ b64_json: pixels }] });
  });
  try {
    assert.equal((await t.send('PUT')).status, 202);
    await t.runtime.settled();
    assert.equal(((await (await t.send('GET')).json()) as { status: string }).status, 'received');
    assert.deepEqual(t.platform.holds.get(t.id), {
      state: 'reserved',
      cost: 3,
      usage: ['text-to-image', 'standard', '平台生图']
    });
    await t.send('PUT');
    assert.equal(calls, 1);
    await t.runtime.close();
    const restarted = new NodeRelayRuntime({
      directory: t.directory,
      env: t.platform.env,
      request: async () => {
        throw new Error('must not retry');
      }
    });
    await restarted.start();
    try {
      const response = await worker.fetch(
        new Request(`${origin}/api/relay/tasks/${t.id}/result`, {
          headers: { 'x-relay-task-token': t.token }
        }),
        restarted.bindings()
      );
      assert.equal(response.status, 200);
      const bytes = new Uint8Array(await response.arrayBuffer());
      const plain = await openRelayResult(await relayResultKey(t.token, t.id, 'decrypt'), bytes);
      assert.equal(JSON.parse(new TextDecoder().decode(plain)).data[0].b64_json, pixels);
      const stored = Buffer.concat(
        await Promise.all([
          readFile(join(t.directory, 'tasks', `${t.id}.sqlite`)),
          readFile(join(t.directory, 'results', `${t.id}.bin`))
        ])
      ).toString('latin1');
      for (const secret of ['fixture-model-private', 'fixture-session', 'private prompt', pixels, t.token])
        assert.ok(!stored.includes(secret));
    } finally {
      await restarted.close();
    }
  } finally {
    await t.dispose();
  }
});

test('退出前等在途任务做完：期间查询照常，新任务不再接收', async context => {
  let respond!: (response: Response) => void;
  const upstream = new Promise<Response>(resolve => (respond = resolve));
  const t = await fixture(context, () => upstream);
  try {
    assert.equal((await t.send('PUT')).status, 202);
    let drained = false;
    const draining = t.runtime.drain().then(() => {
      drained = true;
    });
    assert.equal(((await (await t.send('GET')).json()) as { status: string }).status, 'dispatched');
    const refused = await t.runtime
      .get(crypto.randomUUID())
      .fetch('https://relay.internal/dispatch', { method: 'PUT', body: '{}' });
    assert.equal(refused.status, 429);
    assert.deepEqual(await refused.json(), busy);
    assert.equal(drained, false);
    respond(Response.json({ data: [{ b64_json: pixels }] }));
    await draining;
    assert.equal(((await (await t.send('GET')).json()) as { status: string }).status, 'received');
  } finally {
    await t.dispose();
  }
});

test('启动恢复逾期在途任务为待核对，不重新调用供应商', async context => {
  const t = await fixture(context);
  try {
    await t.runtime.close();
    const db = new DatabaseSync(join(t.directory, 'tasks', `${t.id}.sqlite`));
    db.exec(
      'CREATE TABLE relay_task (task_id TEXT PRIMARY KEY, token_hash TEXT, fingerprint TEXT, status TEXT, upstream_status INTEGER, created_at INTEGER, updated_at INTEGER)'
    );
    db.prepare('INSERT INTO relay_task VALUES (?,?,?, ?,NULL,?,?)').run(
      t.id,
      await relayTaskTokenHash(t.token),
      'fingerprint',
      'dispatched',
      Date.now() - 220_000,
      Date.now()
    );
    db.exec('CREATE TABLE relay_alarm (id INTEGER PRIMARY KEY, at INTEGER)');
    db.prepare('INSERT INTO relay_alarm VALUES (1,?)').run(Date.now() - 1);
    db.close();
    const restarted = new NodeRelayRuntime({
      directory: t.directory,
      env: t.platform.env,
      request: async () => {
        throw new Error('must not retry');
      }
    });
    await restarted.start();
    try {
      const response = await worker.fetch(
        new Request(`${origin}/api/relay/tasks/${t.id}`, { headers: { 'x-relay-task-token': t.token } }),
        restarted.bindings()
      );
      assert.equal(((await response.json()) as { status: string }).status, 'needs_review');
    } finally {
      await restarted.close();
    }
  } finally {
    await t.dispose();
  }
});

test('未存在任务的读取不创建数据库，第二个进程不能共享同一任务目录', async context => {
  const t = await fixture(context);
  try {
    assert.equal((await t.send('GET')).status, 404);
    assert.deepEqual(await readdir(join(t.directory, 'tasks')), []);
    const second = new NodeRelayRuntime({ directory: t.directory });
    await assert.rejects(second.start(), /locked/);
    await second.close();
  } finally {
    await t.dispose();
  }
});

test('容量在派发前限制，删除后封存阻止重发，错误令牌不能读取', async context => {
  const finishes: ((response: Response) => void)[] = [];
  const t = await fixture(
    context,
    () =>
      new Promise<Response>(resolve => {
        finishes.push(resolve);
      }),
    { maxConcurrent: 2 }
  );
  try {
    assert.equal((await t.send('PUT')).status, 202);
    assert.equal((await t.send('PUT', '', crypto.randomUUID())).status, 202);
    const waiting = crypto.randomUUID();
    const refused = await t.send('PUT', '', waiting);
    assert.equal(refused.status, 429);
    assert.deepEqual(await refused.json(), busy);
    assert.equal((await t.send('GET', '', t.id, createRelayTaskToken())).status, 404);
    for (const finish of finishes.splice(0)) finish(Response.json({ data: [] }));
    await t.runtime.settled();
    // 服务器忙时没有留下任何东西，同一个标识之后照常接单
    assert.equal((await t.send('PUT', '', waiting)).status, 202);
    for (const finish of finishes.splice(0)) finish(Response.json({ data: [] }));
    await t.runtime.settled();
    assert.equal((await t.send('DELETE')).status, 204);
    assert.equal((await t.send('PUT')).status, 409);
  } finally {
    for (const finish of finishes) finish(Response.json({ data: [] }));
    await t.dispose();
  }
});

test('总数满了才拒绝：三张图片占满账号上限后，别的任务还能进来，第五个说明服务器忙', async context => {
  const finishes: ((response: Response) => void)[] = [];
  const t = await fixture(context, () => new Promise<Response>(resolve => finishes.push(resolve)), {
    maxConcurrent: 4
  });
  try {
    t.platform.ledger.balance = 100;
    const ids = Array.from({ length: 3 }, () => crypto.randomUUID());
    for (const id of ids) assert.equal((await t.send('PUT', '', id)).status, 202);
    const limited = await t.send('PUT');
    assert.equal(limited.status, 429);
    assert.equal(((await limited.json()) as { reason: string }).reason, 'account_limit');
    // 到账号上限的那一次不占总数，也不留文件
    assert.deepEqual((await readdir(join(t.directory, 'tasks'))).sort(), ids.map(id => `${id}.sqlite`).sort());
    t.platform.images.limit = 10;
    assert.equal((await t.send('PUT')).status, 202);
    const refused = await t.send('PUT', '', crypto.randomUUID());
    assert.equal(refused.status, 429);
    assert.deepEqual(await refused.json(), busy);
  } finally {
    for (const finish of finishes) finish(Response.json({ data: [] }));
    await t.dispose();
  }
});

test('同一个标识连着提交两次，第一次碰到账号上限，第二次照常判断，不变成服务出错', async context => {
  const t = await fixture(context, undefined, { maxConcurrent: 1 });
  try {
    t.platform.images.limit = 0;
    const both = await Promise.all([t.send('PUT'), t.send('PUT')]);
    assert.deepEqual(
      await Promise.all(both.map(async response => [response.status, (await response.json()) as object])),
      Array.from({ length: 2 }, () => [
        429,
        { error: '同时生成的图片已到账号上限，请等其中一张完成后再提交；本次未扣积分。', reason: 'account_limit' }
      ])
    );
    assert.deepEqual(await readdir(join(t.directory, 'tasks')), []);
    // 第一次被拒以后正好有人让出名额：第二次接单，而且算进总数
    context.mock.method(globalThis, 'fetch', async (input: string, init: RequestInit) => {
      const answer = await t.platform.backendFetch(input, init);
      if (input.endsWith('/media_reserve_generation')) t.platform.images.limit = 1;
      return answer;
    });
    const [first, second] = await Promise.all([t.send('PUT'), t.send('PUT')]);
    assert.deepEqual([first.status, second.status].sort(), [202, 429]);
    await t.runtime.settled();
    assert.equal((await t.send('GET', '/result')).status, 200);
  } finally {
    await t.dispose();
  }
});

const video = {
  kind: 'video',
  operation: 'text-to-video',
  providerInstanceId: '10000000-0000-4000-8000-000000000004',
  providerRevision: 1,
  modelId: 'fixture-video',
  prompt: 'fixture video',
  parameters: { ratio: '16:9', durationSeconds: 5, resolution: '768P' }
};
test('暂存空间按每种结果允许的最大体积预留，不是一律按图片算', async context => {
  const finishes: ((response: Response) => void)[] = [];
  const t = await fixture(context, () => new Promise<Response>(resolve => finishes.push(resolve)), {
    maxConcurrent: 10,
    maxResultBytes: 100 * 1024 * 1024
  });
  try {
    t.platform.ledger.balance = 1000;
    Object.assign(t.platform.env, fixtureMediaEnvironment());
    Object.assign(t.env, t.platform.env);
    assert.equal((await t.send('PUT', '', crypto.randomUUID(), t.token, video)).status, 202);
    // 视频预留 64 MiB，剩下的放得下一张图片（24 MiB），放不下两张
    assert.equal((await t.send('PUT')).status, 202);
    const refused = await t.send('PUT', '', crypto.randomUUID());
    assert.equal(refused.status, 429);
    assert.deepEqual(await refused.json(), busy);
  } finally {
    for (const finish of finishes) finish(new Response('unavailable', { status: 503 }));
    await t.dispose();
  }
});

test('同一个标识先提交图片被拒、接着改成视频：预留的空间跟着变大，放不下就说明服务器忙', async context => {
  for (const [space, outcome] of [
    [100, 202],
    [50, 429]
  ]) {
    const finishes: ((response: Response) => void)[] = [];
    const t = await fixture(context, () => new Promise<Response>(resolve => finishes.push(resolve)), {
      maxConcurrent: 10,
      maxResultBytes: space * 1024 * 1024
    });
    try {
      t.platform.ledger.balance = 1000;
      t.platform.images.limit = 0;
      Object.assign(t.platform.env, fixtureMediaEnvironment());
      Object.assign(t.env, t.platform.env);
      // 图片正在申请名额时才发视频。两个一起发的话先后不定，视频先到时图片得到的是「标识已被用过」
      let changing: Promise<Response> | undefined;
      context.mock.method(globalThis, 'fetch', (input: string, init: RequestInit) => {
        if (input.endsWith('/media_reserve_generation')) changing ??= t.send('PUT', '', t.id, t.token, video);
        return t.platform.backendFetch(input, init);
      });
      const image = await t.send('PUT');
      assert.equal(((await image.json()) as { reason: string }).reason, 'account_limit');
      assert.equal((await changing)?.status, outcome);
      // 视频占着 64 MiB 时，100 MiB 里放不下第二个
      const second = await t.send('PUT', '', crypto.randomUUID(), t.token, video);
      assert.deepEqual([second.status, await second.json()], [429, busy]);
    } finally {
      for (const finish of finishes) finish(new Response('unavailable', { status: 503 }));
      await t.dispose();
    }
  }
});

test('重启后补上没写成的让出名额；这时数据库没有回应，也不占接单的总数', async context => {
  const t = await fixture(context);
  try {
    let answer: () => Promise<Response> = () => Promise.reject(new Error('database unavailable'));
    let reports = 0;
    context.mock.method(globalThis, 'fetch', (input: string, init: RequestInit) => {
      if (!input.endsWith('/media_finish_generation')) return t.platform.backendFetch(input, init);
      reports++;
      return answer();
    });
    assert.equal((await t.send('PUT')).status, 202);
    await t.runtime.settled();
    assert.equal(reports, 1);
    await t.runtime.close();
    const alarm = (at: number) => {
      const db = new DatabaseSync(join(t.directory, 'tasks', `${t.id}.sqlite`));
      db.prepare('UPDATE relay_alarm SET at=?').run(at);
      db.close();
    };
    alarm(Date.now() + 100);
    const restarted = new NodeRelayRuntime({
      directory: t.directory,
      env: t.platform.env,
      request: async () => Response.json({ data: [{ b64_json: pixels }] }),
      maxConcurrent: 1
    });
    await restarted.start();
    let respond!: (response: Response) => void;
    answer = () => new Promise(resolve => (respond = resolve));
    try {
      while (reports < 2) await new Promise(resolve => setTimeout(resolve, 10));
      answer = async () => Response.json({ state: 'reserved' });
      Object.assign(t.env, restarted.bindings());
      assert.equal((await t.send('PUT', '', crypto.randomUUID())).status, 202);
      respond(Response.json({ state: 'reserved' }));
      await restarted.settled();
      assert.equal(reports, 3);
    } finally {
      await restarted.close();
    }
  } finally {
    await t.dispose();
  }
});

test('退出时不再开始新的收尾：到点的闹钟留到下次启动', async context => {
  const t = await fixture(context);
  try {
    let reports = 0;
    context.mock.method(globalThis, 'fetch', (input: string, init: RequestInit) => {
      if (!input.endsWith('/media_finish_generation')) return t.platform.backendFetch(input, init);
      reports++;
      return Promise.reject(new Error('database unavailable'));
    });
    assert.equal((await t.send('PUT')).status, 202);
    await t.runtime.settled();
    assert.equal(reports, 1);
    context.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
    // 重排一次闹钟，让它归模拟的时钟管
    await t.runtime.close();
    const restarted = new NodeRelayRuntime({ directory: t.directory, env: t.platform.env });
    await restarted.start();
    try {
      context.mock.timers.tick(31_000);
      await restarted.settled();
      assert.equal(reports, 2);
      const draining = restarted.drain();
      context.mock.timers.tick(31_000);
      await draining;
      await restarted.settled();
      assert.equal(reports, 2);
    } finally {
      await restarted.close();
    }
    const db = new DatabaseSync(join(t.directory, 'tasks', `${t.id}.sqlite`), { readOnly: true });
    assert.equal(db.prepare('SELECT count(*) AS alarms FROM relay_alarm').get()!['alarms'], 1);
    db.close();
  } finally {
    context.mock.timers.reset();
    await t.dispose();
  }
});

test('重启时清掉只剩空壳的任务文件', async context => {
  const t = await fixture(context);
  try {
    await t.runtime.close();
    const path = join(t.directory, 'tasks', `${t.id}.sqlite`);
    const db = new DatabaseSync(path);
    db.exec('CREATE TABLE relay_alarm (id INTEGER PRIMARY KEY, at INTEGER)');
    db.close();
    const restarted = new NodeRelayRuntime({ directory: t.directory, env: t.platform.env });
    await restarted.start();
    try {
      assert.deepEqual(await readdir(join(t.directory, 'tasks')), []);
    } finally {
      await restarted.close();
    }
  } finally {
    await t.dispose();
  }
});

test('退出时正在接单的那一个也要等它做完', async context => {
  const t = await fixture(context);
  try {
    let resume!: () => void;
    const reserving = new Promise<void>(entered =>
      context.mock.method(globalThis, 'fetch', async (input: string, init: RequestInit) => {
        if (input.endsWith('/media_reserve_generation')) {
          entered();
          await new Promise<void>(resolve => (resume = resolve));
        }
        return t.platform.backendFetch(input, init);
      })
    );
    const creating = t.send('PUT');
    await reserving;
    let drained = false;
    const draining = t.runtime.drain().then(() => (drained = true));
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(drained, false);
    resume();
    assert.equal((await creating).status, 202);
    await draining;
    assert.equal(((await (await t.send('GET')).json()) as { status: string }).status, 'received');
  } finally {
    await t.dispose();
  }
});

test('重启清理写入中断的临时文件及逾期密文，磁盘预算不足时不派发', async context => {
  const t = await fixture(context);
  try {
    assert.equal((await t.send('PUT')).status, 202);
    await t.runtime.settled();
    await t.runtime.close();
    const db = new DatabaseSync(join(t.directory, 'tasks', `${t.id}.sqlite`));
    db.prepare('UPDATE relay_task SET created_at=?').run(Date.now() - 25 * 60 * 60 * 1000);
    db.prepare('UPDATE relay_alarm SET at=?').run(Date.now() - 1);
    db.close();
    await writeFile(join(t.directory, 'results', `${t.id}.${crypto.randomUUID()}.pending`), 'encrypted-partial');
    const restarted = new NodeRelayRuntime({
      directory: t.directory,
      env: t.platform.env,
      maxResultBytes: 0,
      request: async () => {
        throw new Error('must not dispatch');
      }
    });
    await restarted.start();
    try {
      assert.deepEqual(await readdir(join(t.directory, 'results')), []);
      assert.deepEqual(await readdir(join(t.directory, 'tasks')), []);
      const refused = await restarted.fetch(
        crypto.randomUUID(),
        new Request('https://relay-task.internal/', { method: 'PUT' })
      );
      assert.equal(refused.status, 429);
      assert.deepEqual(await refused.json(), busy);
    } finally {
      await restarted.close();
    }
  } finally {
    await t.dispose();
  }
});

test('国内 ASR 上传、派发、领取与结算共用临时输入，消费后不保留 WAV', async context => {
  const wav = fixtureWav(200);
  const calls: RequestInit[] = [];
  const t = await fixture(context, async (_url, init) => {
    calls.push(init);
    return Response.json({ text: '转写结果' });
  });
  try {
    Object.assign(t.platform.env, fixtureMediaEnvironment());
    Object.assign(t.env, t.platform.env);
    const uploaded = await worker.fetch(
      new Request(origin + '/api/media/inputs', {
        method: 'POST',
        headers: { origin, authorization: 'Bearer fixture-session', 'content-type': 'audio/wav' },
        body: wav
      }),
      t.env
    );
    assert.equal(uploaded.status, 201);
    const input = (await uploaded.json()) as { id: string };
    const data = {
      kind: 'audio',
      operation: 'speech-to-text',
      providerInstanceId: '10000000-0000-4000-8000-000000000002',
      providerRevision: 1,
      modelId: 'fixture-asr',
      language: 'zh-CN',
      input
    };
    assert.equal((await t.send('PUT', '', t.id, t.token, data)).status, 202);
    await t.runtime.settled();
    assert.equal(calls.length, 1);
    const form = calls[0].body;
    assert.ok(form instanceof FormData);
    const file = form.get('file');
    assert.ok(file instanceof Blob);
    assert.deepEqual(new Uint8Array(await file.arrayBuffer()), wav);
    assert.equal((await t.send('GET', '/result')).status, 200);
    assert.equal((await t.send('POST', '/confirm')).status, 204);
    assert.equal(t.platform.ledger.charges, 1);
    assert.equal(await t.env.MEDIA_INPUTS!.head('inputs/' + input.id), null);
    assert.equal((await t.send('PUT', '', crypto.randomUUID(), t.token, data)).status, 400);
    assert.equal(calls.length, 1);
  } finally {
    await t.dispose();
  }
});

test('无任务的临时 WAV 到期自动回收容量，关闭时丢弃剩余输入', async context => {
  const now = Date.now();
  context.mock.timers.enable({ apis: ['Date', 'setTimeout'], now });
  const inputs = nodeMediaInputs(4);
  const store = inputs.store;
  const put = (key: string) =>
    store.put(key, new Uint8Array(4), {
      httpMetadata: { contentType: 'audio/wav' },
      customMetadata: { ownerId: 'fixture', expiresAt: new Date(Date.now() + 600000).toISOString() }
    });
  await put('first');
  await assert.rejects(put('second'), /已满/);
  context.mock.timers.tick(600000);
  await put('second');
  assert.equal(await store.get('first'), null);
  assert.equal((await store.head('second'))?.size, 4);
  inputs.close();
  assert.equal(await store.head('second'), null);
});
