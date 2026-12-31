/** 图片模型和音视频能力：密钥、合并即发布、启用、停用和回退（MEDIA-US-310 AC2、AC4～AC15 的 SQL 部分）。 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import {
  validateMediaCapabilityCatalog,
  validateStoredCapability,
  validateStoredImageModel
} from '../../packages/api-contracts/src/index.ts';
import { platformCatalog } from '../../packages/domain/src/workbench/platform-catalog.ts';
import { catalogSamples } from '../../packages/domain/src/workbench/samples.ts';
import {
  account,
  addMember,
  app,
  as,
  catalogue,
  hostRefusalState,
  initialize,
  install,
  installedProject,
  merge,
  roles,
  rollback,
  rows,
  team,
  template,
  value
} from './workbench-fixture.mjs';

const denied = { code: '42501' };
const MARKER = 'sk-marker-7f3a9c';
const HOST = 'https://marker-host.example.test/v1';

/** 初始化好的工作台。`enabled` 为真时能力发布已经启用（主干还是空的）。 */
async function withWorkbench(work, { enabled = true } = {}) {
  const db = await installedProject();
  try {
    const admin = await account(db, 'admin');
    await initialize(db, admin);
    if (enabled) await enable(db);
    await work(db, admin);
  } finally {
    await db.close();
  }
}
const enable = (db, allowEmpty = false) =>
  value(db, 'SELECT media_private.workbench_enable_capabilities($1)', [allowEmpty]);
const disable = db => value(db, 'SELECT media_private.workbench_disable_capabilities()');

