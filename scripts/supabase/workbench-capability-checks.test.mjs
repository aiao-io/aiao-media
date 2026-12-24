/** 图片模型和音视频能力的 SQL 检查与转换，和 packages/domain、api-contracts 对着同一批样例跑（MEDIA-US-310 AC5–AC8）。 */
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { isProviderApiKey, isProviderBaseUrl, officialImagePresets } from '../../packages/api-contracts/src/index.ts';
import {
  capabilityProblems,
  imageModelProblems,
  imageOptionProblems,
  voiceProblems
} from '../../packages/domain/src/workbench/capability-checks.ts';
import { toStoredCapability, toStoredImageModel } from '../../packages/domain/src/workbench/platform-records.ts';
import {
  imageOptionSamples,
  providerApiKeySamples,
  providerBaseUrlSamples,
  publicCapabilitySamples,
  publicImageModelSamples,
  voiceSamples
} from '../../packages/domain/src/workbench/samples.ts';
import { installedProject, rows } from './workbench-fixture.mjs';

let db;
before(async () => {
  db = await installedProject();
});
after(() => db.close());

/** 固定种子的随机数，每次跑的都是同一批。 */
function random(seed) {
  let state = seed;
  return limit => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return Math.floor((state / 2 ** 32) * limit);
  };
}
/** 样例里出现过的取值随意组合：单看都见过，合在一起时第一处问题是哪个、说什么，两边也要一样。 */
function combinations(samples, count) {
  const pick = random(310);
  const pool = {};
  for (const { fields } of samples)
    for (const [field, value] of Object.entries(fields)) (pool[field] ??= new Set()).add(value ?? null);
  const names = Object.keys(pool);
  const choices = Object.fromEntries(names.map(name => [name, [...pool[name]]]));
  return Array.from({ length: count }, () => {
    const fields = { ...samples[pick(samples.length)].fields };
    for (let changes = pick(4); changes > 0; changes--) {
      const name = names[pick(names.length)];
      fields[name] = choices[name][pick(choices[name].length)];
    }
    // 换掉的可能正是可见范围；这里只看公开的
    return 'visibility' in pool ? { ...fields, visibility: 'public' } : fields;
  });
}
const plain = value => JSON.parse(JSON.stringify(value));
/** 逐条调一个 SQL 函数，先后不变。 */
const each = async (call, list) =>
  (
    await rows(
      db,
      `SELECT ${call} AS result FROM jsonb_array_elements($1::jsonb) WITH ORDINALITY AS t(item, n) ORDER BY t.n`,
      [JSON.stringify(list)]
    )
  ).map(row => row.result);

for (const [name, samples, check, call] of [
  ['图片模型', publicImageModelSamples, imageModelProblems, 'to_jsonb(media_private.image_model_problem(t.item))'],
  ['音视频能力', publicCapabilitySamples, capabilityProblems, 'to_jsonb(media_private.capability_problem(t.item))'],
  ['画幅组合', imageOptionSamples, imageOptionProblems, 'to_jsonb(media_private.image_option_problem(t.item))'],
  ['音色', voiceSamples, voiceProblems, 'to_jsonb(media_private.voice_problem(t.item))']
])
  test(`${name}：第一处问题的字段和说明与领域检查一致`, async () => {
    const records = [...samples.map(sample => sample.fields), ...combinations(samples, 1000)];
    const found = await each(call, records);
    let refused = 0;
    for (const [index, fields] of records.entries()) {
      const [problem] = check(fields);
      if (problem) refused++;
      assert.deepEqual(
        found[index],
        problem ? { field: problem.field, reason: problem.message } : { field: null, reason: null },
        JSON.stringify(fields).slice(0, 2000)
      );
    }
    // 两种结论都要有足够多，否则等于没比
    assert.ok(refused > 100 && records.length - refused > 100, `${refused}/${records.length}`);
    for (const [index, sample] of samples.entries()) assert.equal(found[index].field, sample.problem, sample.name);
  });

