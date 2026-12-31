import { describe, expect, it } from 'vitest';
import {
  isProviderApiKey,
  isProviderBaseUrl,
  validateStoredCapability,
  validateStoredImageModel
} from './platform-configuration.ts';

const provider = { baseUrl: 'https://api.example.test/v1', apiKey: 'sk-fixture' };
const image = {
  ...provider,
  id: 'standard',
  name: '平台生图',
  model: 'image-upstream',
  credits: 3,
  protocol: 'openai' as const
};
const speechToText = {
  ...provider,
  providerInstanceId: '10000000-0000-4000-8000-000000000021',
  providerRevision: 2,
  kind: 'audio' as const,
  operation: 'speech-to-text' as const,
  label: '语音转文字',
  modelId: 'asr',
  credits: 1,
  protocol: 'minimax' as const,
  model: 'asr-1.0',
  path: '/speech_to_text',
  input: { mediaTypes: ['audio/wav'], maxBytes: 1024, maxDurationMs: 500_000 },
  parameters: { languages: [] },
  output: { mediaTypes: ['application/json'] }
};
const speech = {
  ...speechToText,
  operation: 'text-to-speech' as const,
  path: '/t2a_v2',
  input: { textMaxLength: 500 },
  parameters: { languages: ['zh-CN'], voices: [{ id: 'a', label: '女声' }], speeds: [1] },
  output: { mediaTypes: ['audio/wav'], maxBytes: 1024, maxDurationMs: 1000 }
};

describe('平台配置里存的图片模型', () => {
  it('去掉地址、上游型号、密钥和预设，剩下的就是公开目录里的模型', () => {
    expect(validateStoredImageModel(image)).toEqual({
      id: 'standard',
      name: '平台生图',
      credits: 3,
      protocol: 'openai',
      sizes: ['1024x1024', '1536x1024', '1024x1536'],
      aspectRatios: ['1:1', '3:2', '2:3'],
      resolutions: [],
      // 没填质量的 OpenAI 模型只给「低」，和接口现在的做法一样
      qualities: ['low'],
      complexities: [],
      thinkingLevels: [],
      counts: [1],
      supportsImageEditing: false
    });
  });

  it('官方预设补上没填的，填了的以填的为准', () => {
    const preset = { ...image, model: 'gpt-image-2.6-flare', preset: 'official' as const };
    expect(validateStoredImageModel(preset)).toMatchObject({
      complexities: ['high', 'medium', 'low'],
      counts: [1, 2, 3, 4],
      supportsImageEditing: true
    });
    expect(
      validateStoredImageModel({ ...preset, sizes: ['1024x1024'], qualities: ['high'], supportsImageEditing: false })
    ).toMatchObject({ sizes: ['1024x1024'], aspectRatios: ['1:1'], qualities: ['high'], supportsImageEditing: false });
  });

  it.each([
    ['没有协议', { protocol: undefined }],
    ['协议不在范围内', { protocol: 'azure' }],
    ['官方预设里没有这个型号', { preset: 'official' }],
    ['预设不在范围内', { preset: 'custom' }],
    ['协议和官方预设的不一样', { preset: 'official', model: 'gemini-3-pro-image' }],
    ['上游型号带空格', { model: 'image upstream' }],
    ['地址不是 https', { baseUrl: 'http://api.example.test/v1' }],
    ['密钥带换行', { apiKey: 'sk-fixture\n' }],
    ['没有密钥', { apiKey: undefined }],
    ['还是旧的环境变量写法', { secret: 'IMAGE_KEY' }],
    ['积分为 0', { credits: 0 }]
  ])('拒绝：%s', (_, patch) => {
    expect(() => validateStoredImageModel({ ...image, ...patch })).toThrow('平台图片模型配置无效');
  });
});

