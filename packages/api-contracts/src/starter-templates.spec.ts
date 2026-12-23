import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { validatePublishedTemplate } from './contracts/product-data.mjs';
import { starterTemplates } from './starter-templates';

describe('首批提示词模板', () => {
  it('一共 11 条，标识不重复，没有带参数的 coffee', () => {
    const ids = starterTemplates.map(template => template.id);
    expect(ids).toEqual([
      'ceramic',
      'map',
      'illustration',
      'vr',
      'portrait',
      'minimal-perfume',
      'coastline',
      'botanical-poster',
      'quiet-portrait',
      'night-city',
      'festival-poster'
    ]);
    expect(new Set(starterTemplates.map(template => template.purpose)).size).toBe(4);
  });

  it.each(starterTemplates.map(template => [template.id, template] as const))(
    '%s 原样通过公开目录校验，不带参数',
    (_id, template) => {
      expect(validatePublishedTemplate(template)).toEqual(template);
      expect(template).not.toHaveProperty('fields');
      expect(template).not.toHaveProperty('templateDocument');
    }
  );

  it('按推荐位排好序，每条推荐位不同', () => {
    const ranks = starterTemplates.map(template => template.featuredRank ?? Number.NaN);
    expect(ranks).toEqual([...new Set(ranks)].sort((a, b) => a - b));
  });

  it('不从包入口导出，用户端引用契约时不会带上这份清单', () => {
    expect(readFileSync(new URL('./index.ts', import.meta.url), 'utf8')).not.toContain('starter-templates');
  });
});
