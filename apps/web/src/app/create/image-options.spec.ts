import { validatePlatformModels, type PlatformModel } from '@aiao-media/api-contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LocalMediaError } from '../../local-data/index';
import { ImageOptions, modelTags, readImageParameters, saveImageOptions, type ImageParameters } from './image-options';

const [gpt, gemini, plain] = validatePlatformModels({
  models: [
    {
      id: 'gpt',
      name: 'GPT',
      credits: 3,
      protocol: 'openai',
      sizes: ['1024x1024', '2048x2048', '1536x1024', '2048x1152', '1024x1536'],
      qualities: ['low', 'high'],
      complexities: ['low', 'high'],
      counts: [1, 2, 4],
      supportsImageEditing: true
    },
    {
      id: 'gemini',
      name: 'Gemini',
      credits: 2,
      protocol: 'gemini',
      imageOptions: [
        { aspectRatio: '1:1', resolution: '1K', outputSize: '1024x1024' },
        { aspectRatio: '1:1', resolution: '2K', outputSize: '2048x2048' },
        { aspectRatio: '16:9', resolution: '2K', outputSize: '2752x1536' }
      ],
      thinkingLevels: ['minimal', 'high'],
      counts: [1, 2],
      supportsImageEditing: true
    },
    { id: 'plain', name: 'Plain', credits: 1, protocol: 'minimax', sizes: ['1024x1024'] }
  ]
});
const remembered: ImageParameters = {
  aspectRatio: '16:9',
  size: '2048x1152',
  resolution: '',
  quality: 'high',
  complexity: 'low',
  thinkingLevel: '',
  count: 4
};

beforeEach(() => {
  vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:reference');
  vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);
});
afterEach(() => vi.restoreAllMocks());

function rig(models: PlatformModel[] = [gpt, gemini, plain]) {
  let locked = false;
  const changed = vi.fn(),
    ratioChanged = vi.fn();
  const options = new ImageOptions({ locked: () => locked, changed, ratioChanged });
  options.models.set(models);
  return { options, changed, ratioChanged, lock: () => (locked = true) };
}

describe('记住的参数和草稿的画幅', () => {
  it.each([
    ['模型、参数、草稿', ['adopt', 'recall', 'restore']],
    ['草稿、参数、模型', ['restore', 'recall', 'adopt']],
    ['参数、草稿、模型', ['recall', 'restore', 'adopt']],
    ['参数、模型、草稿', ['recall', 'adopt', 'restore']]
  ])('按%s的顺序读到，结果都一样：宽高比还是原来那个', (_name, order) => {
    const { options } = rig();
    const steps = {
      adopt: () => options.adopt(gpt),
      recall: () => options.recall(remembered),
      restore: () => options.restoreRatio('landscape')
    };
    for (const step of order) steps[step as keyof typeof steps]();
    options.adopt(gpt);
    expect(options.snapshot()).toEqual(remembered);
  });

  it('草稿换成另一档时用那一档的第一个，回到原来那一档又是记住的那个', () => {
    const { options, changed } = rig();
    options.recall(remembered);
    options.adopt(gpt);
    options.restoreRatio('portrait');
    expect([options.aspectRatioValue(), options.imageSize(), options.imageQuality()]).toEqual([
      '2:3',
      '1024x1536',
      'high'
    ]);
    options.restoreRatio('landscape');
    expect([options.aspectRatioValue(), options.imageSize()]).toEqual(['16:9', '2048x1152']);
    expect(changed).not.toHaveBeenCalled();
  });

  it('没有草稿时用记住的宽高比；两样都没有时用模型的第一个', () => {
    const { options } = rig();
    options.restoreRatio(null);
    options.adopt(gpt);
    expect(options.aspectRatioValue()).toBe('1:1');
    options.recall(remembered);
    options.adopt(gpt);
    expect([options.aspectRatioValue(), options.ratio()]).toEqual(['16:9', 'landscape']);
  });

  it('换了工作区，上一份选的参数和参考图都不带过去', () => {
    const { options } = rig();
    options.adopt(gpt);
    options.setAspectRatioValue('16:9');
    options.setImageCount(4);
    options.setReferenceImage(new File(['png'], 'cat.png'));
    options.forget();
    expect([options.ratio(), options.referenceImage()]).toEqual(['square', null]);
    options.adopt(gpt);
    expect(options.snapshot()).toMatchObject({ aspectRatio: '1:1', size: '1024x1024', count: 1 });
  });

  it('选项不开放时换成默认值并说明，记住的不改，又开放了接着用', () => {
    const { options, changed } = rig();
    options.recall(remembered);
    const limited = { ...gpt, qualities: ['low'], counts: [1, 2] };
    options.models.set([limited]);
    expect(options.adopt(limited)).toEqual(['质量', '张数']);
    expect([options.imageQuality(), options.imageCount()]).toEqual(['low', 1]);
    options.models.set([gpt]);
    expect(options.adopt(gpt)).toEqual([]);
    expect([options.imageQuality(), options.imageCount()]).toEqual(['high', 4]);
    expect(changed).not.toHaveBeenCalled();
  });
});

