/**
 * 图片模型和音视频能力在真的 PostgreSQL、PostgREST 和命令服务上的验收（MEDIA-US-310，页面以外的部分）。
 *
 * 自己起一套环境，和 acceptance.test.mjs 互不影响：工作台要从只登记过提示词模板的编号 1 开始。
 * 各条按先后执行，前面的建好数据，后面的接着用。只有供应商是假的（AC3），其余都是真的服务和真的 API 代码。
 *
 * 要先启动 Docker。用法：pnpm nx run aiao-media-workbench:stack-test
 */
import { createRelayTaskToken, openRelayResult, relayResultKey } from '@aiao-media/api-contracts';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { fixtureImage } from '../../../api/scripts/fixtures/platform-fixture.ts';
import api from '../../../api/src/local-first-worker.ts';
import { NodeRelayRuntime } from '../../../api/src/node-runtime.ts';
import {
  account,
  addMember,
  adjustCredits,
  check,
  command,
  current,
  denied,
  editor,
  initSettings,
  owner,
  publicTemplates,
  refusedRun,
  restart,
  roles,
  root,
  rows,
  rpc,
  run,
  servicePassword,
  serviceRole,
  supabase,
  teamId,
  useStack,
  value
} from './stack.mjs';
import { template } from './template.mjs';

useStack();

/** 出现在哪里都认得出来的地址和密钥。每一个都要在 AC11 里搜。 */
const marker = 'marker7f3a9c';
const secrets = {
  main: { url: `https://main-${marker}.example.test/v1`, key: `sk-main-${marker}` },
  spare: { url: `https://spare-${marker}.example.test/v1`, key: `sk-spare-${marker}` }
};
const people = {};
/** 浏览器和命令行收到过的全部内容，AC11 里一起搜。 */
const seen = [];

const apiEnvironment = {
  MEDIA_SUPABASE_URL: supabase.url,
  MEDIA_SUPABASE_ANON_KEY: supabase.env.ANON_KEY,
  MEDIA_SUPABASE_SERVICE_ROLE_KEY: supabase.env.SERVICE_ROLE_KEY
};
const origin = 'http://127.0.0.1:4300';
async function apiGet(path) {
  const response = await api.fetch(new Request(`${origin}${path}`), apiEnvironment);
  const text = await response.text();
  seen.push(text);
  assert.equal(response.status, 200, text);
  return JSON.parse(text);
}
/** 用户端选得到的图片模型和音视频能力，经 API 自己的代码读。 */
const models = async () => (await apiGet('/api/models')).models;
const modelIds = async () => (await models()).map(({ id }) => id);
const capabilities = async () => (await apiGet('/api/media/capabilities')).capabilities;
const capabilityIds = async () => (await capabilities()).map(({ modelId }) => modelId);
const config = async () =>
  (await rows(`SELECT revision::int, models, capabilities FROM public.media_platform_configuration`))[0];

const call = async (person, name, args) => {
  const result = await rpc(person, name, args);
  seen.push(JSON.stringify(result));
  return result;
};
const setKey = (id, { url, key } = secrets.main, person = people.admin) =>
  call(person, 'media_console_set_credential', {
    p_connection: id,
    p_base_url: url,
    p_api_key: key,
    p_request_id: randomUUID()
  });
const clearKey = (id, person = people.admin) =>
  call(person, 'media_console_clear_credential', { p_connection: id, p_request_id: randomUUID() });
const keyPage = (person = people.admin) => call(person, 'media_console_credentials');
const connectionOf = async id => (await keyPage()).connections.find(item => item.id === id);

/** 各条检查共用的记录标识。 */
const ids = Object.fromEntries(
  ['main', 'spare', 'image', 'gemini', 'size', 'second', 'speech', 'voice', 'other', 'otherVoice'].map(name => [
    name,
    randomUUID()
  ])
);
const connection = (name, fields = {}) => ({
  entity: 'ProviderConnection',
  id: ids[name],
  fields: { name: `连接 ${name}`, key: name, ...fields }
});
const model = (id, key, fields = {}) => ({
  entity: 'ImageModel',
  id,
  fields: {
    name: `模型 ${key}`,
    key,
    connectionId: ids.main,
    upstreamModel: `upstream-${key}`,
    protocol: 'openai',
    credits: 3,
    visibility: 'public',
    ...fields
  }
});
const speech = (id, key, fields = {}) => ({
  entity: 'MediaCapability',
  id,
  fields: {
    name: `能力 ${key}`,
    modelKey: key,
    connectionId: ids.main,
    upstreamModel: `upstream-${key}`,
    operation: 'text-to-speech',
    protocol: 'minimax',
    path: '/t2a_v2',
    credits: 1,
    maxBytes: 8_388_608,
    maxDurationMs: 120_000,
    languages: 'zh-CN',
    speeds: '1',
    visibility: 'public',
    ...fields
  }
});
const voice = (id, capabilityId, voiceKey) => ({
  entity: 'CapabilityVoice',
  id,
  fields: { capabilityId, name: `音色 ${voiceKey}`, voiceKey }
});
const gone = id => ({ id, fields: null });

