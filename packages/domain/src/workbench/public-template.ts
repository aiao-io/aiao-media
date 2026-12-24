import type { PromptTemplate as PublicTemplate } from '@aiao-media/api-contracts';
import { isBlank, recordFlag, textLines, type RecordFields, type RecordValue } from './record-values.ts';
import type { TemplateRights, TemplateVisibility } from './template-fields.ts';

/** 公开目录里一条模板的字段，不含工作台没有的 `templateDocument` 和 `fields`。 */
export type PublicTemplateField = Exclude<keyof PublicTemplate, 'templateDocument' | 'fields'>;

/** 由工作台记录得到、还没校验的公开模板。 */
export type PublicTemplateCandidate = Record<PublicTemplateField, unknown>;

/** 写进工作台记录的一条提示词模板，字段齐全。 */
export type PromptTemplateRecord = {
  name: string;
  key: string;
  prompt: string | null;
  purpose: string | null;
  style: string | null;
  tags: string | null;
  image: string | null;
  alt: string | null;
  author: string | null;
  source: string | null;
  rights: TemplateRights | null;
  needsReference: 0 | 1;
  referenceModel: string | null;
  featuredRank: number | null;
  visibility: TemplateVisibility;
  note: string | null;
};

/** 用途和风格空着时公开目录里写的值，与迁移 026 的 `template_public_payload` 相同。 */
export const DEFAULT_TEMPLATE_PURPOSE = '创意设计';
export const DEFAULT_TEMPLATE_STYLE = '通用';

/**
 * 工作台记录换成公开目录里的模板。只做转换不做校验：能不能公开由 `validatePublishedTemplate` 判断。
 *
 * @param fields - 记录的字段
 * @param updatedAt - 发布日期 `YYYY-MM-DD`；工作台不存它，只在其他内容变化时更新
 */
export function toPublicTemplate(fields: RecordFields, updatedAt: string): PublicTemplateCandidate {
  const text = (value: RecordValue | undefined, blank: string | null = '') => (isBlank(value) ? blank : value);
  return {
    id: text(fields['key']),
    title: text(fields['name']),
    purpose: text(fields['purpose'], DEFAULT_TEMPLATE_PURPOSE),
    style: text(fields['style'], DEFAULT_TEMPLATE_STYLE),
    tags: textLines(fields['tags']),
    prompt: text(fields['prompt']),
    image: text(fields['image']),
    alt: text(fields['alt']),
    updatedAt,
    author: text(fields['author']),
    source: text(fields['source']),
    rights: text(fields['rights']),
    referenceModel: text(fields['referenceModel'], null),
    needsReference: recordFlag(fields['needsReference']),
    featuredRank: text(fields['featuredRank'], null)
  };
}

/**
 * 公开目录里的模板换成工作台记录，导入现有目录和打包模板时用。
 *
 * @remarks 工作台不支持带参数的模板，`templateDocument` 和 `fields` 会丢掉，只留 `prompt` 的文本。
 * 布尔值按管理端浏览器的写法存成 0 和 1，避免同一个值在两边写法不同。
 *
 * @param template - 校验过的公开模板
 * @param visibility - 导入后的可见范围，默认公开
 */
export function fromPublicTemplate(
  template: PublicTemplate,
  visibility: TemplateVisibility = 'public'
): PromptTemplateRecord {
  // 标签里本来就有换行时合成一行，否则读回来会变成两个标签
  const tags = template.tags.map(tag => tag.trim().replace(/\s*[\r\n]+\s*/g, ' '));
  return {
    name: template.title,
    key: template.id,
    prompt: template.prompt,
    purpose: template.purpose,
    style: template.style,
    tags: tags.length > 0 ? tags.join('\n') : null,
    image: template.image,
    alt: template.alt,
    author: template.author,
    source: template.source,
    rights: template.rights,
    needsReference: template.needsReference ? 1 : 0,
    referenceModel: template.referenceModel,
    featuredRank: template.featuredRank,
    visibility,
    note: null
  };
}
