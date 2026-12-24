import {
  isProviderApiKey,
  isProviderBaseUrl,
  validateStoredCapability,
  validateStoredImageModel
} from '@aiao-media/api-contracts';
import { describe, expect, it } from 'vitest';
import {
  capabilityProblems,
  connectionProblems,
  imageModelProblems,
  imageOptionProblems,
  voiceProblems
} from './capability-checks.js';
import {
  connectionSamples,
  draftCapabilitySamples,
  draftImageModelSamples,
  imageOptionSamples,
  providerApiKeySamples,
  providerBaseUrlSamples,
  publicCapabilitySamples,
  publicImageModelSamples,
  voiceSamples
} from './capability-samples.js';
import { toStoredCapability, toStoredImageModel } from './platform-records.js';
import type { RecordSample } from './record-sample.js';
import { isBlank, type RecordFields } from './record-values.js';

const named = <T extends { name: string }>(samples: readonly T[]) =>
  samples.map(sample => [sample.name, sample] as const);
const expected = (sample: RecordSample) => (sample.problem === null ? [] : [sample.problem]);
const fieldsOf = (problems: readonly { field: string }[]) => problems.map(problem => problem.field);

const credential = { baseUrl: 'https://api.example.test/v1', apiKey: 'sk-fixture' };
const identity = { id: '10000000-0000-4000-8000-000000000001', revision: 1 };
const first = (samples: readonly RecordSample[]) => ({ id: 'child', fields: samples[0].fields });
const accepts = (validate: () => unknown) => {
  try {
    validate();
    return true;
  } catch {
    return false;
  }
};
/** 自定义的 Gemini 模型要有画幅组合才能公开，这一组只看记录本身，配一个合格的。 */
const optionsFor = (fields: RecordFields) =>
  fields['protocol'] === 'gemini' && isBlank(fields['preset']) ? [first(imageOptionSamples)] : [];

describe('公开图片模型的检查', () => {
  it.each(named(publicImageModelSamples))('%s', (_, sample) => {
    expect(fieldsOf(imageModelProblems(sample.fields))).toEqual(expected(sample));
    // 有没有选连接不在存着的格式里，其余的结论要和接口的契约一致
    const stored = toStoredImageModel(sample.fields, optionsFor(sample.fields), credential);
    expect(accepts(() => validateStoredImageModel(stored))).toBe(
      sample.problem === null || sample.problem === 'connectionId'
    );
  });

  it('多处不合格时按字段顺序逐个列出，空着的说要填写，填错的说怎么填', () => {
    expect(
      imageModelProblems({ key: '生图', visibility: 'public', protocol: 'minimax', qualities: 'high', counts: '0' })
    ).toEqual([
      { field: 'name', message: '公开前要填写名称' },
      { field: 'key', message: '标识只用字母、数字、点、下划线和连字符，最长 80 个字符' },
      { field: 'connectionId', message: '公开前要填写供应商连接' },
      { field: 'upstreamModel', message: '公开前要填写上游型号' },
      { field: 'credits', message: '公开前要填写每张积分' },
      { field: 'qualities', message: 'MiniMax 协议用不到质量，请清空' },
      { field: 'counts', message: '张数每行一个，填 1 到 10 的整数，不能重复' }
    ]);
  });

  it('协议没选时只提协议，别的字段按能用的协议看', () => {
    const [sample] = publicImageModelSamples;
    expect(imageModelProblems({ ...sample.fields, protocol: null, thinkingLevels: 'high' })).toEqual([
      { field: 'protocol', message: '请选择请求协议' }
    ]);
  });

  it('官方预设查不到或协议对不上时说明白怎么改', () => {
    const [sample] = publicImageModelSamples;
    expect(imageModelProblems({ ...sample.fields, preset: 'official' })).toEqual([
      { field: 'upstreamModel', message: '官方预设里没有这个型号；换一个，或把能力预设清空后自己填' }
    ]);
    expect(imageModelProblems({ ...sample.fields, preset: 'official', upstreamModel: 'gemini-3-pro-image' })).toEqual([
      { field: 'protocol', message: '这个型号的官方预设用 Gemini 协议' }
    ]);
  });
});

