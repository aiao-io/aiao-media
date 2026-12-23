import { isBlank, templateProblems, type RecordFields, type TemplateField } from '@aiao-media/domain/workbench';
import type { EntityFormData, FormFieldConfig, FormFieldValidationError } from '@aiao/rx-model/headless';

/**
 * 封面能选的图片，都随用户端一起发布（`apps/web/public`）。后台不上传图片。
 * 原创模板只能用 `/prompt-art/` 的插画，社区参考只能用 `/image-examples/` 的照片。
 */
export const TEMPLATE_COVERS: Readonly<Record<string, string>> = {
  '/prompt-art/alpine-dawn.svg': '原创 · 高山晨光',
  '/prompt-art/botanical-poster.svg': '原创 · 植物海报',
  '/prompt-art/ceramic-still.svg': '原创 · 陶器静物',
  '/prompt-art/coastline.svg': '原创 · 海岸线',
  '/prompt-art/coffee-launch.svg': '原创 · 咖啡上新',
  '/prompt-art/festival-poster.svg': '原创 · 节日海报',
  '/prompt-art/minimal-perfume.svg': '原创 · 极简香水',
  '/prompt-art/night-city.svg': '原创 · 城市夜景',
  '/prompt-art/product-reference.svg': '原创 · 产品参考',
  '/prompt-art/quiet-portrait.svg': '原创 · 安静人像',
  '/prompt-art/reading-portrait.svg': '原创 · 阅读人像',
  '/prompt-art/structured-poster.svg': '原创 · 分栏海报',
  '/image-examples/ceramic.jpg': '社区 · 陶器',
  '/image-examples/coffee.jpg': '社区 · 咖啡',
  '/image-examples/illustration.jpg': '社区 · 日常插画',
  '/image-examples/map.jpg': '社区 · 城市地图',
  '/image-examples/portrait.jpg': '社区 · 人像',
  '/image-examples/vr.jpg': '社区 · VR 产品图'
};

const HELP: Record<TemplateField, string> = {
  name: '用户在灵感页看到的名字。',
  key: '写进公开目录的编号，小写字母开头，只用小写字母、数字和连字符。公开以后不要改，改了等于换一个模板。',
  prompt: '模板正文，用户使用模板时会填进输入框。',
  purpose: '例如「产品海报」，灵感页可以按它筛选。空着公开时写成「创意设计」。',
  style: '例如「极简」。空着公开时写成「通用」。',
  tags: '每行一个，最多 20 个。',
  image: '只能选随应用发布的图片。原创模板选「原创」，社区参考选「社区」。',
  alt: '给看不见图片的人读的说明，写画面里有什么。',
  author: '写在模板下面的署名。社区参考填原作者。',
  source: '文字和图片从哪里来。社区参考要填 github.com 或 x.com 的 https 链接，原创写「Aiao 原创」就行。',
  rights: '决定封面和来源要怎么填：原创用插画封面，社区参考用照片封面。',
  needsReference: '这个模板要配一张参考图才有效果时打开。',
  referenceModel: '写模板时用的模型，只做说明，可以空着。',
  featuredRank: '数字小的排在前面，空着排在最后。',
  visibility: '「公开」的模板合并进主干后才会出现在用户端；改回「内部」再合并就是撤下。',
  note: '只有后台看得到。'
};

/**
 * 提示词模板的表单字段：加上填写说明，封面从自由填写换成选择。字段本身仍以实体声明为准。
 *
 * @param cover - 记录现有的封面。不在清单里时也列出来，否则改别的字段也存不了
 */
export function templateFormFields(fields: readonly FormFieldConfig[], cover?: unknown): FormFieldConfig[] {
  const covers =
    typeof cover === 'string' && cover && !(cover in TEMPLATE_COVERS) ?
      { [cover]: `不在清单里 · ${cover}`, ...TEMPLATE_COVERS }
    : TEMPLATE_COVERS;
  return fields.map(field => ({
    ...field,
    helpText: HELP[field.field as TemplateField] ?? field.helpText,
    ...(field.field === 'image' && {
      type: 'enum' as const,
      enumValues: Object.keys(covers),
      options: Object.fromEntries(Object.entries(covers).map(([path, label]) => [path, { label }]))
    })
  }));
}

/**
 * 公开的模板用了用户端没有的图片。送审和发布只看地址的写法，看不出图片在不在；列表里直接改封面不经过选择，
 * 所以打开表单时在这里提醒。
 */
function missingCover({ image, visibility }: EntityFormData): FormFieldValidationError[] {
  if (visibility !== 'public' || typeof image !== 'string' || image in TEMPLATE_COVERS) return [];
  return [{ field: 'image', message: '用户端没有这张图片，请从清单里重选' }];
}

/**
 * 表单上要显示的问题，与送审、发布时用的是同一套检查，再加上封面图片在不在。标识还空着时不提，保存时表单自己会说必填。
 * 整条记录的问题没有对应的字段，显示在可见范围旁边。
 */
export function templateFormErrors(data: EntityFormData): FormFieldValidationError[] {
  const problems = templateProblems(data as RecordFields)
    .filter(problem => !(problem.field === 'key' && isBlank(data['key'] as string | null)))
    .map(({ field, message }) => ({ field: field === '$record' ? 'visibility' : field, message }));
  return problems.some(problem => problem.field === 'image') ? problems : [...problems, ...missingCover(data)];
}
