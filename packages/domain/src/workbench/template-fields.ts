/**
 * 提示词模板的取值范围和显示名：实体声明、检查提示用同一份。
 * 不依赖 `@aiao/rx`，命令服务和数据库用例可以直接加载。
 */

/** 使用依据，与公开目录的 `rights` 相同。 */
export const TEMPLATE_RIGHTS = ['aiao-original-text-and-svg', 'community-reference'] as const;
/** 可见范围。只有「公开」会进公开目录，撤下就是改回「内部」再合并。 */
export const TEMPLATE_VISIBILITIES = ['internal', 'public'] as const;

export type TemplateRights = (typeof TEMPLATE_RIGHTS)[number];
export type TemplateVisibility = (typeof TEMPLATE_VISIBILITIES)[number];

/** 字段显示名，键的顺序就是登记的字段顺序。 */
export const TEMPLATE_FIELD_LABELS = {
  name: '标题',
  key: '标识',
  prompt: '提示词',
  purpose: '用途',
  style: '风格',
  tags: '标签（每行一个）',
  image: '封面',
  alt: '封面替代文本',
  author: '作者',
  source: '来源',
  rights: '使用依据',
  needsReference: '需要参考图',
  referenceModel: '参考模型',
  featuredRank: '推荐位',
  visibility: '可见范围',
  note: '备注'
} as const;

export type TemplateField = keyof typeof TEMPLATE_FIELD_LABELS;

/** 推荐位的上限，与公开目录的校验一致。 */
export const TEMPLATE_RANK_MAX = 1_000_000;
