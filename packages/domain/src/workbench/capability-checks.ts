import {
  ASR_AUDIO_DURATION_MAX_MS,
  ASR_AUDIO_MAX_BYTES,
  AUDIO_DURATION_MAX_MS,
  AUDIO_WAV_MAX_BYTES,
  MINIMAX_ASR_MAX_DURATION_MS,
  MUSIC_AUDIO_MAX_BYTES,
  MUSIC_DURATION_MAX_MS,
  VIDEO_DURATION_MAX_MS,
  VIDEO_MP4_MAX_BYTES,
  isMiniMaxTranscription,
  officialImagePresets,
  validateStoredCapability,
  validateStoredImageModel,
  type ImageResponseProtocol,
  type MediaCapabilityOperation
} from '@aiao-media/api-contracts';
import {
  CAPABILITY_CREDITS_MAX,
  CAPABILITY_FIELD_LABELS,
  CATALOG_VISIBILITIES,
  CONNECTION_FIELD_LABELS,
  GEMINI_ASPECT_RATIOS,
  IMAGE_CREDITS_MAX,
  IMAGE_MODEL_FIELD_LABELS,
  IMAGE_MODEL_PRESETS,
  IMAGE_OPTION_FIELD_LABELS,
  IMAGE_PROTOCOLS,
  IMAGE_RESOLUTIONS,
  INSTRUMENTAL_CHOICES,
  MEDIA_CAPABILITY_OPERATIONS,
  MEDIA_CAPABILITY_PROTOCOLS,
  OPERATION_LABELS,
  PROTOCOL_NAMES,
  VOICE_FIELD_LABELS,
  type CapabilityRecordField,
  type ConnectionField,
  type ImageModelRecordField,
  type ImageOptionRecordField,
  type VoiceRecordField
} from './capability-fields.ts';
import { toStoredCapability, toStoredImageModel } from './platform-records.ts';
import { isBlank, type RecordFields, type RecordProblem } from './record-values.ts';

/**
 * 供应商连接、图片模型和音视频能力的单条检查，做法与提示词模板相同：能不能公开只由接口的契约说了算，
 * 契约不说是哪个字段，就把每个字段分别换进合格的记录里再校验一次。
 *
 * 这里只看得到一条记录。有没有画幅组合和音色、组合重复、数量上限要看整份主干，见 `platform-catalog.ts`。
 */

const TEXT_MAX = 10_000;

/** 一种记录的取值规则，内部和公开都要守。 */
interface RecordRules {
  /** 字段显示名，键是记录里的字段名，顺序就是列出问题的顺序 */
  readonly labels: Readonly<Record<string, string>>;
  readonly key?: { readonly field: string; readonly pattern: RegExp; readonly message: string };
  readonly choices: Readonly<Record<string, readonly string[]>>;
}

/** 关联在记录里存成 `<关联名>Id`，显示名去掉括号里的填写说明。 */
function recordLabels(labels: Readonly<Record<string, string>>): Readonly<Record<string, string>> {
  const relations = new Set(['connection', 'model', 'capability']);
  return Object.fromEntries(
    Object.entries(labels).map(([field, label]) => [
      relations.has(field) ? `${field}Id` : field,
      label.replace(/（.*）$/, '')
    ])
  );
}

