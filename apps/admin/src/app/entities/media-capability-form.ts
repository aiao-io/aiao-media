import {
  ASR_AUDIO_DURATION_MAX_MS,
  ASR_AUDIO_MAX_BYTES,
  AUDIO_DURATION_MAX_MS,
  AUDIO_WAV_MAX_BYTES,
  isMiniMaxTranscription,
  MINIMAX_ASR_MAX_DURATION_MS,
  MUSIC_AUDIO_MAX_BYTES,
  MUSIC_DURATION_MAX_MS,
  VIDEO_DURATION_MAX_MS,
  VIDEO_MP4_MAX_BYTES,
  type MediaCapabilityOperation
} from '@aiao-media/api-contracts';
import {
  CAPABILITY_CREDITS_MAX,
  CAPABILITY_FIELD_LABELS,
  capabilityProblems,
  isBlank,
  MEDIA_CAPABILITY_OPERATIONS,
  OPERATION_LABELS,
  VOICE_FIELD_LABELS,
  voiceProblems,
  type CapabilityRecordField,
  type RecordFields,
  type VoiceRecordField
} from '@aiao-media/domain/workbench';
import type { EntityFormData } from '@aiao/rx-model/headless';
import { CONNECTION_HELP } from './connection-form';
import { formErrors, orderFields, type EntityForm, type EntityFormContext } from './entity-form';

const VOICES_TAB = 'media:CapabilityVoice';

/** 只有部分能力类型用得到的字段。与发布时带过去的一致，`capability-forms.spec.ts` 逐个类型核对。 */
const OPERATION_FIELDS: Readonly<Record<string, readonly MediaCapabilityOperation[]>> = {
  languages: ['text-to-speech', 'speech-to-text'],
  speeds: ['text-to-speech'],
  durationsSeconds: ['text-to-music', 'text-to-video'],
  ratios: ['text-to-video'],
  resolutions: ['text-to-video'],
  instrumental: ['text-to-music']
};
const LIMITS: Readonly<Record<MediaCapabilityOperation, { readonly bytes: number; readonly ms: number }>> = {
  'text-to-speech': { bytes: AUDIO_WAV_MAX_BYTES, ms: AUDIO_DURATION_MAX_MS },
  'speech-to-text': { bytes: ASR_AUDIO_MAX_BYTES, ms: ASR_AUDIO_DURATION_MAX_MS },
  'text-to-music': { bytes: MUSIC_AUDIO_MAX_BYTES, ms: MUSIC_DURATION_MAX_MS },
  'text-to-video': { bytes: VIDEO_MP4_MAX_BYTES, ms: VIDEO_DURATION_MAX_MS }
};

const operationOf = (data: EntityFormData) => MEDIA_CAPABILITY_OPERATIONS.find(item => item === data['operation']);

const unusedFields = (data: EntityFormData): string[] => {
  const operation = operationOf(data);
  return Object.keys(OPERATION_FIELDS).filter(field => !operation || !OPERATION_FIELDS[field].includes(operation));
};

function operationHelp(data: EntityFormData, { usedTabs, nested }: EntityFormContext): string {
  const operation = operationOf(data);
  if (!operation) return '先选能力类型，才会显示它用得到的字段。';
  if (operation === 'text-to-speech')
    return `公开前要在「音色」里至少加一个音色。${nested ? '保存连接之后，再打开这项能力来加。' : ''}`;
  return usedTabs.includes(VOICES_TAB) ?
      `这项能力还有音色，「${OPERATION_LABELS[operation]}」用不到，不会发布，留着也不影响公开。`
    : '用户在用户端按这个类型找到它。';
}

function limitHelp(data: EntityFormData): Record<'maxBytes' | 'maxDurationMs', string> {
  const operation = operationOf(data);
  if (!operation) return { maxBytes: '一个文件最多多少字节。', maxDurationMs: '一段内容最长多少毫秒。' };
  const subject = operation === 'speech-to-text' ? '用户上传的录音' : '生成的文件';
  const minimax = operation === 'speech-to-text' && isMiniMaxTranscription(data['protocol'], data['path'] ?? undefined);
  const bytes = LIMITS[operation].bytes;
  const ms = minimax ? MINIMAX_ASR_MAX_DURATION_MS : LIMITS[operation].ms;
  return {
    maxBytes: `${subject}最大多少字节，最多 ${bytes}（${bytes / 1024 / 1024} MB）。`,
    maxDurationMs: `${subject}最长多少毫秒，最多 ${ms}（${ms / 1000} 秒）。`
  };
}