describe('内部图片模型的检查', () => {
  it.each(named(draftImageModelSamples))('%s', (_, sample) => {
    expect(fieldsOf(imageModelProblems(sample.fields))).toEqual(expected(sample));
  });
});

describe('画幅组合的检查', () => {
  const gemini = publicImageModelSamples.find(sample => sample.name === 'Gemini 自定义模型');

  it.each(named(imageOptionSamples))('%s', (_, sample) => {
    expect(fieldsOf(imageOptionProblems(sample.fields))).toEqual(expected(sample));
    const stored = toStoredImageModel(gemini?.fields ?? {}, [{ id: 'child', fields: sample.fields }], credential);
    expect(accepts(() => validateStoredImageModel(stored))).toBe(sample.problem === null);
  });
});

describe('公开音视频能力的检查', () => {
  it.each(named(publicCapabilitySamples))('%s', (_, sample) => {
    expect(fieldsOf(capabilityProblems(sample.fields))).toEqual(expected(sample));
    const stored = toStoredCapability(sample.fields, [first(voiceSamples)], credential, identity);
    expect(accepts(() => validateStoredCapability(stored))).toBe(
      sample.problem === null || sample.problem === 'connectionId'
    );
  });

  it('多处不合格时按字段顺序逐个列出，上限按能力类型说', () => {
    expect(
      capabilityProblems({
        name: '转写',
        modelKey: 'asr',
        operation: 'speech-to-text',
        visibility: 'public',
        protocol: 'minimax',
        path: '/speech_to_text',
        credits: 1,
        maxBytes: 99_999_999,
        maxDurationMs: 600_000,
        languages: '中文'
      })
    ).toEqual([
      { field: 'connectionId', message: '公开前要填写供应商连接' },
      { field: 'upstreamModel', message: '公开前要填写上游型号' },
      { field: 'maxBytes', message: '语音转文字的大小上限要填 1 到 16777216 的整数' },
      { field: 'maxDurationMs', message: 'MiniMax 转写接口的时长上限要填 1 到 500000 的整数' },
      { field: 'languages', message: '语言代码每行一个，写成 zh 或 zh-CN，最多 50 个，不能重复' }
    ]);
  });

  it('能力类型没选时只提它，用哪些字段还不知道', () => {
    const [sample] = publicCapabilitySamples;
    expect(capabilityProblems({ ...sample.fields, operation: null, speeds: '快' })).toEqual([
      { field: 'operation', message: '公开前要填写能力类型' }
    ]);
  });
});

describe('内部音视频能力的检查', () => {
  it.each(named(draftCapabilitySamples))('%s', (_, sample) => {
    expect(fieldsOf(capabilityProblems(sample.fields))).toEqual(expected(sample));
  });
});

describe('音色的检查', () => {
  const speech = publicCapabilitySamples.find(sample => sample.name === '语音合成');

  it.each(named(voiceSamples))('%s', (_, sample) => {
    expect(fieldsOf(voiceProblems(sample.fields))).toEqual(expected(sample));
    const stored = toStoredCapability(
      speech?.fields ?? {},
      [{ id: 'child', fields: sample.fields }],
      credential,
      identity
    );
    expect(accepts(() => validateStoredCapability(stored))).toBe(sample.problem === null);
  });
});

describe('供应商连接的检查', () => {
  it.each(named(connectionSamples))('%s', (_, sample) => {
    expect(fieldsOf(connectionProblems(sample.fields))).toEqual(expected(sample));
  });
});

describe('供应商地址和密钥', () => {
  it.each(named(providerBaseUrlSamples))('地址：%s', (_, sample) => {
    expect(isProviderBaseUrl(sample.value)).toBe(sample.valid);
  });
  it.each(named(providerApiKeySamples))('密钥：%s', (_, sample) => {
    expect(isProviderApiKey(sample.value)).toBe(sample.valid);
  });
});
