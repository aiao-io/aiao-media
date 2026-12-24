import { validatePublishedTemplate } from '@aiao-media/api-contracts';
import type { EntityFieldsDescriptor } from '@aiao/rx';
import {
  capabilityProblems,
  connectionProblems,
  imageModelProblems,
  imageOptionProblems,
  voiceProblems
} from './capability-checks.ts';
import { toPublicTemplate, type PublicTemplateCandidate, type PublicTemplateField } from './public-template.ts';
import { isBlank, textLines, type RecordFields, type RecordProblem, type RecordValue } from './record-values.ts';
import {
  TEMPLATE_FIELD_LABELS as labels,
  TEMPLATE_RANK_MAX,
  TEMPLATE_RIGHTS,
  TEMPLATE_VISIBILITIES,
  type TemplateField,
  type TemplateRights
} from './template-fields.ts';

/**
 * 协作包 `RecordCheck` 的签名。协作包只从服务端入口导出它，管理端也要用这里的规则，所以在这里写一份同样的；
 * `record-checks.spec.ts` 用类型断言保证两边完全相同。
 */
export type RecordCheck = (input: {
  schema: { schemaVersion: number; entities: EntityFieldsDescriptor[] };
  changed: readonly ChangedRecord[];
}) => Check[];

/** 合并结果里一条改动过的记录：新增时 `before` 为空，删除时 `after` 为空。 */
export interface ChangedRecord {
  id: string;
  before: { entity: string; fields: Record<string, RecordValue> } | undefined;
  after: { entity: string; fields: Record<string, RecordValue> } | undefined;
}

/** 一处问题。`field` 为 `$record` 时指整条记录。 */
export interface Check {
  recordId: string;
  field: string;
  message: string;
}

/** 一条提示词模板里的一处问题。 */
export type TemplateProblem = RecordProblem<TemplateField>;

const KEY_PATTERN = /^[a-z][a-z0-9-]{0,59}$/;
const TEXT_MAX = 10_000;
const REFERENCE_MODEL_MAX = 128;
const TAG_MAX = 60;
const TAGS_MAX = 20;

const TEXT_LIMITS: Partial<Record<TemplateField, number>> = {
  name: TEXT_MAX,
  prompt: TEXT_MAX,
  purpose: TEXT_MAX,
  style: TEXT_MAX,
  image: TEXT_MAX,
  alt: TEXT_MAX,
  author: TEXT_MAX,
  source: TEXT_MAX,
  referenceModel: REFERENCE_MODEL_MAX,
  note: TEXT_MAX
};

const tagsMessage = `标签最多 ${TAGS_MAX} 个，每个最长 ${TAG_MAX} 个字符`;
const isOneOf = (values: readonly string[], value: unknown) => values.some(item => item === value);

/** 内部草稿也要守的规则：标识格式、长度和枚举。没填的不管，工作台自己会查必填。 */
function draftProblems(fields: RecordFields): TemplateProblem[] {
  const problems: TemplateProblem[] = [];
  const add = (field: TemplateField, message: string) => problems.push({ field, message });

  if (typeof fields['key'] !== 'string' || !KEY_PATTERN.test(fields['key']))
    add('key', '标识以小写字母开头，只用小写字母、数字和连字符，最长 60 个字符');
  for (const [field, max] of Object.entries(TEXT_LIMITS) as [TemplateField, number][]) {
    const value = fields[field];
    if (typeof value === 'string' && value.length > max) add(field, `${labels[field]}最长 ${max} 个字符`);
  }
  const tags = textLines(fields['tags']);
  if (Array.isArray(tags) && (tags.length > TAGS_MAX || tags.some(tag => tag.length > TAG_MAX)))
    add('tags', tagsMessage);
  if (!isBlank(fields['rights']) && !isOneOf(TEMPLATE_RIGHTS, fields['rights']))
    add('rights', '使用依据不在可选范围内');
  if (!isBlank(fields['visibility']) && !isOneOf(TEMPLATE_VISIBILITIES, fields['visibility']))
    add('visibility', '可见范围只能是内部或公开');
  return problems;
}

/** 公开目录的字段对应的工作台字段。`updatedAt` 由发布函数填，不在其中。 */
const recordFieldOf: Record<Exclude<PublicTemplateField, 'updatedAt'>, TemplateField> = {
  id: 'key',
  title: 'name',
  purpose: 'purpose',
  style: 'style',
  tags: 'tags',
  prompt: 'prompt',
  image: 'image',
  alt: 'alt',
  author: 'author',
  source: 'source',
  rights: 'rights',
  referenceModel: 'referenceModel',
  needsReference: 'needsReference',
  featuredRank: 'featuredRank'
};

