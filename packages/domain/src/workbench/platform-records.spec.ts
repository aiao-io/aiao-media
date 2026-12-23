import { validateStoredCapability, validateStoredImageModel } from '@aiao-media/api-contracts';
import { describe, expect, it } from 'vitest';
import {
  imageOptionSamples,
  publicCapabilitySamples,
  publicImageModelSamples,
  voiceSamples
} from './capability-samples.js';
import { toStoredCapability, toStoredImageModel } from './platform-records.js';
import type { RecordSample } from './record-sample.js';
import { numberLines, recordFlag, textLines, type RecordFields } from './record-values.js';

const credential = { baseUrl: 'https://api.example.test/v1', apiKey: 'sk-fixture' };
const identity = { id: '10000000-0000-4000-8000-000000000001', revision: 7 };
const pick = (samples: readonly RecordSample[], name: string): RecordFields => {
  const found = samples.find(sample => sample.name === name);
  if (!found) throw new Error(`没有样例：${name}`);
  return found.fields;
};
const child = (id: string, fields: RecordFields) => ({ id, fields });
const model = (name: string, options: Parameters<typeof toStoredImageModel>[1] = []) =>
  toStoredImageModel(pick(publicImageModelSamples, name), options, credential);
const capability = (name: string, voices: Parameters<typeof toStoredCapability>[1] = []) =>
  toStoredCapability(pick(publicCapabilitySamples, name), voices, credential, identity);
const voice = pick(voiceSamples, '音色');

describe('记录里取值的读法', () => {
  it('多行文本一行一项，去掉首尾空白和空行', () => {
    expect(textLines(' a \r\n\r\n\u3000b\u3000\rc\n')).toEqual(['a', 'b', 'c']);
    for (const blank of [null, undefined, '', ' \n\t']) expect(textLines(blank)).toEqual([]);
    expect(textLines(1024)).toBe(1024);
  });

  it('数字按行转换，写得不像数字的留着文本', () => {
    expect(numberLines('1\n 0.8 \n2.0\n0')).toEqual([1, 0.8, 2, 0]);
    const odd = ['01', '+1', '-1', '1e1', '.5', '1.', '１', '1,2', '0x10', '1 2', 'Infinity', '1.1234567'];
    expect(numberLines(odd.join('\n'))).toEqual(odd);
    expect(numberLines(null)).toEqual([]);
    expect(numberLines(true)).toBe(true);
  });

  it('布尔值认 0、1、true、false，认不出来的原样留着', () => {
    expect([0, 1, false, true, null, undefined, ''].map(recordFlag)).toEqual([
      false,
      true,
      false,
      true,
      false,
      false,
      false
    ]);
    expect([2, 'yes'].map(recordFlag)).toEqual([2, 'yes']);
  });
});

describe('图片模型换成存着的格式', () => {
  it('没填的整项省略，可见范围、排序和备注不带过去', () => {
    const bare = {
      id: 'standard',
      name: '平台生图',
      credits: 3,
      protocol: 'openai',
      model: 'image-upstream',
      ...credential
    };
    expect(model('OpenAI 兼容模型，列表都空着')).toEqual(bare);
    expect(model('可以不填的字段都不存在')).toEqual(bare);
    expect(model('列表只有空白，当作没填')).toEqual(bare);
    expect(model('能力预设写成空文本')).toEqual(bare);
    // 省略和写成 undefined 对数据库是一回事，对「有没有这个键」不是
    expect(Object.keys(model('列表只有空白，当作没填')).sort()).toEqual(Object.keys(bare).sort());
  });

  it('列表拆行，张数转成数字，开关转成布尔', () => {
    expect(model('OpenAI 兼容模型，列表都填了')).toMatchObject({
      sizes: ['1024x1024', '1536x1024', '1024x1536', '2048x1152'],
      qualities: ['auto', 'low', 'medium', 'high', 'xhigh', 'max'],
      complexities: ['low', 'medium', 'high'],
      counts: [1, 2, 4, 10],
      supportsImageEditing: true
    });
    expect(model('支持参考图写成 0')).toMatchObject({ supportsImageEditing: false });
    expect(model('支持参考图写成 true')).toMatchObject({ supportsImageEditing: true });
    expect(model('支持参考图写成 false')).toMatchObject({ supportsImageEditing: false });
  });

  it('官方预设只记名字，没填的由接口补；填了「否」的参考图要写出来', () => {
    const preset = model('官方预设，其余空着');
    expect(preset).toMatchObject({ preset: 'official', model: 'gpt-image-2.6-flare' });
    expect(preset).not.toHaveProperty('supportsImageEditing');
    expect(validateStoredImageModel(preset)).toMatchObject({ supportsImageEditing: true, counts: [1, 2, 3, 4] });
    expect(validateStoredImageModel(model('官方预设，另选了尺寸、质量并关掉参考图'))).toMatchObject({
      sizes: ['1024x1024'],
      qualities: ['high'],
      counts: [1],
      supportsImageEditing: false
    });
  });

  it('画幅组合按排序写进去，空着的排在最后，一样的按记录标识', () => {
    const landscape = pick(imageOptionSamples, '横向');
    const square = pick(imageOptionSamples, '方形');
    const stored = model('Gemini 自定义模型', [
      child('c', { ...landscape, resolution: '4K', position: null }),
      child('b', { ...landscape, position: 2 }),
      child('d', { ...square, position: 0 }),
      child('a', { ...landscape, resolution: '2K', position: 2 })
    ]);
    expect(stored).toMatchObject({
      imageOptions: [
        { aspectRatio: '1:1', resolution: '512', outputSize: '512x512' },
        { aspectRatio: '16:9', resolution: '2K', outputSize: '1376x768' },
        { aspectRatio: '16:9', resolution: '1K', outputSize: '1376x768' },
        { aspectRatio: '16:9', resolution: '4K', outputSize: '1376x768' }
      ]
    });
    expect(validateStoredImageModel(stored)).toMatchObject({
      aspectRatios: ['1:1', '16:9'],
      resolutions: ['512', '2K', '1K', '4K']
    });
  });
});

