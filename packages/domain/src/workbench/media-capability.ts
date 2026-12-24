import {
  ASR_AUDIO_DURATION_MAX_MS,
  VIDEO_MP4_MAX_BYTES,
  type MediaCapabilityOperation
} from '@aiao-media/api-contracts';
import { Entity, EntityBase, PropertyType, RelationKind } from '@aiao/rx';
import {
  CAPABILITY_CREDITS_MAX,
  CATALOG_VISIBILITIES,
  INSTRUMENTAL_CHOICES,
  CAPABILITY_FIELD_LABELS as labels,
  MEDIA_CAPABILITY_OPERATIONS,
  MEDIA_CAPABILITY_PROTOCOLS,
  OPERATION_LABELS,
  POSITION_MAX,
  PROTOCOL_LABELS,
  VOICE_FIELD_LABELS as voiceLabels,
  type CatalogVisibility,
  type InstrumentalChoice,
  type MediaCapabilityProtocol
} from './capability-fields.ts';

/**
 * 音视频能力（命名空间 `media`）：工作台实体，合并进主干时发布到平台配置。
 *
 * @remarks 四种能力共用一个实体，用不到的字段空着。大小和时长的上限在实体上取四种里最大的，
 * 每种能力自己的上限由记录检查把关。模型标识可以重复：同一个模型能接在不同的连接上，也能提供几种能力。
 */
@Entity({
  name: 'MediaCapability',
  namespace: 'media',
  tableName: 'media_capability',
  displayName: '音视频能力',
  properties: [
    { name: 'name', type: PropertyType.string, required: true, searchable: true, displayName: labels.name },
    { name: 'modelKey', type: PropertyType.string, required: true, searchable: true, displayName: labels.modelKey },
    {
      name: 'operation',
      type: PropertyType.enum,
      enum: MEDIA_CAPABILITY_OPERATIONS,
      options: {
        'text-to-speech': { label: OPERATION_LABELS['text-to-speech'] },
        'speech-to-text': { label: OPERATION_LABELS['speech-to-text'] },
        'text-to-music': { label: OPERATION_LABELS['text-to-music'] },
        'text-to-video': { label: OPERATION_LABELS['text-to-video'] }
      },
      required: true,
      displayName: labels.operation
    },
    {
      name: 'protocol',
      type: PropertyType.enum,
      enum: MEDIA_CAPABILITY_PROTOCOLS,
      options: { openai: { label: PROTOCOL_LABELS.openai }, minimax: { label: PROTOCOL_LABELS.minimax } },
      displayName: labels.protocol,
      nullable: true
    },
    {
      name: 'upstreamModel',
      type: PropertyType.string,
      searchable: true,
      displayName: labels.upstreamModel,
      nullable: true
    },
    { name: 'path', type: PropertyType.string, displayName: labels.path, nullable: true },
    {
      name: 'credits',
      type: PropertyType.integer,
      format: { kind: 'number', min: 1, max: CAPABILITY_CREDITS_MAX },
      displayName: labels.credits,
      nullable: true
    },
    {
      name: 'maxBytes',
      type: PropertyType.integer,
      format: { kind: 'number', min: 1, max: VIDEO_MP4_MAX_BYTES },
      displayName: labels.maxBytes,
      nullable: true
    },
    {
      name: 'maxDurationMs',
      type: PropertyType.integer,
      format: { kind: 'number', min: 1, max: ASR_AUDIO_DURATION_MAX_MS },
      displayName: labels.maxDurationMs,
      nullable: true
    },
    {
      name: 'languages',
      type: PropertyType.string,
      format: { kind: 'multilineText' },
      displayName: labels.languages,
      nullable: true
    },
    {
      name: 'speeds',
      type: PropertyType.string,
      format: { kind: 'multilineText' },
      displayName: labels.speeds,
      nullable: true
    },
    {
      name: 'durationsSeconds',
      type: PropertyType.string,
      format: { kind: 'multilineText' },
      displayName: labels.durationsSeconds,
      nullable: true
    },
    {
      name: 'ratios',
      type: PropertyType.string,
      format: { kind: 'multilineText' },
      displayName: labels.ratios,
      nullable: true
    },
    {
      name: 'resolutions',
      type: PropertyType.string,
      format: { kind: 'multilineText' },
      displayName: labels.resolutions,
      nullable: true
    },
    {
      name: 'instrumental',
      type: PropertyType.enum,
      enum: INSTRUMENTAL_CHOICES,
      options: { both: { label: '用户自己选' }, yes: { label: '始终开启' }, no: { label: '始终关闭' } },
      displayName: labels.instrumental,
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
      mappedProperty: 'capabilities',
      nullable: true,
      // 与图片模型相同：还有能力在用的连接不让删
      onDelete: 'RESTRICT'
    },
    {
      name: 'voices',
      displayName: '音色',
      kind: RelationKind.ONE_TO_MANY,
      mappedNamespace: 'media',
      mappedEntity: 'CapabilityVoice',
      mappedProperty: 'capability'
    }
  ]
})
export class MediaCapability extends EntityBase {
  name!: string;
  modelKey!: string;
  operation!: MediaCapabilityOperation;
  connectionId?: string | null;
  protocol?: MediaCapabilityProtocol | null;
  upstreamModel?: string | null;
  path?: string | null;
  credits?: number | null;
  maxBytes?: number | null;
  maxDurationMs?: number | null;
  languages?: string | null;
  speeds?: string | null;
  durationsSeconds?: string | null;
  ratios?: string | null;
  resolutions?: string | null;
  instrumental?: InstrumentalChoice | null;
  visibility!: CatalogVisibility;
  position?: number | null;
  note?: string | null;
}

/** 语音合成能选的一个音色。`voiceKey` 是供应商那边的编号，会公开给用户端。 */
@Entity({
  name: 'CapabilityVoice',
  namespace: 'media',
  tableName: 'capability_voice',
  displayName: '音色',
  properties: [
    { name: 'name', type: PropertyType.string, required: true, searchable: true, displayName: voiceLabels.name },
    { name: 'voiceKey', type: PropertyType.string, required: true, displayName: voiceLabels.voiceKey },
    {
      name: 'position',
      type: PropertyType.integer,
      format: { kind: 'number', min: 0, max: POSITION_MAX },
      displayName: voiceLabels.position,
      nullable: true
    }
  ],
  relations: [
    {
      name: 'capability',
      displayName: voiceLabels.capability,
      kind: RelationKind.MANY_TO_ONE,
      mappedNamespace: 'media',
      mappedEntity: 'MediaCapability',
      mappedProperty: 'voices',
      // 音色只在能力的详情里编辑，删能力时一起删
      onDelete: 'CASCADE'
    }
  ]
})
export class CapabilityVoice extends EntityBase {
  capabilityId!: string;
  name!: string;
  voiceKey!: string;
  position?: number | null;
}