describe('平台配置里存的音视频能力', () => {
  it('去掉私密字段后就是公开目录里的能力', () => {
    const { baseUrl, apiKey, model, protocol, path, ...published } = speechToText;
    expect([baseUrl, apiKey, model, protocol, path]).not.toContain(undefined);
    expect(validateStoredCapability(speechToText)).toEqual(published);
    expect(validateStoredCapability({ ...speechToText, path: undefined })).toEqual(published);
  });

  it('MiniMax 自己的转写接口最长 500 秒，路径末尾多一个斜杠也算', () => {
    const long = { ...speechToText, input: { ...speechToText.input, maxDurationMs: 500_001 } };
    for (const path of ['/speech_to_text', '/speech_to_text/', '/v2/speech_to_text//'])
      expect(() => validateStoredCapability({ ...long, path }), path).toThrow('平台媒体能力配置无效');
    expect(() => validateStoredCapability({ ...long, path: undefined })).not.toThrow();
    expect(() => validateStoredCapability({ ...long, protocol: 'openai' })).not.toThrow();
  });

  it('同一项里可选的语言、语速和音色不能重复，否则用户看到两个一样的选项', () => {
    const [voice] = speech.parameters.voices;
    expect(() => validateStoredCapability(speech)).not.toThrow();
    for (const repeated of [{ languages: ['zh-CN', 'zh-CN'] }, { speeds: [1, 1] }])
      expect(() => validateStoredCapability({ ...speech, parameters: { ...speech.parameters, ...repeated } })).toThrow(
        '平台媒体能力配置无效'
      );
    // 名称不同也算同一个音色：发给供应商的是编号
    expect(() =>
      validateStoredCapability({
        ...speech,
        parameters: { ...speech.parameters, voices: [voice, { ...voice, label: '女声二' }] }
      })
    ).toThrow('平台媒体能力配置无效');
  });

  it.each([
    ['没有协议', { protocol: undefined }],
    ['协议不支持音视频', { protocol: 'gemini' }],
    ['上游型号带空格', { model: 'asr 1.0' }],
    ['路径没有以斜杠开头', { path: 'speech_to_text' }],
    ['路径带参数', { path: '/speech_to_text?debug=1' }],
    ['地址带账号', { baseUrl: 'https://user:secret@api.example.test/v1' }],
    ['密钥为空', { apiKey: '' }],
    ['公开标识是 UUIDv7', { providerInstanceId: '019b0000-0000-7000-8000-000000000021' }],
    ['多出不认识的字段', { note: '备注' }]
  ])('拒绝：%s', (_, patch) => {
    expect(() => validateStoredCapability({ ...speechToText, ...patch })).toThrow('平台媒体能力配置无效');
  });
});

describe('供应商地址和密钥', () => {
  it('地址只收 https 的公网域名，不带端口、账号、参数和锚点', () => {
    for (const url of [
      'https://api.example.test',
      'https://api.example.test:443/v1/',
      'https://localhost.example.test/v1'
    ])
      expect(isProviderBaseUrl(url), url).toBe(true);
    for (const url of [
      '',
      'api.example.test/v1',
      'http://api.example.test/v1',
      ' https://api.example.test/v1',
      'https://api.example.test/v1\n',
      'https://api.example.test/v 1',
      'https://user@api.example.test/v1',
      'https://api.example.test/v1?key=1',
      'https://api.example.test/v1#top',
      'https://api.example.test\\v1',
      'https://api.example.test:99999/v1',
      'https://api.example.test:8443/v1',
      'https://203.0.113.7/v1',
      'https://127.1/v1',
      'https://2130706433/v1',
      'https://[::1]/v1',
      'https://[::ffff:127.0.0.1]/v1',
      'https://gateway/v1',
      'https://gateway./v1',
      'https://localhost/v1',
      'https://LOCALHOST./v1',
      'https://api.localhost/v1',
      'https://nas.local/v1',
      'https://nas.local./v1',
      'https://metadata.google.internal/v1',
      'https://api<x>.example.test/v1',
      null
    ])
      expect(isProviderBaseUrl(url), String(url)).toBe(false);
  });

  it('密钥只收可见的英文字符，最长 4096', () => {
    for (const key of ['sk-1', '!~', 'k'.repeat(4096)]) expect(isProviderApiKey(key)).toBe(true);
    for (const key of ['', 'sk 1', 'sk-1\n', '\tsk-1', '密钥', 'k'.repeat(4097), 1])
      expect(isProviderApiKey(key)).toBe(false);
  });
});
