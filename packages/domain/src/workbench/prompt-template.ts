import { Entity, EntityBase, PropertyType } from '@aiao/rx';
import {
  TEMPLATE_FIELD_LABELS as labels,
  TEMPLATE_RANK_MAX,
  TEMPLATE_RIGHTS,
  TEMPLATE_VISIBILITIES,
  type TemplateRights,
  type TemplateVisibility
} from './template-fields.ts';

/**
 * 提示词模板（命名空间 `media`）：工作台实体，在分支上修改，合并进主干时发布。
 *
 * @remarks 工作台不支持数组，标签用多行文本，一行一个。内部草稿允许没填完，所以只有标题、标识和可见范围必填，
 * 公开前要填的由记录检查（`record-checks.ts`）把关。发布函数按实体名匹配，改名时要同改。
 *
 * 标识不能重复，但不在这里声明 `unique`：浏览器的本机库逐条重放提交，互换两条的标识时，中间会有一刻两条相同，
 * 唯一索引会让别的浏览器再也拉不下来。重复由发布函数在合并时拒绝，表单上先提醒；图片模型和供应商连接也一样。
 */
@Entity({
  name: 'PromptTemplate',
  namespace: 'media',
  tableName: 'prompt_template',
  displayName: '提示词模板',
  properties: [
    { name: 'name', type: PropertyType.string, required: true, searchable: true, displayName: labels.name },
    { name: 'key', type: PropertyType.string, required: true, searchable: true, displayName: labels.key },
    {
      name: 'prompt',
      type: PropertyType.string,
      format: { kind: 'multilineText' },
      searchable: true,
      displayName: labels.prompt,
      nullable: true
    },
    { name: 'purpose', type: PropertyType.string, displayName: labels.purpose, nullable: true },
    { name: 'style', type: PropertyType.string, displayName: labels.style, nullable: true },
    {
      name: 'tags',
      type: PropertyType.string,
      format: { kind: 'multilineText' },
      displayName: labels.tags,
      nullable: true
    },
    { name: 'image', type: PropertyType.string, displayName: labels.image, nullable: true },
    { name: 'alt', type: PropertyType.string, displayName: labels.alt, nullable: true },
    { name: 'author', type: PropertyType.string, displayName: labels.author, nullable: true },
    { name: 'source', type: PropertyType.string, displayName: labels.source, nullable: true },
    {
      name: 'rights',
      type: PropertyType.enum,
      enum: TEMPLATE_RIGHTS,
      options: { 'aiao-original-text-and-svg': { label: 'Aiao 原创' }, 'community-reference': { label: '社区参考' } },
      displayName: labels.rights,
      nullable: true
    },
    {
      name: 'needsReference',
      type: PropertyType.boolean,
      default: false,
      displayName: labels.needsReference,
      nullable: true
    },
    { name: 'referenceModel', type: PropertyType.string, displayName: labels.referenceModel, nullable: true },
    {
      name: 'featuredRank',
      type: PropertyType.integer,
      format: { kind: 'number', min: 0, max: TEMPLATE_RANK_MAX },
      displayName: labels.featuredRank,
      nullable: true
    },
    {
      name: 'visibility',
      type: PropertyType.enum,
      enum: TEMPLATE_VISIBILITIES,
      options: { internal: { label: '内部' }, public: { label: '公开' } },
      default: 'internal',
      required: true,
      displayName: labels.visibility
    },
    {
      name: 'note',
      type: PropertyType.string,
      format: { kind: 'multilineText' },
      displayName: labels.note,
      nullable: true
    }
  ]
})
export class PromptTemplate extends EntityBase {
  name!: string;
  key!: string;
  prompt?: string | null;
  purpose?: string | null;
  style?: string | null;
  tags?: string | null;
  image?: string | null;
  alt?: string | null;
  author?: string | null;
  source?: string | null;
  rights?: TemplateRights | null;
  needsReference?: boolean | null;
  referenceModel?: string | null;
  featuredRank?: number | null;
  visibility!: TemplateVisibility;
  note?: string | null;
}
