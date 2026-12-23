import { validateMediaCapabilityCatalog, validatePlatformModels } from '@aiao-media/api-contracts';
import { describe, expect, it } from 'vitest';
import { catalogSamples, type CatalogSample } from './capability-samples.js';
import { platformCatalog } from './platform-catalog.js';

const run = (sample: CatalogSample) =>
  platformCatalog({
    records: sample.records,
    credentials: new Map(Object.entries(sample.credentials)),
    identities: new Map(Object.entries(sample.identities))
  });
const named = (name: string) => {
  const found = catalogSamples.find(sample => sample.name === name);
  if (!found) throw new Error(`没有样例：${name}`);
  return found;
};

describe('整份主干换成平台配置', () => {
  it.each(catalogSamples.map(sample => [sample.name, sample] as const))('%s', (_, sample) => {
    const result = run(sample);
    if (sample.refusal) {
      expect(result.problems.map(({ recordId, code }) => ({ recordId, code }))).toEqual([sample.refusal]);
      expect(result).toMatchObject({ models: [], capabilities: [], waiting: [] });
      return;
    }
    expect(result.problems).toEqual([]);
    expect(result.models.map(model => model['id'])).toEqual(sample.models);
    expect(result.capabilities.map(item => item['providerInstanceId'])).toEqual(
      sample.capabilities.map(id => sample.identities[id].id)
    );
    expect(result.waiting).toEqual(sample.waiting);
    // 公开目录里的样子要能原样通过用户端读取时的校验
    expect(validatePlatformModels({ models: result.published.models })).toEqual(result.published.models);
    expect(
      validateMediaCapabilityCatalog({ revision: 1, capabilities: result.published.capabilities }).capabilities
    ).toEqual(result.published.capabilities);
    expect(result.published.models.map(model => model.id)).toEqual(sample.models);
  });

  it('公开目录和缺密钥的清单里没有地址、密钥和上游型号', () => {
    const { published, waiting } = run(named('缺密钥的条目不出现，其余照常'));
    const text = JSON.stringify([published, waiting]);
    for (const secret of ['sk-fixture', 'api.example.test', 'image-upstream', 'asr-1.0', '/speech_to_text'])
      expect(text).not.toContain(secret);
  });

  it('按连接取各自的地址', () => {
    const { capabilities } = run(named('同一个模型标识可以有几种能力，也能接在不同的连接上'));
    expect(capabilities.map(item => item['baseUrl'])).toEqual([
      'https://api.example.test/v1',
      'https://spare.example.test',
      'https://api.example.test/v1'
    ]);
  });

  it('记录的先后不影响结果', () => {
    for (const sample of catalogSamples)
      expect(run({ ...sample, records: [...sample.records].reverse() }), sample.name).toEqual(run(sample));
  });

  it.each([
    ['公开的图片模型没填完', '图片模型「模型 1」：公开前要填写每张积分'],
    ['连接已经不在主干上', '图片模型「模型 1」用的供应商连接已经不在了，请重新选'],
    ['自定义的 Gemini 模型没有画幅组合', '图片模型「模型 1」至少要有一个画幅组合'],
    ['语音合成没有音色', '音视频能力「能力 1」至少要有一个音色'],
    ['画幅和分辨率的组合重复', '图片模型「模型 1」的画幅组合 16:9 1K 重复了'],
    ['音色重复', '音视频能力「能力 1」的音色 same 重复了'],
    ['不是 Gemini 的模型带着画幅组合', '图片模型「模型 1」用的是 OpenAI 兼容协议，用不到画幅组合，请删掉'],
    ['画幅组合不合格', '图片模型「模型 1」的画幅组合：输出尺寸写成 1376x768，最大 4096，方向要和画幅一致'],
    ['201 个音色', '音视频能力「能力 1」最多 200 个音色，现在有 201 个'],
    ['两个公开的图片模型标识重复', '图片模型「模型 2」的标识和「模型 1」重复'],
    ['21 个公开的图片模型', '公开的图片模型最多 20 个，现在有 21 个'],
    ['201 项公开的能力', '公开的音视频能力最多 200 个，现在有 201 个']
  ])('拒绝时说出是哪条记录、什么原因：%s', (name, message) => {
    expect(run(named(name)).problems.map(problem => problem.message)).toEqual([message]);
  });

  it('公开的能力没有公开标识时报错，不拿记录标识顶替', () => {
    const sample = named('语音合成带音色');
    expect(() => run({ ...sample, identities: {} })).toThrow('还没有公开标识');
  });
});
