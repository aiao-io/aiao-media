/**
 * 供应商连接、图片模型和音视频能力的取值范围和显示名：实体声明、检查提示用同一份。
 * 不依赖 `@aiao/rx`，命令服务和数据库用例可以直接加载。取值范围都取自接口的契约。
 */
import {
  GEMINI_ASPECT_RATIOS,
  IMAGE_MODEL_PRESETS,
  IMAGE_PROTOCOLS,
  IMAGE_RESOLUTIONS,
  MEDIA_CAPABILITY_OPERATIONS,
  MEDIA_CAPABILITY_PROTOCOLS,
  type ImageResponseProtocol,
  type MediaCapabilityOperation
} from '@aiao-media/api-contracts';

export {
  GEMINI_ASPECT_RATIOS,
  IMAGE_MODEL_PRESETS,
  IMAGE_PROTOCOLS,
  IMAGE_RESOLUTIONS,
  MEDIA_CAPABILITY_OPERATIONS,
  MEDIA_CAPABILITY_PROTOCOLS
};

/** 可见范围，和提示词模板一样：只有「公开」会进公开目录。 */
export const CATALOG_VISIBILITIES = ['internal', 'public'] as const;
/** 生成音乐时能不能选纯音乐：用户自己选、始终开启、始终关闭。 */
export const INSTRUMENTAL_CHOICES = ['both', 'yes', 'no'] as const;

export type CatalogVisibility = (typeof CATALOG_VISIBILITIES)[number];
export type InstrumentalChoice = (typeof INSTRUMENTAL_CHOICES)[number];
export type ImageModelPreset = (typeof IMAGE_MODEL_PRESETS)[number];
export type ImageAspectRatio = (typeof GEMINI_ASPECT_RATIOS)[number];
export type ImageResolution = (typeof IMAGE_RESOLUTIONS)[number];
export type MediaCapabilityProtocol = (typeof MEDIA_CAPABILITY_PROTOCOLS)[number];

/** 排序的上限。小的排在前面，用户端把第一项当默认值；空着排在最后。 */
export const POSITION_MAX = 1_000_000;
/** 图片模型每张、音视频能力每次最多收的积分，与公开目录的校验一致。 */
export const IMAGE_CREDITS_MAX = 100_000;
export const CAPABILITY_CREDITS_MAX = 2_147_483_647;

/** 请求协议的显示名。 */
export const PROTOCOL_LABELS: Readonly<Record<ImageResponseProtocol, string>> = {
  openai: 'OpenAI 兼容',
  minimax: 'MiniMax',
  gemini: 'Gemini'
};
/** 协议放进句子里的叫法。 */
export const PROTOCOL_NAMES: Readonly<Record<ImageResponseProtocol, string>> = {
  openai: 'OpenAI 兼容协议',
  minimax: 'MiniMax 协议',
  gemini: 'Gemini 协议'
};
/** 能力类型的显示名。 */
export const OPERATION_LABELS: Readonly<Record<MediaCapabilityOperation, string>> = {
  'text-to-speech': '文字转语音',
  'speech-to-text': '语音转文字',
  'text-to-music': '生成音乐',
  'text-to-video': '生成视频'
};

/** 供应商连接的字段显示名。各表键的顺序就是登记的字段顺序，关联写关联名。 */
export const CONNECTION_FIELD_LABELS = { name: '名称', key: '标识', note: '备注' } as const;

/** 图片模型的字段显示名。 */
export const IMAGE_MODEL_FIELD_LABELS = {
  name: '名称',
  key: '标识',
  connection: '供应商连接',
  upstreamModel: '上游型号',
  preset: '能力预设',
  protocol: '请求协议',
  credits: '每张积分',
  sizes: '尺寸（每行一个）',
  qualities: '质量（每行一个）',
  complexities: '复杂度（每行一个）',
  thinkingLevels: '思考强度（每行一个）',
  counts: '张数（每行一个）',
  supportsImageEditing: '支持参考图',
  visibility: '可见范围',
  position: '排序',
  note: '备注'
} as const;

/** 画幅组合的字段显示名。 */
export const IMAGE_OPTION_FIELD_LABELS = {
  model: '图片模型',
  aspectRatio: '画幅',
  resolution: '分辨率',
  outputSize: '输出尺寸',
  position: '排序'
} as const;

/** 音视频能力的字段显示名。 */
export const CAPABILITY_FIELD_LABELS = {
  name: '名称',
  modelKey: '模型标识',
  operation: '能力类型',
  connection: '供应商连接',
  protocol: '请求协议',
  upstreamModel: '上游型号',
  path: '接口路径',
  credits: '每次积分',
  maxBytes: '大小上限（字节）',
  maxDurationMs: '时长上限（毫秒）',
  languages: '语言代码（每行一个）',
  speeds: '可选语速（每行一个）',
  durationsSeconds: '可选时长（秒，每行一个）',
  ratios: '可选画面比例（每行一个）',
  resolutions: '可选分辨率（每行一个）',
  instrumental: '纯音乐',
  visibility: '可见范围',
  position: '排序',
  note: '备注'
} as const;

/** 音色的字段显示名。 */
export const VOICE_FIELD_LABELS = {
  capability: '音视频能力',
  name: '名称',
  voiceKey: '音色标识',
  position: '排序'
} as const;

export type ConnectionField = keyof typeof CONNECTION_FIELD_LABELS;
export type ImageModelField = keyof typeof IMAGE_MODEL_FIELD_LABELS;
export type ImageOptionField = keyof typeof IMAGE_OPTION_FIELD_LABELS;
export type CapabilityField = keyof typeof CAPABILITY_FIELD_LABELS;
export type VoiceField = keyof typeof VOICE_FIELD_LABELS;

/** 关联在记录里存成 `<关联名>Id`，检查指出问题时用的也是这个名字。 */
type RecordFieldName<Field extends string> = Field extends 'connection' | 'model' | 'capability' ? `${Field}Id` : Field;
export type ImageModelRecordField = RecordFieldName<ImageModelField>;
export type ImageOptionRecordField = RecordFieldName<ImageOptionField>;
export type CapabilityRecordField = RecordFieldName<CapabilityField>;
export type VoiceRecordField = RecordFieldName<VoiceField>;