/** 从最新的主干开一条分支，改几条记录并推送。`fields` 为 null 是删除，已有的记录只写要改的字段。 */
async function edit(title, items, person = people.admin) {
  const own = editor(person);
  const branch = own.client.branch(title, await own.latest());
  const records = new Map(branch.records);
  for (const { id, fields } of items)
    if (fields) records.set(id, { ...records.get(id), ...fields });
    else records.delete(id);
  const added = new Map(items.filter(item => item.entity).map(({ id, entity }) => [id, entity]));
  await own.client.push(branch, records, title, added);
  return branch;
}
/** 改完直接合并，不经审核。 */
async function merge(title, items, person = people.admin) {
  return editor(person).client.mergeBranch(await edit(title, items, person), title);
}
/** 合并被数据库的发布函数拒绝，合并的人看得到 `message`。 */
const refusedBecause = message => error => {
  assert.equal(error.name, 'CommandRefused', String(error));
  const text = `${error.message} ${JSON.stringify(error.details)}`;
  seen.push(text);
  assert.match(text, message);
  return true;
};
/** 主干、目录、修订号和密钥，用来确认什么都没变。 */
const everything = async () =>
  JSON.stringify([
    await rows('SELECT entity, entity_id, fields FROM rx_team.records ORDER BY 1, 2'),
    await config(),
    await rows('SELECT kind, key, revision::int, public_id FROM media_private.publish_instances ORDER BY 1, 2'),
    await rows('SELECT connection_id, base_url, api_key FROM media_private.provider_credentials ORDER BY 1')
  ]);

/** 启用之前用旧页面配好的一个模型。 */
const legacy = {
  id: 'legacy',
  name: '旧页面配的模型',
  model: 'legacy-upstream',
  baseUrl: 'https://legacy.example.test/v1',
  apiKey: 'sk-legacy',
  credits: 1,
  protocol: 'openai'
};
const oldWrite = (person, revision, list) =>
  rpc(person, 'media_admin_platform_configuration_self_write', {
    p_revision: revision,
    p_request_id: randomUUID(),
    p_models: list,
    p_capabilities: null
  });

check('310 AC1：从只登记过提示词模板的编号 1 升到 2，先演练再登记，已有模板和目录不变，登记后才能建模型', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'aiao-media-capabilities-'));
  try {
    const schema = JSON.parse(await readFile(join(root, 'schema/collaboration-schema.json'), 'utf8'));
    assert.equal(schema.schemaVersion, 2);
    const first = join(directory, 'version-1.json');
    await writeFile(first, JSON.stringify({ ...schema, schemaVersion: 1, entities: schema.entities.slice(0, 1) }));

    people.admin = await account('admin');
    await run('install');
    await run('service-password', { ADMIN_SERVICE_PASSWORD: servicePassword });
    await run('init', initSettings(people.admin, { ADMIN_SCHEMA_FILE: first }));
    await restart();
    for (const role of ['editor', 'reviewer', 'merger']) {
      people[role] = await account(role);
      await addMember(people.admin, people[role], roles[role]);
    }
    await oldWrite(people.admin, 0, [legacy]);

    const versions = () =>
      rows(`SELECT b.schema_version AS registered, w.schema_version AS published
        FROM rx_team.workbenches b JOIN media_private.workbench w USING (team_id)`);
    const content = async () => [
      await rows('SELECT entity, entity_id, fields FROM rx_team.records ORDER BY 2'),
      await publicTemplates(),
      await modelIds()
    ];
    assert.deepEqual(await versions(), [{ registered: 1, published: 1 }]);
    const before = await content();
    assert.equal(before[0].length, 11);
    await assert.rejects(edit('还没登记', [connection('main')]), { name: 'CommandRefused' });
    assert.match(await refusedRun('enable-capabilities --dry-run'), /先运行 register-schema/);

    const release = { ADMIN_RELEASE_ID: 'capabilities' };
    assert.match(await run('register-schema --dry-run', release), /可以登记数据模式 2/);
    assert.deepEqual(await versions(), [{ registered: 1, published: 1 }]);
    assert.match(await run('register-schema', release), /已登记数据模式 2/);
    assert.deepEqual(await versions(), [{ registered: 2, published: 2 }]);
    assert.deepEqual(await content(), before);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
  await merge('建连接', [connection('main'), model(ids.image, 'standard', { position: 1 })]);
  // 还没启用：合并不改平台配置，旧页面照常能改
  assert.deepEqual(await modelIds(), ['legacy']);
});