const connectionRules: RecordRules = {
  labels: recordLabels(CONNECTION_FIELD_LABELS),
  key: {
    field: 'key',
    pattern: /^[a-z][a-z0-9-]{0,59}$/,
    message: '标识以小写字母开头，只用小写字母、数字和连字符，最长 60 个字符'
  },
  choices: {}
};
const imageModelRules: RecordRules = {
  labels: recordLabels(IMAGE_MODEL_FIELD_LABELS),
  key: {
    field: 'key',
    pattern: /^[a-zA-Z0-9._-]{1,80}$/,
    message: '标识只用字母、数字、点、下划线和连字符，最长 80 个字符'
  },
  choices: { preset: IMAGE_MODEL_PRESETS, protocol: IMAGE_PROTOCOLS, visibility: CATALOG_VISIBILITIES }
};
const capabilityRules: RecordRules = {
  labels: recordLabels(CAPABILITY_FIELD_LABELS),
  key: {
    field: 'modelKey',
    pattern: /^[a-zA-Z0-9._:-]{1,128}$/,
    message: '模型标识只用字母、数字、点、下划线、冒号和连字符，最长 128 个字符'
  },
  choices: {
    operation: MEDIA_CAPABILITY_OPERATIONS,
    protocol: MEDIA_CAPABILITY_PROTOCOLS,
    instrumental: INSTRUMENTAL_CHOICES,
    visibility: CATALOG_VISIBILITIES
  }
};
const optionRules: RecordRules = {
  labels: recordLabels(IMAGE_OPTION_FIELD_LABELS),
  choices: { aspectRatio: GEMINI_ASPECT_RATIOS, resolution: IMAGE_RESOLUTIONS }
};
const voiceRules: RecordRules = { labels: recordLabels(VOICE_FIELD_LABELS), choices: {} };

/** 收集问题：每个字段只留第一处，按字段顺序给出。 */
class Problems {
  readonly #found = new Map<string, string>();
  readonly #labels: Readonly<Record<string, string>>;

  get empty(): boolean {
    return this.#found.size === 0;
  }

  constructor(labels: Readonly<Record<string, string>>) {
    this.#labels = labels;
  }

