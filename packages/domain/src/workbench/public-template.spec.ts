import { validatePublishedTemplate, type PromptTemplate as PublicTemplate } from '@aiao-media/api-contracts';
import { starterTemplates } from '@aiao-media/api-contracts/starter-templates';
import { describe, expect, it } from 'vitest';
import { fromPublicTemplate, toPublicTemplate } from './public-template.js';
import { publicTemplateSamples } from './template-samples.js';

const sample = (name: string) => {
  const found = publicTemplateSamples.find(item => item.name === name);
  if (!found) throw new Error(`没有样例：${name}`);
  return toPublicTemplate(found.fields, '2026-12-23');
};

describe('工作台记录换成公开模板', () => {
  it('字段逐个对应，可见范围和备注不公开', () => {
    expect(sample('原创模板')).toEqual({
      id: 'ceramic-cup',
      title: '一只陶杯',
      purpose: '产品图',
      style: '写实',
      tags: ['静物', '暖色'],
      prompt: '清晨窗边的一只陶杯\n柔和的侧光',
      image: '/prompt-art/ceramic-still.svg',
      alt: '窗边的陶杯',
      updatedAt: '2026-12-23',
      author: 'Aiao',
      source: 'Aiao 原创文本与构图示意',
      rights: 'aiao-original-text-and-svg',
      referenceModel: null,
      needsReference: false,
      featuredRank: 3
    });
  });

  it('空着的用途和风格补默认值，参考模型和推荐位写 null，标签为空数组', () => {
    expect(sample('只有必填内容，其余字段不存在')).toMatchObject({
      purpose: '创意设计',
      style: '通用',
      tags: [],
      needsReference: false,
      referenceModel: null,
      featuredRank: null
    });
    expect(sample('用途和风格空着')).toMatchObject({ purpose: '创意设计', style: '通用' });
    expect(sample('参考模型空文本')).toMatchObject({ referenceModel: null });
  });

  it('标签一行一个，去掉首尾空白和空行', () => {
    expect(sample('标签带空行、首尾空白和 Windows 换行').tags).toEqual(['静物', '暖色']);
    expect(sample('标签只有空白').tags).toEqual([]);
  });

  it('布尔值认 0、1、true、false', () => {
    expect(sample('原创模板').needsReference).toBe(false);
    expect(sample('需要参考图写成 1').needsReference).toBe(true);
    expect(sample('需要参考图写成 true').needsReference).toBe(true);
    expect(sample('需要参考图写成 false').needsReference).toBe(false);
  });

  it('标题原样保留，不去首尾空白', () => {
    expect(sample('标题带首尾空白').title).toBe(' 一只陶杯 ');
  });
});

describe('公开模板换成工作台记录', () => {
  it.each(starterTemplates.map(template => [template.id, template] as const))(
    '打包模板 %s 换过去再换回来不变',
    (_, template) => {
      const record = fromPublicTemplate(template);
      expect(record).toMatchObject({ key: template.id, name: template.title, visibility: 'public', note: null });
      expect(validatePublishedTemplate(toPublicTemplate(record, template.updatedAt))).toEqual(template);
    }
  );

  it('布尔值写成 0 和 1，可见范围可以指定', () => {
    const template = { ...starterTemplates[0], needsReference: true };
    expect(fromPublicTemplate(template, 'internal')).toMatchObject({ needsReference: 1, visibility: 'internal' });
    expect(fromPublicTemplate({ ...template, needsReference: false }).needsReference).toBe(0);
  });

  it('标签里的换行合成一行，没有标签时写 null', () => {
    const template: PublicTemplate = { ...starterTemplates[0], tags: [' 静物 ', '暖色\n柔光'] };
    expect(fromPublicTemplate(template).tags).toBe('静物\n暖色 柔光');
    expect(fromPublicTemplate({ ...template, tags: [] }).tags).toBeNull();
  });
});