check('310 AC14：演练说清启用前后各有多少、缺密钥的是哪些；启用后旧函数和直接写表都被拒，API 照常读', async () => {
  const before = await everything();
  const refusal = await refusedRun('enable-capabilities --dry-run');
  assert.match(refusal, /图片模型「模型 standard」（连接「连接 main」）/);
  assert.match(refusal, /全部撤下/);
  assert.equal(await everything(), before);
  await setKey(ids.main);
  const ready = await everything();
  const rehearsal = await run('enable-capabilities --dry-run');
  assert.match(rehearsal, /现在公开的是 1 个图片模型、0 项音视频能力[\s\S]*启用后是 1 个图片模型、0 项音视频能力/);
  assert.equal(await everything(), ready);
  assert.deepEqual(await modelIds(), ['legacy']);

  const output = await run('enable-capabilities');
  seen.push(refusal, rehearsal, output);
  assert.deepEqual(await modelIds(), ['standard']);
  const { revision } = await config();
  await assert.rejects(oldWrite(people.admin, revision, [legacy]), denied);
  await assert.rejects(
    rpc(people.admin, 'media_admin_platform_configuration_self_write', {
      p_revision: revision,
      p_request_id: randomUUID(),
      p_change: { action: 'disable', entry: {} }
    }),
    denied
  );
  const privileged = await serviceRole.rpc('media_admin_platform_configuration', {
    p_actor: people.admin.id,
    p_revision: revision,
    p_request_id: randomUUID(),
    p_models: [legacy],
    p_capabilities: null
  });
  assert.equal(privileged.error?.code, '42501');
  const table = serviceRole.from('media_platform_configuration');
  for (const { error } of [
    await table.update({ models: [] }).eq('id', 'default'),
    await table.delete().eq('id', 'default'),
    await table.insert({ id: 'default', revision: 1 })
  ])
    assert.equal(error?.code, '42501');
  assert.equal((await config()).revision, revision);
  assert.deepEqual(await modelIds(), ['standard']);
  assert.equal((await rpc(people.admin, 'media_console_account')).capabilities, true);
  assert.match(await run('verify'), /核对全部通过/);
  await restart();
});

check('310 AC2：编辑者新建连接、模型和语音合成并送审合并；密钥页写着缺密钥，它们不可选，其余照常', async () => {
  const [writer, reviewer, merger] = [people.editor, people.reviewer, people.merger].map(person => editor(person));
  const branch = await edit(
    '新供应商',
    [
      connection('spare'),
      model(ids.second, 'second', { connectionId: ids.spare, position: 2 }),
      speech(ids.speech, 'speech', { connectionId: ids.spare }),
      voice(ids.voice, ids.speech, 'voice-a')
    ],
    people.editor
  );
  const { pullId } = await writer.client.submit(branch, '新供应商');
  await reviewer.client.approve(pullId);
  await merger.client.merge(pullId);
  assert.deepEqual(await modelIds(), ['standard']);
  assert.deepEqual(await capabilityIds(), []);
  const spare = await connectionOf(ids.spare);
  assert.equal(spare.configured, false);
  assert.deepEqual(
    spare.waiting.map(({ kind, id, key }) => ({ kind, id, key })),
    [
      { kind: 'image-model', id: ids.second, key: 'second' },
      { kind: 'media-capability', id: ids.speech, key: 'speech' }
    ]
  );
});

