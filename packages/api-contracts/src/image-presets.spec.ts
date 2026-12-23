import { describe, expect, it } from 'vitest';
import { officialImagePresets } from './image-presets.ts';
import { validatePlatformModels } from './platform-model.ts';

describe('官方图片预设', () => {
  it('型号清单固定，配置里按型号引用它们', () => {
    expect([...officialImagePresets.keys()]).toEqual([
      'gpt-image-2.6-flare',
      'gpt-image-2.6-sunburst',
      'gpt-image-2.5-flare',
      'gpt-image-2.5-sunburst',
      'gemini-nano-banana-2.1',
      'gemini-3.1-flash-image',
      'gemini-3.1-flash-lite-image',
      'gemini-3-pro-image',
      'gemini-2.5-flash-image'
    ]);
  });

  it.each([...officialImagePresets])('%s 加上标识、名称和积分就是有效的平台模型', (model, preset) => {
    const [parsed] = validatePlatformModels({ models: [{ ...preset, id: model, name: model, credits: 1 }] });
    expect(parsed).toMatchObject(structuredClone(preset));
  });
});
