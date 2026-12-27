import { describe, expect, it } from 'vitest';
import { ownedStudioPrompt } from '../../local-data/studio-draft';
import { applyIssue, templateState, type PromptTemplate } from './prompt-catalog';
import { plainPrompt, serializePrompt } from './prompt-state';

const plain: PromptTemplate = {
  id: 'plain',
  title: '不带参数的模板',
  purpose: '创意设计',
  style: '自然',
  tags: ['海岸'],
  prompt: '清晨的海岸，柔和金色光线。',
  image: '/prompt-art/coastline.svg',
  alt: '海岸构图示意',
  updatedAt: '2026-10-23',
  author: 'Aiao',
  source: 'Aiao 原创文本与构图示意',
  rights: 'aiao-original-text-and-svg',
  referenceModel: null,
  needsReference: false,
  featuredRank: 1
};
/** 产品出现两次，品牌必填但没有默认值。 */
const parametrized: PromptTemplate = {
  ...plain,
  id: 'parametrized',
  fields: [
    { id: 'product', label: '产品', defaultValue: '香水', required: true },
    { id: 'brand', label: '品牌', defaultValue: '', required: true }
  ],
  templateDocument: {
    type: 'doc',
    content: [
      {
        type: 'paragraph',
        content: [
          { type: 'text', text: '为 ' },
          { type: 'templateField', attrs: { fieldId: 'product' } },
          { type: 'text', text: ' 设计海报，品牌为 ' },
          { type: 'templateField', attrs: { fieldId: 'brand' } },
          { type: 'text', text: '，突出 ' },
          { type: 'templateField', attrs: { fieldId: 'product' } },
          { type: 'text', text: ' 的质感。' }
        ]
      }
    ]
  }
};
describe('prompt templates and parameters', () => {
  it('round trips JSON, multiline, literal braces and HTML as text with UTF16 accounting', () => {
    const text = '{"a":"{{not-a-field}}"}\n<script>alert(1)</script>\n😀';
    const result = serializePrompt(plainPrompt(text));
    expect(result).toEqual({ text, valid: true, issues: [] });
    expect(result.text.length).toBe(text.length);
  });
  it('expands only declared nodes, requires fields and synchronizes repeated values', () => {
    const state = templateState(parametrized);
    expect(serializePrompt(state).valid).toBe(false);
    state.values['brand'] = '<Aiao>{{inert}}';
    state.values['product'] = '陶器';
    const result = serializePrompt(state);
    expect(result.valid).toBe(true);
    expect(result.text.match(/陶器/g)).toHaveLength(2);
    expect(result.text).toContain('<Aiao>{{inert}}');
    expect(result.text).not.toContain('fieldId');
  });
  it('rejects unknown nodes, unknown field values and removed required nodes', () => {
    const state = templateState(parametrized);
    state.values['brand'] = 'Aiao';
    state.document.content = [{ type: 'paragraph', content: [{ type: 'text', text: '正文仍在' }] }];
    expect(serializePrompt(state).issues.join(' ')).toContain('缺少');
    state.values['unknown'] = 'not-trusted';
    expect(serializePrompt(state).valid).toBe(false);
    expect(
      serializePrompt({
        ...plainPrompt('safe'),
        document: {
          type: 'doc',
          content: [{ type: 'paragraph', content: [{ type: 'image' } as never] }]
        }
      }).valid
    ).toBe(false);
  });
  it('preserves 2001 characters rather than truncating, counts every repeated expansion', () => {
    expect(serializePrompt(plainPrompt('字'.repeat(2000))).valid).toBe(true);
    expect(serializePrompt(plainPrompt('字'.repeat(2001))).text).toHaveLength(2001);
    expect(serializePrompt(plainPrompt('字'.repeat(2001))).valid).toBe(false);
    const state = templateState(parametrized);
    state.values['brand'] = 'Aiao';
    state.values['product'] = '字'.repeat(1100);
    expect(serializePrompt(state).text.length).toBeGreaterThan(2200);
    expect(serializePrompt(state).valid).toBe(false);
  });
  it('贴进来 1500 行也存得进本机草稿，一个字不少，还能接着换行写', () => {
    const text = Array.from({ length: 1500 }, (_, index) => `第 ${index} 行`).join('\n');
    const state = plainPrompt(text);
    expect(ownedStudioPrompt(state)).toEqual(state);
    const result = serializePrompt(state);
    expect(result.text).toBe(text);
    expect(result.issues).toEqual([expect.stringContaining('超过 2000 字')]);
    const more = Array.from({ length: 100 }, () => ({ type: 'paragraph' as const, content: [] }));
    state.document.content!.push(...more);
    expect(ownedStudioPrompt(state)).toEqual(state);
    expect(serializePrompt(state).text).toBe(text + '\n'.repeat(100));
  });
  it('protects busy, reference-required and over-limit apply but allows copying full catalog text', () => {
    expect(applyIssue(plain, true)).toContain('正在生成');
    expect(applyIssue({ ...plain, needsReference: true }, false)).toContain('参考图');
    expect(applyIssue({ ...plain, prompt: 'x'.repeat(2001) }, false)).toContain('2000');
    expect(applyIssue({ ...plain, prompt: 'x'.repeat(2000) }, false)).toBeNull();
    expect(applyIssue(parametrized, false)).toBeNull(); // Required parameters can be filled after applying.
  });
});