check(
  '310 AC3（供应商是假的）：设好密钥立刻可选，不用再合并；用它生成一张图，请求带着新密钥，积分只扣一次',
  async () => {
    await setKey(ids.spare, secrets.spare);
    assert.deepEqual(await modelIds(), ['standard', 'second']);
    assert.deepEqual(await capabilityIds(), ['speech']);

    const { visitor = await account('visitor') } = people;
    people.visitor = visitor;
    await adjustCredits(people.admin, visitor);
    const requests = [];
    const directory = await mkdtemp(join(tmpdir(), 'aiao-media-relay-'));
    const runtime = new NodeRelayRuntime({
      directory,
      env: apiEnvironment,
      request: async (url, init) => {
        requests.push({ url: String(url), authorization: new Headers(init.headers).get('authorization') });
        return Response.json({ data: [{ b64_json: fixtureImage() }] });
      }
    });
    await runtime.start();
    try {
      const [taskId, token] = [randomUUID(), createRelayTaskToken()];
      const send = async (method, suffix = '', body) => {
        const response = await api.fetch(
          new Request(`${origin}/api/relay/tasks/${taskId}${suffix}`, {
            method,
            headers: {
              origin,
              authorization: `Bearer ${visitor.token}`,
              'content-type': 'application/json',
              'x-relay-task-token': token
            },
            ...(body && { body: JSON.stringify(body) })
          }),
          { ...apiEnvironment, ...runtime.bindings() }
        );
        return response;
      };
      const wanted = { model: 'second', prompt: '一只陶杯', n: 1, size: '1024x1024' };
      const started = await send('PUT', '', wanted);
      assert.equal(started.status, 202, await started.clone().text());
      seen.push(await started.text());
      // 同一个任务重发，不再调用供应商
      await send('PUT', '', wanted);
      await runtime.settled();
      assert.equal((await (await send('GET')).json()).status, 'received');
      const sealed = new Uint8Array(await (await send('GET', '/result')).arrayBuffer());
      const result = await openRelayResult(await relayResultKey(token, taskId, 'decrypt'), sealed);
      assert.equal(JSON.parse(new TextDecoder().decode(result)).data[0].b64_json, fixtureImage());
      for (let times = 0; times < 2; times++) assert.ok((await send('POST', '/confirm')).ok);
    } finally {
      await runtime.close();
      await rm(directory, { recursive: true, force: true });
    }
    assert.deepEqual(requests, [
      { url: `${secrets.spare.url}/images/generations`, authorization: `Bearer ${secrets.spare.key}` }
    ]);
    assert.deepEqual(
      await rows(`SELECT delta::int FROM public.media_credit_ledger WHERE user_id = $1 AND source = 'generation'`, [
        visitor.id
      ]),
      [{ delta: -3 }]
    );
  }
);

check('310 AC4：两个连接都有内容，清掉一个的密钥只有它的条目消失；重新设上以后标识不变、修订号更大', async () => {
  await merge('主连接也有语音', [speech(ids.other, 'other'), voice(ids.otherVoice, ids.other, 'voice-b')]);
  const stored = async () =>
    Object.fromEntries(
      (await config()).capabilities.map(item => [item.modelId, [item.providerInstanceId, item.providerRevision]])
    );
  assert.deepEqual((await capabilityIds()).sort(), ['other', 'speech']);
  const before = await stored();
  await clearKey(ids.spare);
  assert.deepEqual(await modelIds(), ['standard']);
  assert.deepEqual(await stored(), { other: before.other });
  await setKey(ids.spare, secrets.spare);
  const after = await stored();
  assert.deepEqual(after.other, before.other);
  assert.equal(after.speech[0], before.speech[0]);
  assert.ok(after.speech[1] > before.speech[1]);
  assert.deepEqual(await modelIds(), ['standard', 'second']);
});

check('310 AC5：删光自定义 Gemini 模型的画幅组合或语音合成的音色，合并被拒，指出是哪条，目录不变', async () => {
  await merge('加一个 Gemini', [
    model(ids.gemini, 'gemini', { protocol: 'gemini', position: 3 }),
    {
      entity: 'ImageModelOption',
      id: ids.size,
      fields: { modelId: ids.gemini, aspectRatio: '16:9', resolution: '1K', outputSize: '1376x768' }
    }
  ]);
  assert.deepEqual(await modelIds(), ['standard', 'second', 'gemini']);
  const before = await everything();
  await assert.rejects(
    merge('删光画幅', [gone(ids.size)]),
    refusedBecause(/图片模型「模型 gemini」至少要有一个画幅组合/)
  );
  await assert.rejects(
    merge('删光音色', [gone(ids.voice)]),
    refusedBecause(/音视频能力「能力 speech」至少要有一个音色/)
  );
  assert.equal(await everything(), before);
});