function capabilityHelp(data: EntityFormData, context: EntityFormContext): Record<CapabilityRecordField, string> {
  return {
    name: '用户看到的名字，最长 80 个字符。',
    modelKey:
      '用户的作品和设置靠它认出这项能力，只用字母、数字、点、下划线、冒号和连字符。公开以后不要改，改了等于换一项能力。',
    operation: operationHelp(data, context),
    connectionId: CONNECTION_HELP,
    protocol: '按供应商接口的格式选，公开前要选好。',
    upstreamModel: '发给供应商的型号名，照供应商的文档填。',
    path: '供应商的接口路径，以 / 开头，例如 /t2a_v2。空着就用这种能力的默认路径。',
    credits: `每次使用扣多少积分，填 1 到 ${CAPABILITY_CREDITS_MAX} 的整数。`,
    ...limitHelp(data),
    languages:
      operationOf(data) === 'speech-to-text' ? '写成 zh 或 zh-CN。空着表示不限语言。' : (
        '写成 zh 或 zh-CN，公开前至少填一个。'
      ),
    speeds: '填大于 0、不超过 4 的数，1 是正常语速。',
    durationsSeconds: '用户能选的时长，填 1 到 300 的整数，单位是秒。',
    ratios: '用户能选的画面比例，写成 16:9。',
    resolutions: '用户能选的分辨率，照供应商的写法填，例如 720p。',
    instrumental: '用户能不能选只要伴奏、不要人声。',
    visibility: '「公开」的能力合并进主干，并且连接设置了密钥，才会出现在用户端；改回「内部」再合并就是撤下。',
    position: '数字小的排在前面，排第一的是默认选项；空着排在最后。',
    note: '只有后台看得到。'
  };
}

/** 用不到的字段还显示着，是因为填过内容；说清楚内容会怎样。 */
const unusedHelp = (operation: MediaCapabilityOperation, filled: boolean) =>
  `「${OPERATION_LABELS[operation]}」用不到这一项${filled ? '。填过的内容还留着，不会发布，也不影响公开。' : '，空着就行。'}`;

/** 音视频能力的表单。 */
export const mediaCapabilityForm: EntityForm = {
  fields(fields, data, context) {
    const help = capabilityHelp(data, context);
    const operation = operationOf(data);
    const unused = unusedFields(data);
    return orderFields(fields, CAPABILITY_FIELD_LABELS).map(field => {
      const name = field.field as CapabilityRecordField;
      const helpText =
        operation && unused.includes(name) ?
          unusedHelp(operation, !isBlank(data[name] as string | null))
        : (help[name] ?? field.helpText);
      return { ...field, helpText };
    });
  },
  errors: data =>
    formErrors(capabilityProblems(data as RecordFields), data, {
      required: ['name', 'modelKey', 'operation'],
      whole: 'visibility'
    }),
  unused: unusedFields,
  unusedTabs: data => (operationOf(data) === 'text-to-speech' ? [] : [VOICES_TAB])
};

const VOICE_HELP: Record<VoiceRecordField, string> = {
  capabilityId: '这个音色属于哪项能力。',
  name: '用户选音色时看到的名字。',
  voiceKey: '发给供应商的音色标识，照供应商的文档填。同一项能力里不能重复。',
  position: '数字小的排在前面，排第一的是默认音色；空着排在最后。'
};

/** 音色的表单，在音视频能力的「音色」里打开。 */
export const voiceForm: EntityForm = {
  fields: fields =>
    orderFields(fields, VOICE_FIELD_LABELS).map(field => ({
      ...field,
      helpText: VOICE_HELP[field.field as VoiceRecordField] ?? field.helpText
    })),
  errors: data =>
    formErrors(voiceProblems(data as RecordFields), data, { required: ['name', 'voiceKey'], whole: 'voiceKey' })
};
