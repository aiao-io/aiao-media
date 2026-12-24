import {
  AUDIO_TEXT_MAX_LENGTH,
  MUSIC_TEXT_MAX_LENGTH,
  VIDEO_TEXT_MAX_LENGTH,
  type MediaCapabilityOperation
} from '@aiao-media/api-contracts';
import {
  isBlank,
  numberLines,
  recordFlag,
  textLines,
  type RecordFields,
  type RecordValue,
  type WorkbenchRecord
} from './record-values.ts';

/**
 * 工作台记录换成 `media_platform_configuration` 里存的条目。只做转换不做校验：合不合格由
 * `validateStoredImageModel` 和 `validateStoredCapability` 判断。数据库的发布函数按同样的对应关系写。
 */

/** 一个连接的地址和密钥，存在私有表里，发布时写进用它的每个条目。 */
export interface ProviderCredential {
  readonly baseUrl: string;
  readonly apiKey: string;
}

/** 一项能力的公开标识和修订号，由发布的一方保存。记录标识是 UUIDv7，契约不收，所以另存一个固定的。 */
export interface CapabilityIdentity {
  readonly id: string;
  readonly revision: number;
}

/** 还没校验的条目。 */
export type StoredCandidate = Record<string, unknown>;

/** 按排序从小到大；没填排序的排在最后，一样的按记录标识，保证每次发布的先后相同。 */
export function byPosition<T extends Pick<WorkbenchRecord, 'id' | 'fields'>>(records: readonly T[]): T[] {
  const place = ({ fields }: T) => (typeof fields['position'] === 'number' ? fields['position'] : Infinity);
  return [...records].sort((a, b) => {
    const [left, right] = [place(a), place(b)];
    if (left !== right) return left < right ? -1 : 1;
    if (a.id === b.id) return 0;
    return a.id < b.id ? -1 : 1;
  });
}

/** 空着的写成空文本，让校验去拒绝。 */
const text = (value: RecordValue | undefined) => (isBlank(value) ? '' : value);

/** 去掉没填的项：对接口来说「没写」和「写了空的」不一样，没写才用默认或官方预设的。 */
const present = (entries: Record<string, unknown>): StoredCandidate =>
  Object.fromEntries(
    Object.entries(entries).filter(([, value]) => value !== undefined && !(Array.isArray(value) && value.length === 0))
  );
const optional = (value: RecordValue | undefined) => (isBlank(value) ? undefined : value);

/**
 * 一条图片模型换成存着的格式。没填的列表和开关整项省略，由官方预设或接口的默认补。
 *
 * @param fields - `ImageModel` 记录的字段
 * @param options - 它的画幅组合，先后不限，这里按排序写
 * @param credential - 它用的连接的地址和密钥
 */
export function toStoredImageModel(
  fields: RecordFields,
  options: readonly Pick<WorkbenchRecord, 'id' | 'fields'>[],
  credential: ProviderCredential
): StoredCandidate {
  return {
    id: text(fields['key']),
    name: text(fields['name']),
    baseUrl: credential.baseUrl,
    apiKey: credential.apiKey,
    model: text(fields['upstreamModel']),
    ...present({
      protocol: optional(fields['protocol']),
      preset: optional(fields['preset']),
      credits: optional(fields['credits']),
      sizes: textLines(fields['sizes']),
      imageOptions: byPosition(options).map(option => ({
        aspectRatio: text(option.fields['aspectRatio']),
        resolution: text(option.fields['resolution']),
        outputSize: text(option.fields['outputSize'])
      })),
      qualities: textLines(fields['qualities']),
      complexities: textLines(fields['complexities']),
      thinkingLevels: textLines(fields['thinkingLevels']),
      counts: numberLines(fields['counts']),
      supportsImageEditing:
        isBlank(fields['supportsImageEditing']) ? undefined : recordFlag(fields['supportsImageEditing'])
    })
  };
}

const WAV = ['audio/wav'];

/** 纯音乐的三种选择换成用户能选的值。认不出来的写成空列表，校验会拒绝。 */
function instrumentalChoices(value: RecordValue | undefined): boolean[] {
  if (value === 'both') return [true, false];
  if (value === 'yes') return [true];
  return value === 'no' ? [false] : [];
}

/** 每种能力各自的部分。只取这种能力用得到的字段，其余的填了也不带过去。 */
function operationParts(
  fields: RecordFields,
  voices: readonly Pick<WorkbenchRecord, 'id' | 'fields'>[]
): StoredCandidate {
  const limits = { maxBytes: optional(fields['maxBytes']), maxDurationMs: optional(fields['maxDurationMs']) };
  const wav = { mediaTypes: WAV, ...limits };
  const languages = textLines(fields['languages']);
  const durationsSeconds = numberLines(fields['durationsSeconds']);
  switch (fields['operation'] as MediaCapabilityOperation) {
    case 'text-to-speech':
      return {
        kind: 'audio',
        input: { textMaxLength: AUDIO_TEXT_MAX_LENGTH },
        parameters: {
          languages,
          speeds: numberLines(fields['speeds']),
          voices: byPosition(voices).map(voice => ({
            id: text(voice.fields['voiceKey']),
            label: text(voice.fields['name'])
          }))
        },
        output: wav
      };
    case 'speech-to-text':
      // 没填语言表示不限，契约要求写成空数组，不能省略
      return { kind: 'audio', input: wav, parameters: { languages }, output: { mediaTypes: ['application/json'] } };
    case 'text-to-music':
      return {
        kind: 'audio',
        input: { textMaxLength: MUSIC_TEXT_MAX_LENGTH },
        parameters: { durationsSeconds, instrumental: instrumentalChoices(fields['instrumental']) },
        output: wav
      };
    case 'text-to-video':
      return {
        kind: 'video',
        input: { textMaxLength: VIDEO_TEXT_MAX_LENGTH },
        parameters: {
          ratios: textLines(fields['ratios']),
          durationsSeconds,
          resolutions: textLines(fields['resolutions'])
        },
        output: { mediaTypes: ['video/mp4'], ...limits }
      };
    default:
      // 不认识的能力类型没有对应的部分，校验会拒绝
      return {};
  }
}

/**
 * 一条音视频能力换成存着的格式。
 *
 * @param fields - `MediaCapability` 记录的字段
 * @param voices - 它的音色，先后不限；只有语音合成用得到
 * @param credential - 它用的连接的地址和密钥
 * @param identity - 公开标识和修订号
 */
export function toStoredCapability(
  fields: RecordFields,
  voices: readonly Pick<WorkbenchRecord, 'id' | 'fields'>[],
  credential: ProviderCredential,
  identity: CapabilityIdentity
): StoredCandidate {
  return {
    providerInstanceId: identity.id,
    providerRevision: identity.revision,
    operation: text(fields['operation']),
    label: text(fields['name']),
    modelId: text(fields['modelKey']),
    credits: optional(fields['credits']),
    ...operationParts(fields, voices),
    baseUrl: credential.baseUrl,
    apiKey: credential.apiKey,
    model: text(fields['upstreamModel']),
    ...present({ protocol: optional(fields['protocol']), path: optional(fields['path']) })
  };
}