check('310 AC6：公开的图片模型超过 20 个、音视频能力超过 200 个，合并被拒并说明上限；刚好 200 项能发布', async () => {
  const many = (count, make) => Array.from({ length: count }, (_, index) => make(randomUUID(), index));
  const before = await everything();
  await assert.rejects(
    merge(
      '十八个模型',
      many(18, (id, index) => model(id, `extra-${index}`))
    ),
    refusedBecause(/公开的图片模型最多 20 个，现在有 21 个/)
  );
  const recognitions = many(199, (id, index) =>
    speech(id, `asr-${index}`, { operation: 'speech-to-text', path: '/speech_to_text', languages: null, speeds: null })
  );
  await assert.rejects(merge('太多能力', recognitions), refusedBecause(/公开的音视频能力最多 200 个，现在有 201 个/));
  assert.equal(await everything(), before);
  // 刚好 200 项能发布，在命令服务的时限以内
  const extra = recognitions.slice(0, 198);
  await merge('刚好 200 项', extra);
  assert.equal((await capabilities()).length, 200);
  await merge(
    '撤下',
    extra.map(({ id }) => gone(id))
  );
  assert.equal((await capabilities()).length, 2);
});

check('310 AC7：公开的模型缺协议、官方预设的型号不认识，送审后列出问题，批准和合并都被拒', async () => {
  const [writer, reviewer] = [editor(people.editor), editor(people.reviewer)];
  const before = await everything();
  for (const [title, fields, field] of [
    ['缺协议', { protocol: null }, 'protocol'],
    ['型号不认识', { preset: 'official', upstreamModel: 'not-a-model' }, 'upstreamModel']
  ]) {
    const branch = await edit(title, [model(randomUUID(), 'incomplete', fields)], people.editor);
    const { pullId, blockers } = await writer.client.submit(branch, title);
    assert.ok(blockers.includes('ext:checks'), blockers.join());
    const listed = error => {
      assert.equal(error.name, 'CommandRefused');
      assert.match(JSON.stringify(error.details), new RegExp(`"${field}"`));
      return true;
    };
    await assert.rejects(reviewer.client.approve(pullId), listed);
    await assert.rejects(editor(people.admin).client.merge(pullId), listed);
  }
  assert.equal(await everything(), before);
});

check('310 AC8（数据库部分）：密钥带空格或换行、地址不是 HTTPS、只填地址，都被拒，原来的密钥和目录不变', async () => {
  const before = await everything();
  const { main } = secrets;
  for (const [given, detail] of [
    [{ url: main.url, key: `${main.key} x` }, 'api_key_invalid'],
    [{ url: main.url, key: `${main.key}\n` }, 'api_key_invalid'],
    [{ url: `http://main-${marker}.example.test/v1`, key: main.key }, 'base_url_invalid'],
    [{ url: `https://new-${marker}.example.test/v1`, key: '' }, 'api_key_required'],
    [{ url: `https://new-${marker}.example.test/v1`, key: null }, 'api_key_required']
  ])
    await assert.rejects(setKey(ids.main, given), error => {
      assert.deepEqual([error.code, error.details, error.status], ['22023', detail, 400]);
      seen.push(JSON.stringify([error.message, error.details, error.hint]));
      return true;
    });
  assert.equal(await everything(), before);
});

check('310 AC10：只在分支上的连接不在密钥页，也设不了密钥；合并以后才出现', async () => {
  const id = randomUUID();
  const branch = await edit('草稿连接', [{ entity: 'ProviderConnection', id, fields: { name: '草稿', key: 'draft' } }]);
  assert.equal(await connectionOf(id), undefined);
  await assert.rejects(setKey(id), { code: 'PT404', status: 404 });
  await editor(people.admin).client.mergeBranch(branch, '草稿连接');
  assert.equal((await connectionOf(id)).configured, false);
  await merge('删掉草稿连接', [gone(id)]);
});