test('合格的记录换成的条目与领域的转换逐项相同，没填的整项省略', async () => {
  const credential = { baseUrl: 'https://api.example.test', apiKey: 'sk-fixture' };
  const identity = { id: '10000000-0000-4000-8000-000000000001', revision: 1 };
  const children = samples =>
    samples
      .filter(sample => sample.problem === null)
      .map((sample, index) => ({ id: `${index}`, fields: sample.fields }));
  for (const [samples, check, convert, sql, items, omitted] of [
    [
      publicImageModelSamples,
      imageModelProblems,
      (fields, options) => toStoredImageModel(fields, options, credential),
      'image_model_entry',
      children(imageOptionSamples).slice(0, 1),
      ['baseUrl', 'apiKey']
    ],
    [
      publicCapabilitySamples,
      capabilityProblems,
      (fields, voices) => toStoredCapability(fields, voices, credential, identity),
      'capability_entry',
      children(voiceSamples).slice(0, 2),
      ['baseUrl', 'apiKey', 'providerInstanceId', 'providerRevision']
    ]
  ]) {
    const records = [...samples.map(sample => sample.fields), ...combinations(samples, 2000)].filter(
      fields => check(fields).length === 0
    );
    assert.ok(records.length > 200, `${records.length}`);
    const childFields = JSON.stringify(items.map(item => item.fields));
    for (const [list, text] of [
      [items, childFields],
      [[], '[]']
    ]) {
      // 没有音色的语音合成到不了转换这一步
      const usable = list.length ? records : records.filter(fields => fields.operation !== 'text-to-speech');
      const stored = await each(`media_private.${sql}(t.item, '${text}')`, usable);
      for (const [index, fields] of usable.entries()) {
        const expected = plain(convert(fields, list));
        for (const key of omitted) delete expected[key];
        assert.deepEqual(stored[index], expected, JSON.stringify(fields));
      }
    }
  }
});

test('官方预设的型号和协议与 api-contracts 的那张表一致', async () => {
  const models = [...officialImagePresets.keys(), 'GPT-image-2.6-flare', 'gemini', ''];
  assert.deepEqual(
    await each(`media_private.official_image_protocol(t.item #>> '{}')`, models),
    models.map(model => officialImagePresets.get(model)?.protocol ?? null)
  );
});

test('地址和密钥的格式：样例的结论一致，契约不收的这里一个也不放行', async () => {
  const urls = [
    ...providerBaseUrlSamples,
    ...[
      'https://api.example.test:99999',
      'https://api.example.test:0443/v1',
      'https://999.1.1.1/v1',
      'https://10.0.0.1:8443/v1',
      'https://10.0.0.1.5',
      'https://1.2.3',
      'https://0x7f000001',
      'https://a.0x7g',
      'https://xn--a',
      'https://api.xn--/v1',
      'https://%zz',
      'https://api.example.test/%zz',
      'https://api.example.test/v1\u3000',
      'https://api.example.test/v1\u0001',
      'https://api_1.example.test',
      'https://-a.example.test',
      'https://a..b',
      'https://.',
      'https://[::1]',
      'https://[::1',
      'https://接口.example.test',
      'HTTPS://api.example.test',
      `https://api.example.test/${'p'.repeat(2100)}`
    ].map(value => ({ name: value.slice(0, 60), value }))
  ];
  const accepted = await each(
    `media_private.provider_base_url_ok(t.item #>> '{}')`,
    urls.map(sample => sample.value)
  );
  for (const [index, { name, value, valid }] of urls.entries()) {
    if (valid !== undefined) assert.equal(accepted[index], valid, name);
    if (accepted[index]) assert.ok(isProviderBaseUrl(value), `契约不收：${name}`);
  }
  assert.ok(accepted[urls.findIndex(sample => sample.value === 'https://10.0.0.1:8443/v1')]);
  assert.ok(accepted[urls.findIndex(sample => sample.value === 'https://api_1.example.test')]);

  const keys = [...providerApiKeySamples, { name: '带控制字符', value: 'sk\u007f', valid: false }];
  const usable = await each(
    `media_private.provider_api_key_ok(t.item #>> '{}')`,
    keys.map(sample => sample.value)
  );
  for (const [index, { name, value, valid }] of keys.entries()) {
    assert.equal(usable[index], valid, name);
    assert.equal(isProviderApiKey(value), valid, name);
  }
});