const connection = (id, fields = {}) => ({
  entity: 'ProviderConnection',
  id,
  fields: { name: `连接 ${id}`, key: id, ...fields }
});
const model = (id, fields = {}) => ({
  entity: 'ImageModel',
  id,
  fields: {
    name: `模型 ${id}`,
    key: id,
    connectionId: 'main',
    upstreamModel: 'image-upstream',
    protocol: 'openai',
    credits: 3,
    visibility: 'public',
    ...fields
  }
});
const gemini = (id, fields = {}) => model(id, { protocol: 'gemini', upstreamModel: 'gemini-custom', ...fields });
const size = (id, modelId, fields = {}) => ({
  entity: 'ImageModelOption',
  id,
  fields: { modelId, aspectRatio: '16:9', resolution: '1K', outputSize: '1376x768', ...fields }
});
const speech = (id, fields = {}) => ({
  entity: 'MediaCapability',
  id,
  fields: {
    name: `能力 ${id}`,
    modelKey: id,
    connectionId: 'main',
    upstreamModel: 'speech-upstream',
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
const voice = (id, capabilityId, fields = {}) => ({
  entity: 'CapabilityVoice',
  id,
  fields: { capabilityId, name: `音色 ${id}`, voiceKey: id, ...fields }
});
const gone = ({ entity, id }) => ({ entity, id, fields: null });

const setKey = (db, user, id, { url = HOST, key = MARKER, request = randomUUID() } = {}) =>
  as(db, user, () => value(db, 'SELECT public.media_console_set_credential($1, $2, $3, $4)', [id, url, key, request]));
const clearKey = (db, user, id, request = randomUUID()) =>
  as(db, user, () => value(db, 'SELECT public.media_console_clear_credential($1, $2)', [id, request]));
const keys = (db, user) => as(db, user, () => value(db, 'SELECT public.media_console_credentials()'));
const config = async db =>
  (await rows(db, 'SELECT * FROM public.media_platform_configuration'))[0] ?? {
    revision: 0,
    models: [],
    capabilities: []
  };
const modelIds = async db => (await config(db)).models.map(item => item.id);
const refused = (message, detail) => ({ code: hostRefusalState, message, detail });
const problems = async db => (await rows(db, 'SELECT p FROM media_private.workbench_problems() p')).map(row => row.p);
/** 主干、目录、修订号和密钥，用来确认什么都没变。 */
const everything = async db =>
  JSON.stringify([
    await rows(db, 'SELECT entity, entity_id, fields FROM rx_team.records ORDER BY 1, 2'),
    await rows(db, 'SELECT * FROM public.media_platform_configuration'),
    await rows(db, 'SELECT * FROM media_private.publish_instances ORDER BY kind, key'),
    await rows(db, 'SELECT * FROM media_private.provider_credentials ORDER BY connection_id')
  ]);

/** 直接摆好一份主干和密钥，不经过合并。能力的公开标识先存好，好和领域代码比。 */
async function arrange(db, { records, credentials, identities }) {
  await db.exec(`DELETE FROM rx_team.records; DELETE FROM media_private.provider_credentials;
    DELETE FROM media_private.publish_instances; DELETE FROM public.media_platform_configuration;`);
  await db.query(
    `INSERT INTO rx_team.records (team_id, app_id, namespace, entity, entity_id, fields)
     SELECT $1, $2, 'media', r->>'entity', r->>'id', r->'fields' FROM jsonb_array_elements($3::jsonb) r`,
    [team, app, JSON.stringify(records)]
  );
  await db.query(
    `INSERT INTO media_private.provider_credentials (connection_id, base_url, api_key)
     SELECT key, value->>'baseUrl', value->>'apiKey' FROM jsonb_each($1::jsonb)`,
    [JSON.stringify(credentials)]
  );
  await db.query(
    `INSERT INTO media_private.publish_instances (kind, key, revision, digest, public_id)
     SELECT 'media-capability', key, (value->>'revision')::bigint, repeat('0', 64), (value->>'id')::uuid
     FROM jsonb_each($1::jsonb)`,
    [JSON.stringify(identities)]
  );
}
const publish = db => value(db, 'SELECT media_private.publish_capabilities($1, $2)', [team, app]);
const inDomain = ({ records, credentials, identities }) =>
  platformCatalog({
    records,
    credentials: new Map(Object.entries(credentials)),
    identities: new Map(Object.entries(identities))
  });
const withoutRevision = items => items.map(item => ({ ...item, providerRevision: undefined }));

/** 发布一份主干，和领域代码的结论比：拒绝时原因和说明相同，成功时存下的内容逐项相同。返回有没有拒绝。 */
async function agrees(db, sample, name) {
  await arrange(db, sample);
  const expected = JSON.parse(JSON.stringify(inDomain(sample)));
  if (expected.problems.length) {
    const [{ code, message }] = expected.problems;
    await assert.rejects(publish(db), refused(message, code), name);
    assert.deepEqual((await config(db)).models, [], name);
    return true;
  }
  const result = await publish(db);
  const { models, capabilities } = await config(db);
  assert.deepEqual(models, expected.models, name);
  assert.deepEqual(withoutRevision(capabilities), withoutRevision(expected.capabilities), name);
  assert.deepEqual(
    result,
    { models: models.length, capabilities: capabilities.length, waiting: expected.waiting.length },
    name
  );
  // 接口读取时会逐条校验，有一条不过整份目录都打不开
  models.forEach(validateStoredImageModel);
  validateMediaCapabilityCatalog({ revision: 1, capabilities: capabilities.map(validateStoredCapability) });
  return false;
}

test('共用的主干样例：发布还是拒绝、拒绝的说明、存下的内容和先后，数据库与领域代码一致', () =>
  withWorkbench(async db => {
    for (const sample of catalogSamples) {
      assert.equal(await agrees(db, sample, sample.name), sample.refusal !== null, sample.name);
      const waiting = await rows(
        db,
        `SELECT e.kind, e.record_id AS id, e.name, e.key, e.connection_id AS "connectionId"
         FROM media_private.trunk_entries($1, $2) e
         WHERE e.code IS NULL AND NOT EXISTS
           (SELECT 1 FROM media_private.provider_credentials c WHERE c.connection_id = e.connection_id)
         ORDER BY e.kind, e.place`,
        [team, app]
      );
      if (!sample.refusal) assert.deepEqual(waiting, sample.waiting, sample.name);
    }
  }));

test('样例里的记录随意拼成的主干，两边的结论也一致', () =>
  withWorkbench(async db => {
    let state = 310;
    const pick = limit => {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      return Math.floor((state / 2 ** 32) * limit);
    };
    const small = catalogSamples.filter(sample => sample.records.length < 20);
    let refusals = 0;
    for (let round = 0; round < 150; round++) {
      const parts = Array.from({ length: 1 + pick(3) }, () => small[pick(small.length)]);
      const records = new Map(parts.flatMap(part => part.records).map(record => [record.id, record]));
      for (const record of [...records.values()])
        if (pick(12) === 0) records.delete(record.id);
        else if ('position' in record.fields && pick(3) === 0)
          records.set(record.id, { ...record, fields: { ...record.fields, position: [null, 0, 1.5, -2, 7][pick(5)] } });
      const sample = {
        records: [...records.values()],
        credentials: parts[0].credentials,
        identities: Object.assign({}, ...parts.map(part => part.identities))
      };
      if (await agrees(db, sample, JSON.stringify(sample))) refusals++;
    }
    assert.ok(refusals > 20 && refusals < 130, String(refusals));
  }));

test('AC2 AC3：合并后缺密钥的不出现，其余照常；设好密钥立刻出现，不用再合并', () =>
  withWorkbench(async (db, admin) => {
    await merge(db, admin, [connection('main'), connection('spare', { name: '备用' }), model('a')]);
    await setKey(db, admin, 'main');
    await merge(db, admin, [
      model('b', { connectionId: 'spare', position: 1 }),
      speech('s', { connectionId: 'spare' }),
      voice('v', 's'),
      { entity: 'PromptTemplate', id: 't', fields: template('cup') }
    ]);
    assert.deepEqual(await modelIds(db), ['a']);
    assert.deepEqual(Object.keys(await catalogue(db)), ['cup']);
    const state = await keys(db, admin);
    assert.equal(state.enabled, true);
    assert.deepEqual(
      state.connections.map(({ id, configured, waiting }) => ({ id, configured, waiting })),
      [
        {
          id: 'spare',
          configured: false,
          waiting: [
            { kind: 'image-model', id: 'b', name: '模型 b', key: 'b' },
            { kind: 'media-capability', id: 's', name: '能力 s', key: 's' }
          ]
        },
        { id: 'main', configured: true, waiting: [] }
      ]
    );
    const changed = await setKey(db, admin, 'spare');
    assert.deepEqual(Object.keys(changed).sort(), [
      'configured',
      'id',
      'key',
      'name',
      'updatedAt',
      'updatedBy',
      'waiting'
    ]);
    assert.deepEqual(changed.waiting, []);
    assert.equal(changed.updatedBy.id, admin);
    assert.deepEqual(await modelIds(db), ['b', 'a']);
    const [capability] = (await config(db)).capabilities;
    assert.equal(capability.apiKey, MARKER);
    assert.equal(capability.baseUrl, HOST);
    assert.equal(capability.providerRevision, 1);
    assert.deepEqual(await problems(db), []);
  }));

test('AC4：清掉一个连接的密钥，只有它的条目消失；再设上以后标识不变、修订号更大', () =>
  withWorkbench(async (db, admin) => {
    await merge(db, admin, [
      connection('main'),
      connection('spare'),
      model('a'),
      speech('s', { connectionId: 'spare' }),
      voice('v', 's'),
      speech('other'),
      voice('w', 'other')
    ]);
    await setKey(db, admin, 'main');
    await setKey(db, admin, 'spare');
    const before = (await config(db)).capabilities;
    assert.equal(before.length, 2);
    const cleared = await clearKey(db, admin, 'spare');
    assert.equal(cleared.configured, false);
    assert.equal(cleared.updatedAt, null);
    const during = (await config(db)).capabilities;
    assert.equal(during.length, 1);
    assert.deepEqual(during[0], before[0].providerInstanceId === during[0].providerInstanceId ? before[0] : before[1]);
    assert.deepEqual(await modelIds(db), ['a']);
    await setKey(db, admin, 'spare');
    const after = (await config(db)).capabilities;
    const removed = before.find(item => item.providerInstanceId !== during[0].providerInstanceId);
    const back = after.find(item => item.providerInstanceId === removed.providerInstanceId);
    assert.equal(back.providerRevision, removed.providerRevision + 1);
    // 没动过的那条连修订号都不变
    assert.deepEqual(
      after.find(item => item.providerInstanceId === during[0].providerInstanceId),
      during[0]
    );
    // 只换密钥也是一次变化：正在排队的任务靠修订号认出供应商换过了
    await setKey(db, admin, 'spare', { key: 'sk-second' });
    const rotated = (await config(db)).capabilities.find(
      item => item.providerInstanceId === removed.providerInstanceId
    );
    assert.equal(rotated.providerRevision, removed.providerRevision + 2);
    // 原样再设一次不算变化，整份配置的修订号也不动
    const { revision } = await config(db);
    await setKey(db, admin, 'spare', { key: 'sk-second' });
    assert.equal((await config(db)).revision, revision);
  }));

test('AC5：删光画幅组合或音色，合并被拒，指出是哪条，主干和目录都不变', () =>
  withWorkbench(async (db, admin) => {
    await merge(db, admin, [connection('main'), gemini('g'), size('o', 'g'), speech('s'), voice('v', 's')]);
    await setKey(db, admin, 'main');
    const before = await everything(db);
    await assert.rejects(
      merge(db, admin, [gone(size('o', 'g'))]),
      refused('图片模型「模型 g」至少要有一个画幅组合', 'missing-child')
    );
    await assert.rejects(
      merge(db, admin, [gone(voice('v', 's'))]),
      refused('音视频能力「能力 s」至少要有一个音色', 'missing-child')
    );
    assert.equal(await everything(db), before);
  }));

test('AC6 AC7：超过 20 个和 200 个、缺协议、标识重复都拒绝，缺密钥的也算进数量', () =>
  withWorkbench(async (db, admin) => {
    const many = (count, make) => Array.from({ length: count }, (_, index) => make(String(index).padStart(3, '0')));
    await merge(db, admin, [connection('main'), connection('spare'), ...many(20, id => model(`m${id}`))]);
    await setKey(db, admin, 'main');
    const before = await everything(db);
    await assert.rejects(
      merge(db, admin, [model('z', { connectionId: 'spare' })]),
      refused('公开的图片模型最多 20 个，现在有 21 个', 'too-many-public')
    );
    const speeches = many(201, id => [speech(`s${id}`), voice(`v${id}`, `s${id}`)]).flat();
    await assert.rejects(
      merge(db, admin, speeches),
      refused('公开的音视频能力最多 200 个，现在有 201 个', 'too-many-public')
    );
    await assert.rejects(
      merge(db, admin, [model('m000', { protocol: null })]),
      refused('图片模型「模型 m000」：请选择请求协议', 'invalid-field')
    );
    await assert.rejects(
      merge(db, admin, [model('m001', { key: 'm000' })]),
      refused(/标识和「模型 m000」重复/, 'duplicate-key')
    );
    assert.equal(await everything(db), before);
    // 内部的不算，超了也能合并
    await merge(db, admin, [model('z', { visibility: 'internal', protocol: null })]);
    assert.equal((await config(db)).models.length, 20);
  }));

test('连接和图片模型的标识在整份主干上不能重复，内部的也算；互换可以，音视频能力的模型标识可以相同', () =>
  withWorkbench(async (db, admin) => {
    await merge(db, admin, [
      connection('main'),
      connection('spare'),
      model('live'),
      model('draft', { visibility: 'internal' }),
      speech('s1', { modelKey: 'same' }),
      voice('v1', 's1'),
      speech('s2', { modelKey: 'same' }),
      voice('v2', 's2')
    ]);
    const before = await everything(db);
    for (const [items, message] of [
      [[connection('third', { key: 'main' })], '供应商连接「连接 third」的标识和「连接 main」重复'],
      [[model('other', { key: 'draft', visibility: 'internal' })], '图片模型「模型 other」的标识和「模型 draft」重复'],
      // 公开的和内部的重复，指出的是内部的那条：线上的不用改
      [[model('a', { key: 'live', visibility: 'internal' })], '图片模型「模型 a」的标识和「模型 live」重复']
    ])
      await assert.rejects(merge(db, admin, items), refused(message, 'duplicate-key'));
    assert.equal(await everything(db), before);
    // 一次合并里互换，结果没有重复
    await merge(db, admin, [connection('main', { key: 'spare' }), connection('spare', { key: 'main' })]);
    assert.notEqual(await everything(db), before);
  }));

test('启用之前标识重复不拦合并，演练里列出来，启用被拒', () =>
  withWorkbench(
    async (db, admin) => {
      const message = '供应商连接「连接 third」的标识和「连接 main」重复';
      await merge(db, admin, [connection('main'), connection('third', { key: 'main' })]);
      const state = await value(db, 'SELECT media_private.workbench_capability_state()');
      assert.deepEqual(state.problems, [message]);
      await assert.rejects(enable(db, true), { code: '55000', message: `主干上有发布不了的内容：${message}` });
    },
    { enabled: false }
  ));

test('AC8：地址和密钥不合格时拒绝，原来的密钥和目录不变，报错里没有收到的内容', () =>
  withWorkbench(async (db, admin) => {
    await merge(db, admin, [connection('main'), model('a')]);
    await setKey(db, admin, 'main');
    const before = await everything(db);
    for (const [change, detail] of [
      [{ url: 'http://marker-host.example.test' }, 'base_url_invalid'],
      [{ url: `${HOST}?key=${MARKER}` }, 'base_url_invalid'],
      [{ url: null }, 'base_url_invalid'],
      [{ key: `${MARKER} x` }, 'api_key_invalid'],
      [{ key: `${MARKER}\n` }, 'api_key_invalid'],
      // 改地址必须同时给新密钥
      [{ url: 'https://elsewhere.example.test', key: null }, 'api_key_required'],
      [{ url: 'https://elsewhere.example.test', key: '' }, 'api_key_required']
    ])
      await assert.rejects(setKey(db, admin, 'main', change), error => {
        assert.equal(error.code, '22023');
        assert.equal(error.detail, detail);
        assert.doesNotMatch(JSON.stringify([error.message, error.detail, error.hint, error.where]), /marker/);
        return true;
      });
    assert.equal(await everything(db), before);
  }));

/** 规则收紧以前存下的地址：绕过密钥页直接写。 */
const storeOldAddress = (db, ...ids) =>
  db.query(
    `INSERT INTO media_private.provider_credentials (connection_id, base_url, api_key)
     SELECT id, 'https://marker-host.example.test:8443/v1', $2 FROM unnest($1::text[]) id
     ON CONFLICT (connection_id) DO UPDATE SET base_url = excluded.base_url`,
    [ids, MARKER]
  );
const addressMessage = name =>
  `供应商连接「${name}」的地址不合格，请管理员在「供应商密钥」页换成 https 的公网域名，不能是 IP、内网名，也不能带端口`;

test('以前存下的地址不合格：核对列出连接，用到它的公开条目合并被拒，目录不变；换掉以后能合并', () =>
  withWorkbench(async (db, admin) => {
    const hidden = model('b', { connectionId: 'old', visibility: 'internal' });
    await merge(db, admin, [connection('main'), connection('old', { name: '旧线路' }), model('a'), hidden]);
    await setKey(db, admin, 'main');
    await storeOldAddress(db, 'old');
    assert.deepEqual(await problems(db), [addressMessage('旧线路')]);
    // 还是内部的，不影响别的合并
    await merge(db, admin, [model('c')]);
    const before = await everything(db);
    await assert.rejects(
      merge(db, admin, [model('b', { connectionId: 'old' })]),
      refused(addressMessage('旧线路'), 'invalid-address')
    );
    assert.equal(await everything(db), before);
    await setKey(db, admin, 'old');
    await merge(db, admin, [model('b', { connectionId: 'old' })]);
    assert.deepEqual(await modelIds(db), ['a', 'b', 'c']);
    assert.deepEqual(await problems(db), []);
  }));

test('几个已公开的连接地址都不合格：可以逐个换掉或清掉，不会因为别的还没换而卡住', () =>
  withWorkbench(async (db, admin) => {
    const names = ['one', 'two', 'three'];
    await merge(
      db,
      admin,
      names.flatMap(name => [connection(name), model(name, { connectionId: name })])
    );
    await storeOldAddress(db, ...names);
    // 重跑安装时照常对齐，最后的核对逐个列出来
    await assert.rejects(install(db), error => {
      for (const name of names) assert.ok(error.message.includes(addressMessage(`连接 ${name}`)), error.message);
      assert.doesNotMatch(error.message, /marker/);
      return true;
    });
    await setKey(db, admin, 'one');
    await clearKey(db, admin, 'two');
    assert.deepEqual(await problems(db), [addressMessage('连接 three')]);
    await setKey(db, admin, 'three');
    assert.deepEqual(await modelIds(db), ['one', 'three']);
    await install(db);
  }));

test('启用之前：公开条目用到的连接地址不合格，演练列出来，启用被拒；只有内部条目在用的不拦', () =>
  withWorkbench(
    async (db, admin) => {
      await merge(db, admin, [connection('main'), connection('old'), model('a'), model('b', { connectionId: 'old' })]);
      await setKey(db, admin, 'main');
      await storeOldAddress(db, 'old');
      const message = addressMessage('连接 old');
      assert.deepEqual((await value(db, 'SELECT media_private.workbench_capability_state()')).problems, [message]);
      await assert.rejects(enable(db), { code: '55000', message: `主干上有发布不了的内容：${message}` });
      await merge(db, admin, [model('b', { connectionId: 'old', visibility: 'internal' })]);
      await enable(db);
      assert.deepEqual(await modelIds(db), ['a']);
    },
    { enabled: false }
  ));

test('AC9：连接合并删除后密钥一起删掉，同标识的新连接没有密钥；操作记录写明是谁合并的', () =>
  withWorkbench(async (db, admin) => {
    const editor = await account(db, 'editor');
    await merge(db, admin, [connection('main'), connection('spare'), model('a')]);
    await setKey(db, admin, 'main');
    await setKey(db, admin, 'spare');
    // 还有公开的模型用着它，先不让删
    await assert.rejects(
      merge(db, admin, [gone(connection('main'))]),
      refused(/供应商连接已经不在了/, 'missing-connection')
    );
    assert.equal(
      (await keys(db, admin)).connections.every(item => item.configured),
      true
    );
    await merge(db, editor, [gone(connection('main')), gone(model('a')), connection('again', { key: 'main' })]);
    assert.deepEqual(await rows(db, 'SELECT connection_id FROM media_private.provider_credentials'), [
      { connection_id: 'spare' }
    ]);
    assert.equal((await keys(db, admin)).connections.find(item => item.key === 'main').configured, false);
    const [entry] = await rows(
      db,
      `SELECT actor_id, target_id, before_data, after_data FROM public.media_admin_audit
       WHERE action = 'provider-credential' ORDER BY created_at DESC, id LIMIT 1`
    );
    assert.deepEqual(entry, {
      actor_id: editor,
      target_id: 'main',
      before_data: { configured: true },
      after_data: { configured: false, connectionRemoved: true }
    });
    assert.deepEqual(await problems(db), []);
  }));

test('AC10 AC12：主干上没有的连接设不了密钥；编辑、合并者、外人和访客都不能用密钥页', () =>
  withWorkbench(async (db, admin) => {
    await merge(db, admin, [connection('main')]);
    await assert.rejects(setKey(db, admin, 'branch-only'), { code: 'PT404' });
    await assert.rejects(clearKey(db, admin, 'branch-only'), { code: 'PT404' });
    const people = { outsider: await account(db, 'outsider') };
    for (const role of ['merger', 'editor', 'reviewer', 'viewer']) {
      people[role] = await account(db, role);
      await addMember(db, people[role], roles[role]);
    }
    for (const user of [...Object.values(people), null]) {
      await assert.rejects(keys(db, user), denied);
      await assert.rejects(setKey(db, user, 'main'), denied);
      await assert.rejects(clearKey(db, user, 'main'), denied);
      // 212 AC11：图片上限和密钥一样只归管理员，能合并也不行
      for (const call of [
        'media_console_generation_settings()',
        'media_console_set_image_limit(5, 0, gen_random_uuid())'
      ])
        await assert.rejects(
          as(db, user, () => db.query(`SELECT public.${call}`)),
          denied
        );
    }
    // 没有权限的人连地址格式对不对都问不出来
    await assert.rejects(setKey(db, people.editor, 'main', { url: 'x' }), denied);
    for (const role of ['anon', 'authenticated', 'service_role', 'admin_collaboration'])
      for (const table of ['provider_credentials', 'platform_configuration_backup'])
        await assert.rejects(
          as(db, admin, () => db.query(`SELECT * FROM media_private.${table}`), role),
          denied
        );
  }));

test('AC11：密钥和地址不进返回值、操作记录、修改记录，也不在命令服务读得到的表里', () =>
  withWorkbench(async (db, admin) => {
    await merge(db, admin, [connection('main'), model('a'), speech('s'), voice('v', 's')]);
    const answers = [await setKey(db, admin, 'main'), await keys(db, admin)];
    await merge(db, admin, [model('b')]);
    answers.push(await clearKey(db, admin, 'main'), await setKey(db, admin, 'main'), await keys(db, admin));
    await merge(db, admin, [gone(model('b'))]);
    assert.doesNotMatch(JSON.stringify(answers), /marker/);
    const holders = [];
    for (const { name } of await rows(
      db,
      `SELECT quote_ident(schemaname) || '.' || quote_ident(tablename) AS name FROM pg_tables
       WHERE schemaname NOT IN ('pg_catalog', 'information_schema') ORDER BY 1`
    ))
      if (await value(db, `SELECT EXISTS (SELECT 1 FROM ${name} t WHERE t::text LIKE '%marker%')`)) holders.push(name);
    // 平台配置本来就存着它们，只有接口的服务角色读得到
    assert.deepEqual(holders, ['media_private.provider_credentials', 'public.media_platform_configuration']);
    for (const role of ['anon', 'authenticated', 'admin_collaboration'])
      assert.equal(
        await value(db, `SELECT has_any_column_privilege($1, 'public.media_platform_configuration', 'SELECT')`, [role]),
        false,
        role
      );
  }));

test('同一次请求重发不重复生效；标识用在别的内容上被拒', () =>
  withWorkbench(async (db, admin) => {
    await merge(db, admin, [connection('main'), connection('spare'), model('a')]);
    const request = randomUUID();
    const first = await setKey(db, admin, 'main', { request });
    const before = await everything(db);
    assert.deepEqual(await setKey(db, admin, 'main', { request }), first);
    assert.equal(await everything(db), before);
    const reused = { code: 'PT409', detail: 'request_reused' };
    await assert.rejects(setKey(db, admin, 'main', { request, key: 'sk-other' }), reused);
    await assert.rejects(setKey(db, admin, 'spare', { request }), reused);
    await assert.rejects(clearKey(db, admin, 'main', request), reused);
    // 迟到的重发不能把后来清掉的密钥又设回去
    await clearKey(db, admin, 'main');
    assert.equal((await setKey(db, admin, 'main', { request })).configured, false);
    assert.equal(
      await value(db, `SELECT count(*)::int FROM public.media_admin_audit WHERE action = 'provider-credential'`),
      2
    );
  }));

/** 启用之前，用旧页面的函数配好的一份。 */
const legacyModel = {
  id: 'legacy',
  name: '旧模型',
  model: 'legacy-upstream',
  baseUrl: 'https://legacy.example.test/v1',
  apiKey: 'sk-legacy',
  credits: 1,
  protocol: 'openai'
};
const legacyWrite = (db, admin, revision, models) =>
  as(db, admin, () =>
    db.query('SELECT public.media_admin_platform_configuration_self_write($1, $2, $3, NULL)', [
      revision,
      randomUUID(),
      JSON.stringify(models)
    ])
  );
const preview = db => value(db, 'SELECT media_private.workbench_capability_state()');

test('没启用时：合并不碰平台配置，旧页面照常写，密钥可以先设好', () =>
  withWorkbench(
    async (db, admin) => {
      await legacyWrite(db, admin, 0, [legacyModel]);
      const before = await config(db);
      await merge(db, admin, [connection('main'), model('a')]);
      await setKey(db, admin, 'main');
      assert.deepEqual(await config(db), before);
      assert.equal((await keys(db, admin)).enabled, false);
      await legacyWrite(db, admin, before.revision, [legacyModel, { ...legacyModel, id: 'second' }]);
      assert.deepEqual(await modelIds(db), ['legacy', 'second']);
    },
    { enabled: false }
  ));

test('什么都没公开时启用也加修订号：启用前就过了权限检查、还在排队的旧保存写不进来', () =>
  withWorkbench(
    async (db, admin) => {
      await enable(db);
      // 排队的那次调用不会再查一遍权限，这里把权限还回去来代替它
      await db.exec(
        'GRANT EXECUTE ON FUNCTION public.media_admin_platform_configuration_self_write(bigint, uuid, jsonb, jsonb) TO authenticated'
      );
      await assert.rejects(legacyWrite(db, admin, 0, [legacyModel]), { code: 'PT409' });
      assert.deepEqual(await modelIds(db), []);
    },
    { enabled: false }
  ));

test('AC14 AC15：预览不改数据；启用后旧的写入全被拒、读取照常；停用后恢复成启用前的样子，模板照常发布', () =>
  withWorkbench(
    async (db, admin) => {
      await legacyWrite(db, admin, 0, [legacyModel]);
      const original = await config(db);
      await merge(db, admin, [
        connection('main'),
        connection('spare', { name: '备用' }),
        model('a'),
        model('b', { connectionId: 'spare' })
      ]);
      // 主干上一个都发布不了，线上却有：不说清楚就不启用
      const untouched = await everything(db);
      await assert.rejects(enable(db), { code: '55000', message: /全部撤下/ });
      await setKey(db, admin, 'main');
      const ready = await everything(db);
      assert.deepEqual(await preview(db), {
        enabled: false,
        missingEntities: [],
        current: { models: 1, capabilities: 0 },
        trunk: { models: 1, capabilities: 0 },
        waiting: [{ kind: 'image-model', name: '模型 b', key: 'b', connection: '备用' }],
        problems: []
      });
      assert.equal(await everything(db), ready);
      assert.notEqual(ready, untouched);

      await enable(db);
      assert.deepEqual(await modelIds(db), ['a']);
      assert.deepEqual(await problems(db), []);
      await assert.rejects(legacyWrite(db, admin, (await config(db)).revision, [legacyModel]), denied);
      await assert.rejects(
        as(db, admin, () =>
          db.query('SELECT public.media_admin_platform_configuration_self_write(1::bigint, $1::uuid, $2::jsonb)', [
            randomUUID(),
            '[]'
          ])
        ),
        denied
      );
      await as(
        db,
        null,
        async () => {
          await assert.rejects(
            db.query(`SELECT public.media_admin_platform_configuration($1, 1, $2, '[]', '[]')`, [admin, randomUUID()]),
            denied
          );
          for (const write of [
            'UPDATE public.media_platform_configuration SET revision = revision + 1',
            'DELETE FROM public.media_platform_configuration',
            'TRUNCATE public.media_platform_configuration'
          ])
            await assert.rejects(db.query(write), denied);
          assert.equal((await rows(db, 'SELECT models FROM public.media_platform_configuration'))[0].models.length, 1);
        },
        'service_role'
      );
      // 再启用一次什么都不做，备份不会被盖成发布出来的内容
      await enable(db);
      // 重放编号迁移会把权限授回去，重跑安装再收掉
      await db.exec(`GRANT ALL ON public.media_platform_configuration TO service_role`);
      assert.ok((await problems(db)).includes('service_role 还能写 public.media_platform_configuration'));
      await install(db);
      assert.deepEqual(await problems(db), []);

      const published = await config(db);
      assert.equal(await disable(db), true);
      const restored = await config(db);
      assert.deepEqual([restored.models, restored.capabilities], [original.models, original.capabilities]);
      assert.ok(restored.revision > published.revision);
      assert.equal(await disable(db), false);
      await merge(db, admin, [model('c'), { entity: 'PromptTemplate', id: 't', fields: template('cup') }]);
      assert.deepEqual(await modelIds(db), ['legacy']);
      assert.deepEqual(Object.keys(await catalogue(db)), ['cup']);
      await legacyWrite(db, admin, restored.revision, [legacyModel, { ...legacyModel, id: 'second' }]);
      await install(db);
      assert.deepEqual(await modelIds(db), ['legacy', 'second']);

      // 重新启用：密钥还在，备份换成现在这一份
      await enable(db);
      assert.deepEqual(await modelIds(db), ['a', 'c']);
      await disable(db);
      assert.deepEqual(await modelIds(db), ['legacy', 'second']);
    },
    { enabled: false }
  ));

test('启用之前还没登记能力的实体，或主干上有发布不了的，都拒绝；空主干要明确同意才清空', () =>
  withWorkbench(
    async (db, admin) => {
      await legacyWrite(db, admin, 0, [legacyModel]);
      const { manifest } = (await rows(db, 'SELECT manifest FROM media_private.workbench'))[0];
      const entities = manifest.entities.filter(item => item.entity === 'PromptTemplate');
      const setManifest = next => db.query('UPDATE media_private.workbench SET manifest = $1', [JSON.stringify(next)]);
      await setManifest({ ...manifest, entities });
      await assert.rejects(enable(db, true), { code: '55000', message: /ProviderConnection.*register-schema/ });
      await setManifest(manifest);

      await merge(db, admin, [model('a')]);
      await assert.rejects(enable(db, true), { code: '55000', message: /供应商连接已经不在了/ });
      await merge(db, admin, [gone(model('a'))]);
      await assert.rejects(enable(db), { code: '55000', message: /全部撤下/ });
      assert.deepEqual(await modelIds(db), ['legacy']);
      await enable(db, true);
      assert.deepEqual(await modelIds(db), []);
      await rollback(db);
      assert.deepEqual(await modelIds(db), ['legacy']);
    },
    { enabled: false }
  ));

test('回退以后换了团队标识初始化：原来那个工作台的密钥还在，清空新的也不动它，改回去接着用', () =>
  withWorkbench(async (db, admin) => {
    const configured = () => rows(db, 'SELECT connection_id FROM media_private.provider_credentials');
    await merge(db, admin, [connection('main'), model('a')]);
    await setKey(db, admin, 'main');
    await rollback(db);

    await install(db);
    await initialize(db, admin, { teamId: 'mistyped' });
    assert.deepEqual(await configured(), [{ connection_id: 'main' }]);
    assert.deepEqual(await problems(db), []);
    await value(db, 'SELECT media_private.workbench_wipe($1)', ['mistyped']);
    assert.deepEqual(await configured(), [{ connection_id: 'main' }]);

    await initialize(db, admin);
    assert.equal((await keys(db, admin)).connections[0].configured, true);
    await enable(db);
    assert.deepEqual(await modelIds(db), ['a']);
  }));

test('回退整个工作台时能力部分一起停用，恢复备份；重新启用工作台以后要单独再启用能力', () =>
  withWorkbench(
    async (db, admin) => {
      await legacyWrite(db, admin, 0, [legacyModel]);
      await merge(db, admin, [connection('main'), model('a')]);
      await setKey(db, admin, 'main');
      await enable(db);
      await rollback(db);
      assert.deepEqual(await modelIds(db), ['legacy']);
      // 密钥也是启用之前的那一把：手册和命令的提示都要人把后来换过的重新填一遍
      assert.equal((await config(db)).models[0].apiKey, 'sk-legacy');
      await legacyWrite(db, admin, (await config(db)).revision, [{ ...legacyModel, name: '回退以后改的' }]);
      await rollback(db);
      assert.equal((await config(db)).models[0].name, '回退以后改的');

      await install(db);
      await initialize(db, admin);
      assert.deepEqual(await modelIds(db), ['legacy']);
      assert.equal((await keys(db, admin)).enabled, false);
      await enable(db);
      assert.deepEqual(await modelIds(db), ['a']);
      assert.deepEqual(await problems(db), []);
      await value(db, 'SELECT media_private.workbench_wipe($1)', [team]);
      assert.deepEqual(await rows(db, 'SELECT * FROM media_private.provider_credentials'), []);
      assert.equal((await config(db)).models[0].name, '回退以后改的');
    },
    { enabled: false }
  ));

test('核对会指出：配置被改过、密钥表被放开、备份丢了；配置不一致时重跑安装就修好', () =>
  withWorkbench(async (db, admin) => {
    await merge(db, admin, [connection('main'), model('a'), speech('s'), voice('v', 's')]);
    await setKey(db, admin, 'main');
    await db.exec(`UPDATE public.media_platform_configuration SET models = '[]';
      GRANT SELECT ON media_private.provider_credentials TO service_role;`);
    const found = await problems(db);
    assert.ok(found.includes('平台配置里的图片模型与主干不一致'), found.join());
    assert.ok(found.includes('service_role 能访问 media_private.provider_credentials'), found.join());
    assert.doesNotMatch(found.join(), /marker/);
    await db.exec('REVOKE ALL ON media_private.provider_credentials FROM service_role');
    await install(db);
    assert.deepEqual(await problems(db), []);
    assert.deepEqual(await modelIds(db), ['a']);
    await db.exec('DELETE FROM media_private.platform_configuration_backup');
    assert.deepEqual(await problems(db), ['能力发布的开关和启用前的备份对不上']);
    await assert.rejects(disable(db), { code: '55000' });
    assert.deepEqual(await modelIds(db), ['a']);
  }));
