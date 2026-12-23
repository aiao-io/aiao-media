import type { ImageResponseProtocol } from '@aiao-media/api-contracts';
import { Entity, EntityBase, PropertyType, RelationKind } from '@aiao/rx';
import {
  CATALOG_VISIBILITIES,
  GEMINI_ASPECT_RATIOS,
  IMAGE_CREDITS_MAX,
  IMAGE_MODEL_PRESETS,
  IMAGE_PROTOCOLS,
  IMAGE_RESOLUTIONS,
  IMAGE_MODEL_FIELD_LABELS as labels,
  IMAGE_OPTION_FIELD_LABELS as optionLabels,
  POSITION_MAX,
  PROTOCOL_LABELS,
  type CatalogVisibility,
  type ImageAspectRatio,
  type ImageModelPreset,
  type ImageResolution
} from './capability-fields.ts';

/**
 * 图片模型（命名空间 `media`）：工作台实体，合并进主干时发布到平台配置。
 *
 * @remarks 工作台不支持数组，尺寸、质量这些列表用多行文本，一行一个。内部草稿允许没填完，公开前要填的由记录检查把关；
 * 请求协议连草稿也要填，由记录检查报出来，这样还没选好协议的草稿也能先存在自己的分支上。
 * `supportsImageEditing` 没有默认值：空着表示跟随官方预设，填了「否」会盖过预设。
 */
@Entity({
  name: 'ImageModel',
  namespace: 'media',
  tableName: 'image_model',
  displayName: '图片模型',
  properties: [
    { name: 'name', type: PropertyType.string, required: true, searchable: true, displayName: labels.name },
    { name: 'key', type: PropertyType.string, unique: true, required: true, searchable: true, displayName: labels.key },
    {
      name: 'upstreamModel',
      type: PropertyType.string,
      searchable: true,
      displayName: labels.upstreamModel,
      nullable: true
    },
    {
      name: 'preset',
      type: PropertyType.enum,
      enum: IMAGE_MODEL_PRESETS,
      options: { official: { label: '官方预设' } },
      displayName: labels.preset,
      nullable: true
    },
    {
      name: 'protocol',
      type: PropertyType.enum,
      enum: IMAGE_PROTOCOLS,
      options: {
        openai: { label: PROTOCOL_LABELS.openai },
        minimax: { label: PROTOCOL_LABELS.minimax },
        gemini: { label: PROTOCOL_LABELS.gemini }
      },
      displayName: labels.protocol,
      nullable: true
    },
    {
      name: 'credits',
      type: PropertyType.integer,
      format: { kind: 'number', min: 1, max: IMAGE_CREDITS_MAX },
      displayName: labels.credits,
      nullable: true
    },
    {
      name: 'sizes',
      type: PropertyType.string,
      format: { kind: 'multilineText' },
      displayName: labels.sizes,
      nullable: true
    },
    {
      name: 'qualities',
      type: PropertyType.string,
      format: { kind: 'multilineText' },
      displayName: labels.qualities,
      nullable: true
    },
    {
      name: 'complexities',
      type: PropertyType.string,
      format: { kind: 'multilineText' },
      displayName: labels.complexities,
      nullable: true
    },
    {
      name: 'thinkingLevels',
      type: PropertyType.string,
      format: { kind: 'multilineText' },
      displayName: labels.thinkingLevels,
      nullable: true
    },
    {
      name: 'counts',
      type: PropertyType.string,
      format: { kind: 'multilineText' },
      displayName: labels.counts,
      nullable: true
    },
    {
      name: 'supportsImageEditing',
      type: PropertyType.boolean,
      displayName: labels.supportsImageEditing,
      nullable: true
    },
    {
      name: 'visibility',
      type: PropertyType.enum,
      enum: CATALOG_VISIBILITIES,
      options: { internal: { label: '内部' }, public: { label: '公开' } },
      default: 'internal',
      required: true,
      displayName: labels.visibility
    },
    {
      name: 'position',
      type: PropertyType.integer,
      format: { kind: 'number', min: 0, max: POSITION_MAX },
      displayName: labels.position,
      nullable: true
    },
    {
      name: 'note',
      type: PropertyType.string,
      format: { kind: 'multilineText' },
      displayName: labels.note,
      nullable: true
    }
  ],
  relations: [
    {
      name: 'connection',
      displayName: labels.connection,
      kind: RelationKind.MANY_TO_ONE,
      mappedNamespace: 'media',
      mappedEntity: 'ProviderConnection',
      mappedProperty: 'imageModels',
      nullable: true,
      // 可空的关联默认在删除时置空，公开的模型会悄悄没了连接；改成还有模型在用就不让删
      onDelete: 'RESTRICT'
    },
    {
      name: 'options',
      displayName: '画幅组合',
      kind: RelationKind.ONE_TO_MANY,
      mappedNamespace: 'media',
      mappedEntity: 'ImageModelOption',
      mappedProperty: 'model'
    }
  ]
})
export class ImageModel extends EntityBase {
  name!: string;
  key!: string;
  connectionId?: string | null;
  upstreamModel?: string | null;
  preset?: ImageModelPreset | null;
  protocol?: ImageResponseProtocol | null;
  credits?: number | null;
  sizes?: string | null;
  qualities?: string | null;
  complexities?: string | null;
  thinkingLevels?: string | null;
  counts?: string | null;
  supportsImageEditing?: boolean | null;
  visibility!: CatalogVisibility;
  position?: number | null;
  note?: string | null;
}