check('310 AC9：连接合并删除后密钥一起删掉，再建同标识的连接显示未配置', async () => {
  const stored = id =>
    value('SELECT count(*)::int FROM media_private.provider_credentials WHERE connection_id = $1', [id]);
  assert.equal(await stored(ids.spare), 1);
  await merge('撤掉备用供应商', [gone(ids.spare), gone(ids.second), gone(ids.speech), gone(ids.voice)]);
  assert.equal(await stored(ids.spare), 0);
  const again = randomUUID();
  await merge('再建一个', [{ entity: 'ProviderConnection', id: again, fields: { name: '连接 spare', key: 'spare' } }]);
  assert.equal((await connectionOf(again)).configured, false);
  assert.deepEqual(await modelIds(), ['standard', 'gemini']);
  ids.spare = again;
});

check('310 AC12：编辑者、审核者、合并者、普通账号和访客都读不了密钥页，也设不了', async () => {
  const args = { p_connection: ids.main, p_request_id: randomUUID() };
  const attempts = {
    media_console_credentials: {},
    media_console_set_credential: { ...args, p_base_url: secrets.main.url, p_api_key: secrets.main.key },
    media_console_clear_credential: args
  };
  const before = await everything();
  for (const [name, given] of Object.entries(attempts)) {
    for (const role of ['editor', 'reviewer', 'merger', 'visitor'])
      await assert.rejects(rpc(people[role], name, given), denied, `${role} ${name}`);
    const response = await fetch(`${supabase.url}/rest/v1/rpc/${name}`, {
      method: 'POST',
      headers: { apikey: supabase.env.ANON_KEY, 'content-type': 'application/json' },
      body: JSON.stringify(given)
    });
    assert.equal(response.status, 401, name);
    assert.equal((await serviceRole.rpc(name, given)).error?.code, '42501', name);
  }
  assert.equal(await everything(), before);
});

check('310 AC13：合并和改密钥同时进行，谁先谁后结果都带着两边的改动', async () => {
  const waiting = () => value(`SELECT count(*)::int FROM pg_locks WHERE locktype = 'advisory' AND NOT granted`);
  for (let round = 0; round < 6; round++) {
    const [name, key] = [`同时改 ${round}`, `sk-round-${round}-${marker}`];
    const branch = await edit(name, [{ id: ids.image, fields: { name } }]);
    // 先占住那把锁，等两个事务都排上队再放开：两边确实同时在进行，先后由排队的次序决定
    const holder = await owner.connect();
    let both;
    try {
      await holder.query('BEGIN');
      await holder.query("SELECT pg_advisory_xact_lock(hashtextextended('media-platform-configuration', 0))");
      const work = [
        () => editor(people.admin).client.mergeBranch(branch, name),
        () => setKey(ids.main, { url: secrets.main.url, key })
      ];
      if (round % 2) work.reverse();
      const started = [];
      for (const [index, start] of work.entries()) {
        started.push(start());
        for (let tries = 0; (await waiting()) <= index; tries++) {
          assert.ok(tries < 200, '没有排上队');
          await delay(25);
        }
      }
      both = Promise.all(started);
    } finally {
      await holder.query('COMMIT');
      holder.release();
    }
    await both;
    const item = (await config()).models.find(({ id }) => id === 'standard');
    assert.deepEqual([item.name, item.apiKey], [name, key], `第 ${round} 轮`);
  }
  // 不排队，直接一起发很多次
  for (let round = 0; round < 10; round++) {
    const [name, key] = [`一起改 ${round}`, `sk-burst-${round}-${marker}`];
    const branch = await edit(name, [{ id: ids.image, fields: { name } }]);
    await Promise.all([
      editor(people.admin).client.mergeBranch(branch, name),
      setKey(ids.main, { url: secrets.main.url, key })
    ]);
    const item = (await config()).models.find(({ id }) => id === 'standard');
    assert.deepEqual([item.name, item.apiKey], [name, key], `第 ${round} 轮`);
  }
  assert.match(await run('verify'), /核对全部通过/);
});

