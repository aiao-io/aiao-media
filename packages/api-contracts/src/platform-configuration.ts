import { MINIMAX_ASR_MAX_DURATION_MS } from './contracts/generation-jobs.ts';
import { validateMediaCapabilityCatalog, type MediaCapability } from './contracts/media-capabilities.ts';
import { officialImagePresets } from './image-presets.ts';
import { validatePlatformModels, type PlatformModel } from './platform-model.ts';

/**
 * `media_platform_configuration` 里存的条目：公开目录的字段，加上调用供应商要用的地址、型号和密钥。
 * 只有服务端能读。发布内容的一方按这里的规则写，写进去的每一条接口都要读得出来：
 * 图片模型或能力里有一条不合格，接口就会拒绝整份目录。
 */
interface ProviderAccess {
  baseUrl: string;
  apiKey: string;
  /** 供应商那边的型号，不公开。 */
  model: string;
}

/** 官方预设：没填的能力按上游型号从 {@link officialImagePresets} 里取。 */
export const IMAGE_MODEL_PRESETS = ['official'] as const;
/** 音视频能力的请求协议。 */
export const MEDIA_CAPABILITY_PROTOCOLS = ['openai', 'minimax'] as const;

/** 存着的图片模型。没填的列表整项省略，写空数组等于声明「一项都没有」。 */
export interface StoredImageModel extends Omit<PlatformModel, 'aspectRatios' | 'resolutions'>, ProviderAccess {
  preset?: (typeof IMAGE_MODEL_PRESETS)[number];
}
/** 存着的音视频能力。没写路径时按能力类型用默认的。 */
export type StoredCapability = MediaCapability &
  ProviderAccess & { protocol: (typeof MEDIA_CAPABILITY_PROTOCOLS)[number]; path?: string };

const upstreamModel = /^[a-zA-Z0-9._:-]{1,128}$/;
const requestPath = /^\/[a-zA-Z0-9._~!$&'()*+,;=:@%/-]{1,180}$/;

/** 以这些结尾的名字只在本机或内网里有效。 */
const privateDomains = new Set(['localhost', 'local', 'internal']);
/** 至少两段的公网域名。各种写法的 IPv4 都已由 URL 换成四段数字，IPv6 里没有点，算作一段。 */
function publicHost(hostname: string): boolean {
  const labels = hostname.replace(/\.$/, '').split('.');
  const last = labels[labels.length - 1];
  return labels.length > 1 && !/^\d+$/.test(last) && !privateDomains.has(last);
}

/**
 * 供应商地址：https 的公网域名，用默认端口，不带账号、参数和锚点。不收 IP、只有一段的主机名和本机、内网的域名。
 *
 * 填写、保存和接口运行时都用这一条；工作台的数据库函数 `provider_base_url_ok` 只会更严。
 */
export function isProviderBaseUrl(value: unknown): value is string {
  if (typeof value !== 'string' || !/^https:\/\/[^/@?#\\\s]+(?:\/[^?#\\\s]*)?$/.test(value)) return false;
  const url = URL.parse(value);
  return url !== null && url.port === '' && publicHost(url.hostname);
}

/** 供应商密钥：只收可见的英文字符，粘贴时多带的空格和换行会让请求发不出去。 */
export function isProviderApiKey(value: unknown): value is string {
  return typeof value === 'string' && /^[\x21-\x7e]{1,4096}$/.test(value);
}

function entry(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('不是对象');
  return value as Record<string, unknown>;
}

function demand(valid: boolean): asserts valid {
  if (!valid) throw new Error('取值不合格');
}

/**
 * 校验存着的一个图片模型，换成用户看到的样子。
 *
 * @throws Error 有一处不合格，或者带着不认识的字段
 */
export function validateStoredImageModel(value: unknown): PlatformModel {
  try {
    const { baseUrl, apiKey, model, preset: presetName, ...published } = entry(value);
    demand(isProviderBaseUrl(baseUrl) && isProviderApiKey(apiKey));
    demand(typeof model === 'string' && upstreamModel.test(model));
    const preset = presetName === undefined ? undefined : officialImagePresets.get(model);
    // 接口遇到不一样的协议会直接用预设的；这里不放行，免得目录写着一种、实际用着另一种
    demand(presetName === undefined || (presetName === 'official' && preset?.protocol === published['protocol']));
    const given = Object.fromEntries(Object.entries(published).filter(([, item]) => item !== undefined));
    // 没填质量的 OpenAI 模型只给「低」，和接口读取时补的一样
    const qualities = given['protocol'] === 'openai' ? ['low'] : [];
    return validatePlatformModels({ models: [{ qualities, ...preset, ...given }] })[0];
  } catch (cause) {
    throw new Error('平台图片模型配置无效。', { cause });
  }
}

/** 是不是 MiniMax 自己的转写接口，它一次最长 {@link MINIMAX_ASR_MAX_DURATION_MS}。按路径结尾认，末尾多写的斜杠不算。 */
export function isMiniMaxTranscription(protocol: unknown, path: unknown): boolean {
  return protocol === 'minimax' && typeof path === 'string' && /\/speech_to_text\/*$/.test(path);
}

/** 一个选项发给供应商的取值：音色看编号，其余就是它自己。 */
const optionValue = (option: unknown) => (option && typeof option === 'object' ? Reflect.get(option, 'id') : option);

/**
 * 校验存着的一项音视频能力，换成用户看到的样子。同一个列表里的选项不能重复，公开目录的校验不查这一条。
 *
 * @throws Error 有一处不合格，或者带着不认识的字段
 */
export function validateStoredCapability(value: unknown): MediaCapability {
  try {
    const { baseUrl, apiKey, model, protocol, path, ...published } = entry(value);
    demand(isProviderBaseUrl(baseUrl) && isProviderApiKey(apiKey));
    demand(typeof model === 'string' && upstreamModel.test(model));
    demand(MEDIA_CAPABILITY_PROTOCOLS.some(item => item === protocol));
    demand(path === undefined || (typeof path === 'string' && requestPath.test(path)));
    const [capability] = validateMediaCapabilityCatalog({ revision: 1, capabilities: [published] }).capabilities;
    if (capability.operation === 'speech-to-text')
      demand(!isMiniMaxTranscription(protocol, path) || capability.input.maxDurationMs <= MINIMAX_ASR_MAX_DURATION_MS);
    for (const options of Object.values<unknown[]>({ ...capability.parameters }))
      demand(new Set(options.map(optionValue)).size === options.length);
    return capability;
  } catch (cause) {
    throw new Error('平台媒体能力配置无效。', { cause });
  }
}