/** 填了但不合格时的说明。空着时统一说「公开前要填写」。 */
const publicMessages: Partial<Record<TemplateField, string>> = {
  prompt: `提示词最长 ${TEXT_MAX} 个字符、最多 1000 行`,
  tags: tagsMessage,
  source: '社区参考的来源要填 github.com 或 x.com 的 https 链接，不带参数',
  rights: '使用依据不在可选范围内',
  needsReference: '需要参考图只能填是或否',
  featuredRank: `推荐位要填 0 到 ${TEMPLATE_RANK_MAX} 的整数`
};
const imageMessages: Record<TemplateRights, string> = {
  'aiao-original-text-and-svg': '原创模板的封面要选 /prompt-art/ 下的 SVG 图片',
  'community-reference': '社区参考的封面要选 /image-examples/ 下的 JPG 图片'
};

const CHECK_DATE = '2000-01-01';
const sample = {
  id: 'sample',
  title: 'sample',
  purpose: 'sample',
  style: 'sample',
  tags: [],
  prompt: 'sample',
  alt: 'sample',
  updatedAt: CHECK_DATE,
  author: 'sample',
  referenceModel: null,
  needsReference: false,
  featuredRank: null
};
/** 每种使用依据一条合格的模板。封面和来源的规则随使用依据变，要分开比。 */
const validTemplates: Record<TemplateRights, PublicTemplateCandidate> = {
  'aiao-original-text-and-svg': {
    ...sample,
    rights: 'aiao-original-text-and-svg',
    image: '/prompt-art/sample.svg',
    source: 'sample'
  },
  'community-reference': {
    ...sample,
    rights: 'community-reference',
    image: '/image-examples/sample.jpg',
    source: 'https://github.com/sample'
  }
};

function publishable(template: PublicTemplateCandidate): boolean {
  try {
    validatePublishedTemplate(template);
    return true;
  } catch {
    return false;
  }
}

/**
 * 公开模板的问题。能不能公开只由 `validatePublishedTemplate` 说了算，但它不说是哪个字段；
 * 所以把每个字段分别换进合格的模板里再校验一次，换进去就不合格的那个就是有问题的。
 */
function publicProblems(fields: RecordFields): TemplateProblem[] {
  const candidate = toPublicTemplate(fields, CHECK_DATE);
  if (publishable(candidate)) return [];

  const rights = TEMPLATE_RIGHTS.find(item => item === candidate.rights);
  const bases = rights === undefined ? Object.values(validTemplates) : [validTemplates[rights]];
  const problems: TemplateProblem[] = [];
  for (const [name, field] of Object.entries(recordFieldOf) as [keyof typeof recordFieldOf, TemplateField][]) {
    const accepted =
      name === 'rights' ? rights !== undefined : bases.some(base => publishable({ ...base, [name]: candidate[name] }));
    if (accepted) continue;
    const invalid =
      field === 'image' && rights !== undefined ?
        imageMessages[rights]
      : (publicMessages[field] ?? `${labels[field]}不合格`);
    problems.push({ field, message: isBlank(fields[field]) ? `公开前要填写${labels[field]}` : invalid });
  }
  return problems.length > 0 ? problems : [{ field: '$record', message: '这条模板不能公开' }];
}

/**
 * 一条提示词模板的问题，每个字段至多一处，按字段顺序。
 *
 * @param fields - 工作台记录的字段
 * @returns 空数组表示通过：公开模板能写进公开目录，内部草稿可以合并
 */
export function templateProblems(fields: RecordFields): TemplateProblem[] {
  const found = draftProblems(fields);
  if (fields['visibility'] === 'public') {
    const reported = new Set(found.map(problem => problem.field));
    found.push(...publicProblems(fields).filter(problem => !reported.has(problem.field)));
  }
  const order = Object.keys(labels);
  return found.sort((a, b) => order.indexOf(a.field) - order.indexOf(b.field));
}

/** 每个实体的检查，键是实体名。登记了新实体就要在这里加上，用例会核对。 */
const recordProblems: ReadonlyMap<string, (fields: RecordFields) => readonly RecordProblem[]> = new Map<
  string,
  (fields: RecordFields) => readonly RecordProblem[]
>([
  ['PromptTemplate', templateProblems],
  ['ProviderConnection', connectionProblems],
  ['ImageModel', imageModelProblems],
  ['ImageModelOption', imageOptionProblems],
  ['MediaCapability', capabilityProblems],
  ['CapabilityVoice', voiceProblems]
]);

/**
 * 工作台的记录检查，交给协作包的 `engine.checks`。每条改动过的记录单独检查；重复、要不要子记录、
 * 总数上限要看整份主干，由发布函数检查。
 */
export const workbenchRecordCheck: RecordCheck = ({ changed }) =>
  changed.flatMap(({ id, after }) => {
    if (!after) return [];
    const problems = recordProblems.get(after.entity)?.(after.fields) ?? [];
    return problems.map(problem => ({ recordId: id, ...problem }));
  });