check(
  '310 AC11（浏览器存储以外）：接口应答、修改记录、变更请求、容器日志和命令服务读得到的表里都没有密钥和地址',
  async () => {
    const { admin } = people;
    seen.push(
      JSON.stringify(await rpc(admin, 'media_admin_platform_configuration_self_read')),
      JSON.stringify(await keyPage()),
      JSON.stringify(await rpc(admin, 'media_console_account')),
      (await command('verify')).output,
      current.service.output()
    );
    // 成员读得到的视图，经 PostgREST
    for (const { name } of await rows(`SELECT c.relname AS name FROM pg_class c
      WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r', 'v') AND c.relname ~ '^(admin_|rx_team_)'
        AND has_table_privilege('authenticated', c.oid, 'SELECT')`)) {
      const { data, error } = await admin.client.from(name).select();
      assert.ifError(error);
      seen.push(JSON.stringify(data));
    }
    for (const [index, text] of seen.entries()) assert.ok(!text.includes(marker), `第 ${index} 份应答里有密钥或地址`);
    assert.ok(seen.length > 60);

    // 库里只有这两张表有，命令服务的角色和登录账号都读不到它们
    const holders = [];
    for (const { name } of await rows(`SELECT quote_ident(schemaname) || '.' || quote_ident(tablename) AS name
      FROM pg_tables WHERE schemaname NOT IN ('pg_catalog', 'information_schema') ORDER BY 1`))
      if (await value(`SELECT EXISTS (SELECT 1 FROM ${name} t WHERE t::text LIKE '%${marker}%')`)) holders.push(name);
    assert.deepEqual(holders, ['media_private.provider_credentials', 'public.media_platform_configuration']);
    for (const role of ['anon', 'authenticated', 'admin_collaboration'])
      for (const name of holders)
        assert.equal(
          await value(`SELECT has_any_column_privilege($1, $2, 'SELECT')`, [role, name]),
          false,
          `${role} ${name}`
        );
    assert.equal(
      await value(`SELECT has_any_column_privilege('service_role', 'media_private.provider_credentials', 'SELECT')`),
      false
    );
    assert.deepEqual(
      await rows(`SELECT pubname FROM pg_publication_tables WHERE schemaname = 'media_private'`),
      [],
      '私有表不同步'
    );
    const audit = await rows(
      `SELECT before_data, after_data FROM public.media_admin_audit WHERE action = 'provider-credential'`
    );
    assert.ok(audit.length > 20);

    const { stdout, stderr } = await promisify(execFile)(
      'docker',
      ['compose', '-p', supabase.env.COMPOSE_PROJECT_NAME, 'logs', '--no-color', '--no-log-prefix'],
      { maxBuffer: 256 * 1024 * 1024 }
    );
    const logs = stdout + stderr;
    // 确认真的读到了日志：这些请求都经过网关和 PostgREST
    assert.match(logs, /media_console_set_credential/);
    assert.equal(logs.split('\n').filter(line => line.includes(marker)).length, 0, '容器日志里有密钥或地址');
  }
);

check('310 AC15：停用后恢复启用前的模型配置，旧页面能改，提示词模板照常合并发布；回退整个工作台也会停用', async () => {
  const { admin } = people;
  assert.match(await run('disable-capabilities'), /已停用/);
  assert.deepEqual(await modelIds(), ['legacy']);
  assert.deepEqual((await config()).models, [legacy]);
  assert.equal((await keyPage()).enabled, false);
  await merge('停用之后', [
    { entity: 'PromptTemplate', id: randomUUID(), fields: template('after-disable', { name: '停用之后' }) },
    { id: ids.image, fields: { name: '停用之后改的模型' } }
  ]);
  assert.equal((await publicTemplates())['after-disable'].title, '停用之后');
  assert.deepEqual(await modelIds(), ['legacy']);
  await oldWrite(admin, (await config()).revision, [{ ...legacy, name: '停用之后旧页面改的' }]);
  assert.match(await run('disable-capabilities'), /没有启用，没有改动/);
  assert.match(await run('verify'), /核对全部通过/);

  await run('enable-capabilities');
  assert.deepEqual(await modelIds(), ['standard', 'gemini']);
  assert.equal(await current.service.stop(), 0);
  assert.match(await run('rollback'), /模型和音视频能力也恢复成启用前的配置/);
  assert.deepEqual((await config()).models, [{ ...legacy, name: '停用之后旧页面改的' }]);
  await oldWrite(admin, (await config()).revision, [legacy]);
  assert.deepEqual(await modelIds(), ['legacy']);
  // 重新启用工作台：模板回到合并发布，能力要再单独启用
  await run('install');
  await run('init', initSettings(admin, { ADMIN_TEAM_ID: teamId }));
  assert.deepEqual(await modelIds(), ['legacy']);
  await run('enable-capabilities');
  assert.deepEqual(await modelIds(), ['standard', 'gemini']);
  assert.match(await run('verify'), /核对全部通过/);
});