describe('音视频能力换成存着的格式', () => {
  const base = { ...credential, providerInstanceId: identity.id, providerRevision: 7 };

  it('语音合成', () => {
    expect(
      capability('语音合成', [
        child('b', { ...voice, position: 2 }),
        child('a', { ...voice, name: '御姐', voiceKey: 'female-yujie', position: 1 })
      ])
    ).toEqual({
      ...base,
      kind: 'audio',
      operation: 'text-to-speech',
      label: '文字转语音',
      modelId: 'speech-2.8-hd',
      credits: 1,
      protocol: 'minimax',
      model: 'speech-2.8-hd',
      path: '/t2a_v2',
      input: { textMaxLength: 500 },
      parameters: {
        languages: ['zh-CN', 'en-US'],
        speeds: [0.8, 1, 1.25],
        voices: [
          { id: 'female-yujie', label: '御姐' },
          { id: 'male-qn-qingse', label: '青涩青年' }
        ]
      },
      output: { mediaTypes: ['audio/wav'], maxBytes: 8_388_608, maxDurationMs: 120_000 }
    });
  });

  it('语音转写没填语言时写空数组，不能省略', () => {
    expect(capability('语音转写，语言空着表示不限')).toEqual({
      ...base,
      kind: 'audio',
      operation: 'speech-to-text',
      label: '语音转文字',
      modelId: 'asr',
      credits: 1,
      protocol: 'minimax',
      model: 'asr-1.0',
      path: '/speech_to_text',
      input: { mediaTypes: ['audio/wav'], maxBytes: 16_777_216, maxDurationMs: 500_000 },
      parameters: { languages: [] },
      output: { mediaTypes: ['application/json'] }
    });
  });

  it('生成音乐：没填路径时省略，纯音乐的三种选择', () => {
    const music = capability('生成音乐，纯音乐由用户选');
    expect(music).toEqual({
      ...base,
      kind: 'audio',
      operation: 'text-to-music',
      label: '生成音乐',
      modelId: 'music-2.6',
      credits: 1,
      protocol: 'minimax',
      model: 'music-2.6',
      input: { textMaxLength: 1000 },
      parameters: { durationsSeconds: [30, 60], instrumental: [true, false] },
      output: { mediaTypes: ['audio/wav'], maxBytes: 33_554_432, maxDurationMs: 300_000 }
    });
    expect(music).not.toHaveProperty('path');
    expect(capability('生成音乐，始终是纯音乐')).toMatchObject({ parameters: { instrumental: [true] } });
    expect(capability('生成音乐，始终有人声')).toMatchObject({ parameters: { instrumental: [false] } });
  });

  it('生成视频', () => {
    expect(capability('生成视频')).toEqual({
      ...base,
      kind: 'video',
      operation: 'text-to-video',
      label: '生成视频',
      modelId: 'hailuo',
      credits: 1,
      protocol: 'minimax',
      model: 'MiniMax-Hailuo-02',
      path: '/video_generation',
      input: { textMaxLength: 1000 },
      parameters: { ratios: ['16:9', '9:16'], durationsSeconds: [6, 10], resolutions: ['720p', '1080p'] },
      output: { mediaTypes: ['video/mp4'], maxBytes: 67_108_864, maxDurationMs: 300_000 }
    });
  });

  it('用不到的字段不带过去', () => {
    expect(capability('用不到的字段填了也不影响', [child('a', voice)])).toEqual(
      capability('语音合成', [child('a', voice)])
    );
  });

  it('公开标识和修订号由发布的一方给，不用记录标识', () => {
    expect(validateStoredCapability(capability('生成视频'))).toMatchObject({
      providerInstanceId: identity.id,
      providerRevision: 7
    });
  });
});