describe('换模型', () => {
  it('支持的保留，自己选过又不支持的才说', () => {
    const { options } = rig();
    options.adopt(gpt);
    // 都停在默认值上：换掉也不用说
    expect(options.choose('gemini')).toEqual([]);
    expect(options.snapshot()).toMatchObject({ resolution: '1K', size: '', quality: '', thinkingLevel: 'minimal' });
    options.choose('gpt');
    options.setAspectRatioValue('16:9');
    options.setImageQuality('high');
    options.setImageComplexity('high');
    options.setImageCount(2);
    options.setReferenceImage(new File(['png'], 'cat.png'));
    // 2048x1152 是 16:9 的默认值
    expect(options.choose('gemini')).toEqual(['质量', '复杂度']);
    expect([options.aspectRatioValue(), options.imageResolution(), options.imageCount()]).toEqual(['16:9', '2K', 2]);
    expect(options.referenceImage()?.name).toBe('cat.png');
    options.setImageThinkingLevel('high');
    expect(options.choose('plain')).toEqual(['宽高比', '思考强度', '张数', '参考图']);
    expect([options.aspectRatioValue(), options.ratio(), options.referenceImage()]).toEqual(['1:1', 'square', null]);
  });

  it('新模型没有草稿那一档画幅：说明换掉了，草稿跟着改；换回来不再变回去', () => {
    const wide: PlatformModel = { ...gpt, id: 'wide', sizes: ['2048x1152'], aspectRatios: ['16:9'] };
    const r = rig([gpt, wide]);
    r.options.restoreRatio('square');
    r.options.choose('gpt');
    expect([r.options.aspectRatioValue(), r.ratioChanged.mock.calls.length]).toEqual(['1:1', 0]);
    expect(r.options.choose('wide')).toContain('宽高比');
    expect([r.options.aspectRatioValue(), r.options.ratio(), r.ratioChanged.mock.calls.length]).toEqual([
      '16:9',
      'landscape',
      1
    ]);
    expect(r.options.choose('gpt')).toEqual([]);
    expect([r.options.aspectRatioValue(), r.ratioChanged.mock.calls.length]).toEqual(['16:9', 1]);
  });

  it('读目录时画幅已经换掉了，再换模型以屏幕上的为准，不悄悄变回草稿那一档', () => {
    const wide: PlatformModel = { ...gpt, id: 'wide', sizes: ['2048x1152'], aspectRatios: ['16:9'] };
    const r = rig([wide, gpt]);
    r.options.restoreRatio('square');
    r.options.adopt(wide);
    expect([r.options.aspectRatioValue(), r.ratioChanged.mock.calls.length]).toEqual(['16:9', 0]);
    expect(r.options.choose('gpt')).toEqual([]);
    expect([r.options.aspectRatioValue(), r.ratioChanged.mock.calls.length]).toEqual(['16:9', 1]);
  });

  it('自己选的分辨率新模型没有时要说', () => {
    const { options } = rig();
    options.adopt(gpt);
    options.setImageSize('2048x2048');
    expect(options.choose('gemini')).toEqual(['分辨率']);
    options.setImageResolution('2K');
    expect(options.choose('gpt')).toEqual(['分辨率']);
  });

  it('目录里没有这个模型时什么都不改', () => {
    const { options } = rig();
    options.adopt(gpt);
    options.setImageCount(2);
    options.modelId.set('gpt');
    expect(options.choose('missing')).toEqual([]);
    expect(options.imageCount()).toBe(2);
  });
});