/**
 * Gemini 模型能选的一个画幅组合。一条就是列表里的一项，所以三个取值都要填，不能只存半条。
 */
@Entity({
  name: 'ImageModelOption',
  namespace: 'media',
  tableName: 'image_model_option',
  displayName: '画幅组合',
  properties: [
    {
      name: 'aspectRatio',
      type: PropertyType.enum,
      enum: GEMINI_ASPECT_RATIOS,
      options: {
        '1:1': { label: '1:1' },
        '3:2': { label: '3:2' },
        '2:3': { label: '2:3' },
        '16:9': { label: '16:9' },
        '9:16': { label: '9:16' },
        '4:3': { label: '4:3' },
        '3:4': { label: '3:4' },
        '5:4': { label: '5:4' },
        '4:5': { label: '4:5' },
        '21:9': { label: '21:9' },
        '1:4': { label: '1:4' },
        '4:1': { label: '4:1' },
        '1:8': { label: '1:8' },
        '8:1': { label: '8:1' }
      },
      required: true,
      displayName: optionLabels.aspectRatio
    },
    {
      name: 'resolution',
      type: PropertyType.enum,
      enum: IMAGE_RESOLUTIONS,
      options: { '512': { label: '512' }, '1K': { label: '1K' }, '2K': { label: '2K' }, '4K': { label: '4K' } },
      required: true,
      displayName: optionLabels.resolution
    },
    { name: 'outputSize', type: PropertyType.string, required: true, displayName: optionLabels.outputSize },
    {
      name: 'position',
      type: PropertyType.integer,
      format: { kind: 'number', min: 0, max: POSITION_MAX },
      displayName: optionLabels.position,
      nullable: true
    }
  ],
  relations: [
    {
      name: 'model',
      displayName: optionLabels.model,
      kind: RelationKind.MANY_TO_ONE,
      mappedNamespace: 'media',
      mappedEntity: 'ImageModel',
      mappedProperty: 'options',
      // 画幅组合只在模型的详情里编辑，删模型时一起删
      onDelete: 'CASCADE'
    }
  ]
})
export class ImageModelOption extends EntityBase {
  modelId!: string;
  aspectRatio!: ImageAspectRatio;
  resolution!: ImageResolution;
  outputSize!: string;
  position?: number | null;
}