  add(field: string, message: string): void {
    if (!this.#found.has(field)) this.#found.set(field, message);
  }

  list<Field extends string>(): RecordProblem<Field>[] {
    return [...Object.keys(this.#labels), '$record'].flatMap(field => {
      const message = this.#found.get(field);
      return message === undefined ? [] : [{ field: field as Field, message }];
    });
  }
}

/** 内部草稿也要守的规则：标识格式、长度和枚举。没填的不管，工作台自己会查必填。 */
function draftProblems(fields: RecordFields, { labels, key, choices }: RecordRules): Problems {
  const problems = new Problems(labels);
  if (key) {
    const value = fields[key.field];
    if (typeof value !== 'string' || !key.pattern.test(value)) problems.add(key.field, key.message);
  }
  for (const [field, label] of Object.entries(labels)) {
    const value = fields[field];
    if (typeof value === 'string' && value.length > TEXT_MAX) problems.add(field, `${label}最长 ${TEXT_MAX} 个字符`);
  }
  for (const [field, values] of Object.entries(choices))
    if (!isBlank(fields[field]) && !values.some(value => value === fields[field]))
      problems.add(field, `${labels[field]}不在可选范围内`);
  return problems;
}

function passes(validate: () => unknown): boolean {
  try {
    validate();
    return true;
  } catch {
    return false;
  }
}

interface Trial {
  /** 要逐个换进去试的字段 */
  readonly fields: readonly string[];
  /** 合格的记录。协议或能力类型还不知道时有好几条，有一条收就算合格 */
  readonly bases: readonly RecordFields[];
  readonly accepts: (fields: RecordFields) => boolean;
  /** 填了但不合格时的说明 */
  readonly explain: (field: string) => string;
  /** 空着时的说法，默认「公开前要填写」 */
  readonly blank?: string;
}

/** 把记录里的每个字段分别换进合格的记录，换进去就不合格的那个就是有问题的。 */
function tryFields(fields: RecordFields, labels: Readonly<Record<string, string>>, problems: Problems, trial: Trial) {
  for (const field of trial.fields) {
    if (trial.bases.some(base => trial.accepts({ ...base, [field]: fields[field] }))) continue;
    const blank = `${trial.blank ?? '公开前要填写'}${labels[field]}`;
    problems.add(field, isBlank(fields[field]) ? blank : trial.explain(field));
  }
}

/** 校验要一份地址、密钥和公开标识才跑得起来。记录里没有这些，用固定的占位。 */
const PLACEHOLDER = { baseUrl: 'https://provider.invalid', apiKey: 'unset' };
const PLACEHOLDER_IDENTITY = { id: '10000000-0000-4000-8000-000000000000', revision: 1 };

const sampleOption: RecordFields = { aspectRatio: '1:1', resolution: '1K', outputSize: '1024x1024' };
const sampleVoice: RecordFields = { name: 'sample', voiceKey: 'sample' };
const child = (fields: RecordFields) => [{ id: 'child', fields }];

const sampleModel = (protocol: ImageResponseProtocol): RecordFields => ({
  name: 'sample',
  key: 'sample',
  upstreamModel: 'sample',
  protocol,
  credits: 1
});

/** 自定义的 Gemini 模型要有画幅组合才能公开。这里看不到子记录，配一个合格的，有没有由整份主干的检查去看。 */
function acceptsImageModel(fields: RecordFields): boolean {
  const options = fields['protocol'] === 'gemini' && isBlank(fields['preset']) ? child(sampleOption) : [];
  return passes(() => validateStoredImageModel(toStoredImageModel(fields, options, PLACEHOLDER)));
}

/** 只有部分协议用得到的列表。 */
const listProtocols: Readonly<Record<string, readonly ImageResponseProtocol[]>> = {
  sizes: ['openai', 'minimax'],
  qualities: ['openai'],
  complexities: ['openai'],
  thinkingLevels: ['gemini']
};
const imageMessages: Readonly<Record<string, string>> = {
  name: '名称最长 80 个字符',
  upstreamModel: '上游型号只用字母、数字、点、下划线、冒号和连字符，最长 128 个字符',
  credits: `每张积分要填 1 到 ${IMAGE_CREDITS_MAX} 的整数`,
  sizes:
    '尺寸每行一个，写成 1024x1024：宽高是 16 的倍数，最大 4096，长边不超过短边的 3 倍，约分后的比例最多两位数；最多 40 个，不能重复',
  qualities: '质量每行一个，只能填 auto、low、medium、high、xhigh、max，不能重复',
  complexities: '复杂度每行一个，只能填 low、medium、high，不能重复',
  thinkingLevels: '思考强度每行一个，只能填 minimal、low、medium、high，不能重复',
  counts: '张数每行一个，填 1 到 10 的整数，不能重复',
  supportsImageEditing: '支持参考图只能填是或否'
};

function explainImageModel(field: string, protocol: ImageResponseProtocol | undefined): string {
  if (protocol !== undefined) {
    const unused = listProtocols[field]?.includes(protocol) === false;
    if (unused) return `${PROTOCOL_NAMES[protocol]}用不到${imageModelRules.labels[field]}，请清空`;
    if (field === 'supportsImageEditing' && protocol === 'minimax') return `${PROTOCOL_NAMES.minimax}不支持参考图`;
  }
  return imageMessages[field] ?? `${imageModelRules.labels[field]}不合格`;
}

/** 选了官方预设时，型号要查得到，协议要和预设的一样。型号还没填就先不管。 */
function presetProblems(fields: RecordFields, problems: Problems): void {
  const model = fields['upstreamModel'];
  if (fields['preset'] !== 'official' || typeof model !== 'string' || isBlank(model)) return;
  const preset = officialImagePresets.get(model);
  if (!preset) problems.add('upstreamModel', '官方预设里没有这个型号；换一个，或把能力预设清空后自己填');
  else if (fields['protocol'] !== preset.protocol)
    problems.add('protocol', `这个型号的官方预设用 ${PROTOCOL_NAMES[preset.protocol]}`);
}

/**
 * 一条图片模型的问题，每个字段至多一处，按字段顺序。
 *
 * @remarks 内部草稿也要选好协议，选了官方预设时型号要查得到；其余没填完也能合并。
 * @returns 空数组表示通过。公开的 Gemini 自定义模型还要有画幅组合，这里看不到
 */
export function imageModelProblems(fields: RecordFields): RecordProblem<ImageModelRecordField>[] {
  const problems = draftProblems(fields, imageModelRules);
  if (isBlank(fields['protocol'])) problems.add('protocol', '请选择请求协议');
  presetProblems(fields, problems);
  if (fields['visibility'] !== 'public') return problems.list();

  if (isBlank(fields['connectionId'])) problems.add('connectionId', '公开前要填写供应商连接');
  if (acceptsImageModel(fields)) return problems.list();
  const protocol = IMAGE_PROTOCOLS.find(item => item === fields['protocol']);
  tryFields(fields, imageModelRules.labels, problems, {
    fields: ['name', 'key', ...Object.keys(imageMessages)],
    bases: (protocol === undefined ? IMAGE_PROTOCOLS : [protocol]).map(sampleModel),
    accepts: acceptsImageModel,
    explain: field => explainImageModel(field, protocol)
  });
  if (problems.empty) problems.add('$record', '这个图片模型不能公开');
  return problems.list();
}

/**
 * 一个画幅组合的问题。
 *
 * @remarks 一条就是列表里的一项，看不到它属于内部还是公开的模型，所以三个取值始终要合格。
 */
export function imageOptionProblems(fields: RecordFields): RecordProblem<ImageOptionRecordField>[] {
  const { labels } = optionRules;
  const problems = draftProblems(fields, optionRules);
  for (const field of ['aspectRatio', 'resolution'])
    if (isBlank(fields[field])) problems.add(field, `要填写${labels[field]}`);
  // 输出尺寸的方向要和画幅一致；画幅自己有问题时，哪个方向都先不算错
  const ratio = GEMINI_ASPECT_RATIOS.find(item => item === fields['aspectRatio']);
  tryFields(fields, labels, problems, {
    fields: ['outputSize'],
    bases: (ratio === undefined ? GEMINI_ASPECT_RATIOS : [ratio]).map(aspectRatio => ({
      ...sampleOption,
      aspectRatio
    })),
    accepts: option =>
      passes(() => validateStoredImageModel(toStoredImageModel(sampleModel('gemini'), child(option), PLACEHOLDER))),
    explain: () => '输出尺寸写成 1376x768，最大 4096，方向要和画幅一致',
    blank: '要填写'
  });
  return problems.list();
}

const sampleCapability = (operation: MediaCapabilityOperation): RecordFields => ({
  name: 'sample',
  modelKey: 'sample',
  operation,
  protocol: 'openai',
  upstreamModel: 'sample',
  credits: 1,
  maxBytes: 1,
  maxDurationMs: 1,
  languages: 'zh',
  speeds: '1',
  durationsSeconds: '1',
  ratios: '1:1',
  resolutions: 'sample',
  instrumental: 'both'
});

/** 语音合成要有音色才能公开，与画幅组合一样配一个合格的。 */
function acceptsCapability(fields: RecordFields, voice = sampleVoice): boolean {
  return passes(() =>
    validateStoredCapability(toStoredCapability(fields, child(voice), PLACEHOLDER, PLACEHOLDER_IDENTITY))
  );
}

/** 每种能力的大小和时长上限。 */
const operationLimits: Readonly<Record<MediaCapabilityOperation, Readonly<Record<string, number>>>> = {
  'text-to-speech': { maxBytes: AUDIO_WAV_MAX_BYTES, maxDurationMs: AUDIO_DURATION_MAX_MS },
  'speech-to-text': { maxBytes: ASR_AUDIO_MAX_BYTES, maxDurationMs: ASR_AUDIO_DURATION_MAX_MS },
  'text-to-music': { maxBytes: MUSIC_AUDIO_MAX_BYTES, maxDurationMs: MUSIC_DURATION_MAX_MS },
  'text-to-video': { maxBytes: VIDEO_MP4_MAX_BYTES, maxDurationMs: VIDEO_DURATION_MAX_MS }
};
const labelMessage = '名称最长 80 个字符，不能带换行和制表符';
const capabilityMessages: Readonly<Record<string, string>> = {
  name: labelMessage,
  upstreamModel: '上游型号只用字母、数字、点、下划线、冒号和连字符，最长 128 个字符',
  path: '接口路径以 / 开头，不带参数、空格和中文，最长 181 个字符',
  credits: `每次积分要填 1 到 ${CAPABILITY_CREDITS_MAX} 的整数`,
  languages: '语言代码每行一个，写成 zh 或 zh-CN，最多 50 个，不能重复',
  speeds: '可选语速每行一个，填大于 0、不超过 4 的数，最多 20 个，不能重复',
  durationsSeconds: '可选时长每行一个，填 1 到 300 的整数，单位是秒，最多 20 个，不能重复',
  ratios: '可选画面比例每行一个，写成 16:9，最多 20 个，不能重复',
  resolutions: '可选分辨率每行一个，每个最长 80 个字符，最多 20 个，不能重复'
};

function explainCapability(
  field: string,
  fields: RecordFields,
  operation: MediaCapabilityOperation | undefined
): string {
  const label = capabilityRules.labels[field];
  if (field !== 'maxBytes' && field !== 'maxDurationMs') return capabilityMessages[field] ?? `${label}不合格`;
  if (operation === undefined) return `${label}要填正整数`;
  if (
    field === 'maxDurationMs' &&
    operation === 'speech-to-text' &&
    isMiniMaxTranscription(fields['protocol'], fields['path'])
  )
    return `MiniMax 转写接口的${label}要填 1 到 ${MINIMAX_ASR_MAX_DURATION_MS} 的整数`;
  return `${OPERATION_LABELS[operation]}的${label}要填 1 到 ${operationLimits[operation][field]} 的整数`;
}

/**
 * 一条音视频能力的问题，每个字段至多一处，按字段顺序。
 *
 * @remarks 只看这种能力用得到的字段，其余的填了也不影响公开。
 * @returns 空数组表示通过。公开的语音合成还要有音色，这里看不到
 */
export function capabilityProblems(fields: RecordFields): RecordProblem<CapabilityRecordField>[] {
  const problems = draftProblems(fields, capabilityRules);
  if (fields['visibility'] !== 'public') return problems.list();

  if (isBlank(fields['connectionId'])) problems.add('connectionId', '公开前要填写供应商连接');
  if (isBlank(fields['operation'])) problems.add('operation', '公开前要填写能力类型');
  if (acceptsCapability(fields)) return problems.list();
  const operation = MEDIA_CAPABILITY_OPERATIONS.find(item => item === fields['operation']);
  // 转写的时长上限要看协议和路径，这两个自己合格时就带着它们试
  const bases = (operation === undefined ? MEDIA_CAPABILITY_OPERATIONS : [operation]).map(item => {
    const base = sampleCapability(item);
    const kept = ['protocol', 'path'].filter(field => acceptsCapability({ ...base, [field]: fields[field] }));
    return { ...base, ...Object.fromEntries(kept.map(field => [field, fields[field]])) };
  });
  tryFields(fields, capabilityRules.labels, problems, {
    fields: ['modelKey', 'protocol', 'maxBytes', 'maxDurationMs', 'instrumental', ...Object.keys(capabilityMessages)],
    bases,
    accepts: acceptsCapability,
    explain: field => explainCapability(field, fields, operation)
  });
  if (problems.empty) problems.add('$record', '这项能力不能公开');
  return problems.list();
}

/** 一个音色的问题。与画幅组合一样，始终要合格。 */
export function voiceProblems(fields: RecordFields): RecordProblem<VoiceRecordField>[] {
  const problems = draftProblems(fields, voiceRules);
  tryFields(fields, voiceRules.labels, problems, {
    fields: ['name', 'voiceKey'],
    bases: [sampleVoice],
    accepts: voice => acceptsCapability(sampleCapability('text-to-speech'), voice),
    blank: '要填写',
    explain: field => (field === 'name' ? labelMessage : '音色标识只用字母、数字、下划线和连字符，最长 128 个字符')
  });
  return problems.list();
}

/** 一条供应商连接的问题。它不公开，只查名称、标识和长度；地址和密钥不在记录里。 */
export function connectionProblems(fields: RecordFields): RecordProblem<ConnectionField>[] {
  const problems = draftProblems(fields, connectionRules);
  if (isBlank(fields['name'])) problems.add('name', '要填写名称');
  return problems.list();
}
