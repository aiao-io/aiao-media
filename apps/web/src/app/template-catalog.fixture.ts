import { starterTemplates } from '@aiao-media/api-contracts/starter-templates';
import type { PromptTemplate } from './prompts/prompt-catalog';
import { saveCachedCatalog, type CatalogEntry } from './template-catalog.ts';

/**
 * 只给单元测试和浏览器用例用的线上目录，产品代码不要引用：清单会因此打进用户端产物。
 *
 * 首批模板都不带参数，这里补一条带参数的。标题和封面沿用以前内置的那条，标识换掉：
 * `coffee` 留给「旧草稿的模板已经不在目录里」的用例。
 */
export const parametrizedTemplate: PromptTemplate = {
  id: 'fixture-parameters',
  title: '把一杯咖啡，拍成一张好海报',
  purpose: '产品海报',
  style: '自然光 / 日式留白 / 产品摄影',
  tags: ['自然光', '日式留白', '产品摄影'],
  prompt:
    '为一家独立咖啡店设计一张日式编辑风格海报。手冲咖啡、米白纸张质感、清晨柔和自然光，大面积留白，加入「慢一点，香一点」的中文标题。整体安静、温暖。',
  image: '/image-examples/coffee.jpg',
  alt: '把一杯咖啡，拍成一张好海报 — 社区参考示例',
  updatedAt: '2026-10-23',
  author: '蛋黄堡',
  source: 'https://github.com/YouMind-OpenLab/awesome-gpt-image-2',
  rights: 'community-reference',
  referenceModel: null,
  needsReference: false,
  featuredRank: 1,
  fields: [
    { id: 'product', label: '产品', defaultValue: '手冲咖啡', required: true },
    { id: 'headline', label: '标题', defaultValue: '慢一点，香一点', required: true }
  ],
  templateDocument: {
    type: 'doc',
    content: [
      {
        type: 'paragraph',
        content: [
          { type: 'text', text: '设计一张日式编辑风格海报。主体是' },
          { type: 'templateField', attrs: { fieldId: 'product' } },
          { type: 'text', text: '，米白纸张质感、柔和自然光，大面积留白。中文标题是「' },
          { type: 'templateField', attrs: { fieldId: 'headline' } },
          { type: 'text', text: '」。整体安静、温暖，有生活的气息。' }
        ]
      }
    ]
  }
};
export const fixtureTemplates: readonly PromptTemplate[] = [parametrizedTemplate, ...starterTemplates];

/** `/api/templates` 的响应体。 */
export function catalogBody(
  templates: readonly PromptTemplate[] = fixtureTemplates,
  revision = 1
): { templates: CatalogEntry[] } {
  return { templates: templates.map(template => ({ template, revision })) };
}
/** 让页面像以前联网打开过一样带着上次的目录；要在创建组件之前调用。 */
export function cacheFixtureCatalog(templates?: readonly PromptTemplate[], revision?: number): void {
  saveCachedCatalog(localStorage, catalogBody(templates, revision).templates);
}