describe('改参数', () => {
  it('改了就通知一次要记住；换宽高比还要存草稿', () => {
    const { options, changed, ratioChanged } = rig();
    options.adopt(gpt);
    options.setImageQuality('high');
    expect([changed.mock.calls.length, ratioChanged.mock.calls.length]).toEqual([1, 0]);
    options.setAspectRatioValue('3:2');
    expect([changed.mock.calls.length, ratioChanged.mock.calls.length]).toEqual([2, 1]);
    expect(options.summary()).toBe('3:2 · 1536 × 1024 · 1 张');
    // 尺寸属于别的宽高比时一起换
    options.setImageSize('2048x2048');
    expect(options.snapshot()).toMatchObject({ aspectRatio: '1:1', size: '2048x2048', quality: 'high' });
  });

  it('目录外的值和锁着的时候都不改', () => {
    const { options, changed, ratioChanged, lock } = rig();
    options.adopt(gemini);
    options.setAspectRatioValue('21:9');
    options.setImageSize('1024x1024');
    options.setImageResolution('4K');
    options.setImageThinkingLevel('low');
    options.setImageCount(9);
    lock();
    options.setRatio('landscape');
    options.setAspectRatioValue('16:9');
    options.setImageResolution('2K');
    options.setImageThinkingLevel('high');
    options.setImageCount(2);
    expect(options.snapshot()).toEqual({
      aspectRatio: '1:1',
      size: '',
      resolution: '1K',
      quality: '',
      complexity: '',
      thinkingLevel: 'minimal',
      count: 1
    });
    expect([changed.mock.calls.length, ratioChanged.mock.calls.length]).toEqual([0, 0]);
  });
});

it('能力标签只来自目录：参考图、最高分辨率、最多张数', () => {
  expect(modelTags(gpt)).toEqual(['支持参考图', '最高 2048 × 2048', '最多 4 张']);
  expect(modelTags(gemini)).toEqual(['支持参考图', '最高 2K', '最多 2 张']);
  expect(modelTags(plain)).toEqual(['最高 1024 × 1024', '最多 1 张']);
});

it.each([
  undefined,
  'null',
  '{broken',
  '[]',
  '"text"',
  '{"aspectRatio":"1:1"}',
  JSON.stringify({ ...remembered, count: '4' })
])('本机存着的参数读不懂时当成没有记过：%s', payload => {
  expect(readImageParameters(payload)).toBeNull();
});

describe('存到本机', () => {
  function memory() {
    const rows = new Map<string, { payload: string; revision: number }>();
    const savePreferences = vi.fn(async (changes: readonly { key: string; payload: string }[]) =>
      changes.map(({ key, payload }) => {
        const revision = (rows.get(key)?.revision ?? 0) + 1;
        rows.set(key, { payload, revision });
        return revision;
      })
    );
    return { rows, store: { preference: async (key: string) => rows.get(key) ?? null, savePreferences } };
  }

  it('读回来和存的一样；没变的不再写，免得另一个标签页跟着重读', async () => {
    const { rows, store } = memory();
    await saveImageOptions(store, 'gpt', remembered);
    expect(readImageParameters(rows.get('image-options-v1')!.payload)).toEqual(remembered);
    await saveImageOptions(store, 'gpt', remembered);
    expect(store.savePreferences).toHaveBeenCalledOnce();
    await saveImageOptions(store, 'gpt', { ...remembered, count: 1 });
    expect(store.savePreferences.mock.lastCall![0]).toEqual([
      { key: 'image-options-v1', payload: JSON.stringify({ ...remembered, count: 1 }), revision: 1 }
    ]);
  });

  it('另一个标签页刚好也在存：照最新的版本再写一次；别的错误照样抛出', async () => {
    const { rows, store } = memory();
    store.savePreferences.mockImplementationOnce(async () => {
      rows.set('platform-model-v1', { payload: '"gemini"', revision: 5 });
      throw new LocalMediaError('conflict', '另一标签页已修改设置');
    });
    await saveImageOptions(store, 'gpt', remembered);
    expect(store.savePreferences.mock.lastCall![0]).toContainEqual({
      key: 'platform-model-v1',
      payload: '"gpt"',
      revision: 5
    });
    store.savePreferences.mockRejectedValueOnce(new Error('disk full'));
    await expect(saveImageOptions(store, 'gemini', remembered)).rejects.toThrow('disk full');
  });
});
