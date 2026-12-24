/**
 * 工作台发布的每个条目，接口都要读得出来（MEDIA-US-310）。样例、对应关系和写入一方的规则都在 packages/domain 和
 * packages/api-contracts；这里用真正的读取代码再验一遍，免得两边各改各的。
 */
import { validateStoredCapability, validateStoredImageModel } from '@aiao-media/api-contracts';
import {
  isBlank,
  toStoredCapability,
  toStoredImageModel,
  platformCatalog as workbenchCatalog
} from '@aiao-media/domain/workbench';
import {
  catalogSamples,
  imageOptionSamples,
  publicCapabilitySamples,
  publicImageModelSamples,
  voiceSamples,
  type RecordSample
} from '@aiao-media/domain/workbench/samples';
import assert from 'node:assert/strict';
import test from 'node:test';
import { mediaCapabilityCatalog } from './media-capabilities.ts';
import { platformConfigurationEnvironment } from './platform-config.ts';
import { platformModels } from './platform-models.ts';
import type { WorkerEnv } from './worker-env.ts';

const credential = { baseUrl: 'https://api.example.test/v1', apiKey: 'sk-fixture' };
const identity = { id: '10000000-0000-4000-8000-000000000001', revision: 1 };
/** 单看一条记录的样例不带子记录，配上第一个合格的画幅组合或音色。 */
const children = ([{ fields }]: readonly RecordSample[]) => [{ id: 'child', fields }];

/** 像数据库那样存一遍再读：undefined 的键会消失。 */
const read = (models: unknown[], capabilities: unknown[]) =>
  platformConfigurationEnvironment(
    {} as WorkerEnv,
    JSON.parse(JSON.stringify({ revision: 1, models, capabilities })) as {
      revision: number;
      models: unknown[];
      capabilities: unknown[];
    }
  );
const readModels = (...models: unknown[]) =>
  platformModels(read(models, [])).map(({ baseUrl, model, secret, ...published }) => {
    assert.ok(baseUrl && model && secret);
    return published;
  });
const readCapabilities = (...capabilities: unknown[]) => mediaCapabilityCatalog(read([], capabilities)).capabilities;
const accepts = (action: () => unknown) => {
  try {
    action();
    return true;
  } catch {
    return false;
  }
};

const storedModel = ({ fields }: RecordSample) =>
  toStoredImageModel(
    fields,
    fields['protocol'] === 'gemini' && isBlank(fields['preset']) ? children(imageOptionSamples) : [],
    credential
  );
const storedCapability = ({ fields }: RecordSample) =>
  toStoredCapability(fields, children(voiceSamples), credential, identity);

test('合格的图片模型都读得出来，内容和发布时算的一样', () => {
  for (const sample of publicImageModelSamples.filter(item => item.problem === null))
    assert.deepEqual(readModels(storedModel(sample)), [validateStoredImageModel(storedModel(sample))], sample.name);
});

test('不合格的图片模型，接口只在协议上比发布时宽', () => {
  const looser = publicImageModelSamples.filter(
    item => item.problem !== null && item.problem !== 'connectionId' && accepts(() => readModels(storedModel(item)))
  );
  // 接口缺协议时按地址猜，选了官方预设时直接用预设的；工作台里要写明白
  assert.deepEqual(
    looser.map(item => item.name),
    ['协议和官方预设的不一样', '没有协议']
  );
});

test('合格的音视频能力都读得出来，内容和发布时算的一样', () => {
  for (const sample of publicCapabilitySamples.filter(item => item.problem === null))
    assert.deepEqual(
      readCapabilities(storedCapability(sample)),
      [validateStoredCapability(storedCapability(sample))],
      sample.name
    );
});

test('不合格的音视频能力，接口只在重复选项和 MiniMax 转写时长上比发布时宽', () => {
  const looser = publicCapabilitySamples.filter(
    item =>
      item.problem !== null &&
      item.problem !== 'connectionId' &&
      accepts(() => readCapabilities(storedCapability(item)))
  );
  assert.deepEqual(
    looser.map(item => item.name),
    [
      'MiniMax 自己的转写接口超过 500 秒',
      'MiniMax 转写路径末尾带斜杠，一样最长 500 秒',
      '语言重复',
      '语速重复',
      '视频时长重复'
    ]
  );
});

test('整份主干发布出来的目录，接口按同样的顺序读出同样的内容', () => {
  for (const sample of catalogSamples.filter(item => item.refusal === null)) {
    const { models, capabilities, published } = workbenchCatalog({
      records: sample.records,
      credentials: new Map(Object.entries(sample.credentials)),
      identities: new Map(Object.entries(sample.identities))
    });
    // 一个模型都没有时接口报「尚未启用」，这是现在的做法
    if (models.length > 0) assert.deepEqual(readModels(...models), published.models, sample.name);
    assert.deepEqual(readCapabilities(...capabilities), published.capabilities, sample.name);
  }
});
