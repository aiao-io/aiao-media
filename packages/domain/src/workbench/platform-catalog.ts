import {
  MEDIA_CAPABILITY_LIMIT,
  PLATFORM_MODEL_LIMIT,
  validateStoredCapability,
  validateStoredImageModel,
  type ImageResponseProtocol,
  type MediaCapability,
  type PlatformModel
} from '@aiao-media/api-contracts';
import { capabilityProblems, imageModelProblems, imageOptionProblems, voiceProblems } from './capability-checks.ts';
import { PROTOCOL_NAMES } from './capability-fields.ts';
import {
  byPosition,
  toStoredCapability,
  toStoredImageModel,
  type CapabilityIdentity,
  type ProviderCredential,
  type StoredCandidate
} from './platform-records.ts';
import { isBlank, type RecordFields, type RecordProblem, type WorkbenchRecord } from './record-values.ts';

/**
 * 整份主干换成平台配置：发布函数要做的事，写成不碰数据库的版本。数据库的发布函数与它对着同一份样例，
 * 结论和内容都要一致。单条记录看不出来的规则都在这里。
 */

/** 拒绝合并的原因，数据库把它放在错误的 DETAIL 里。 */
export type CatalogRefusalCode =
  /** 公开的条目没填完，或填得不合格 */
  | 'invalid-field'
  /** 用的连接不在主干上 */
  | 'missing-connection'
  /** 画幅组合或音色不合格 */
  | 'invalid-child'
  /** 自定义的 Gemini 模型没有画幅组合，或语音合成没有音色 */
  | 'missing-child'
  /** 画幅组合或音色重复 */
  | 'duplicate-child'
  /** 不是 Gemini 的模型带着画幅组合 */
  | 'unexpected-child'
  /** 音色超过上限 */
  | 'too-many-children'
  /** 两个公开的图片模型标识相同 */
  | 'duplicate-key'
  /** 公开的条目超过上限，缺密钥的也算 */
  | 'too-many-public';

/** 一处不能发布的问题。子记录的问题也记在它所属的公开条目上，因为子记录在父记录里编辑。 */
export interface CatalogProblem {
  readonly recordId: string;
  readonly code: CatalogRefusalCode;
  /** 给人看的说明，写出是哪条记录、什么原因，不带地址和密钥 */
  readonly message: string;
}

/** 公开了但连接没设密钥、所以不出现的一条。 */
export interface CatalogWaiting {
  readonly kind: 'image-model' | 'media-capability';
  /** 记录标识 */
  readonly id: string;
  readonly name: string;
  /** 图片模型的标识，或能力的模型标识 */
  readonly key: string;
  readonly connectionId: string;
}

export interface PlatformCatalogInput {
  /** 主干上的全部记录，先后不限；别的实体会跳过 */
  readonly records: readonly WorkbenchRecord[];
  /** 设了密钥的连接，键是连接的记录标识 */
  readonly credentials: ReadonlyMap<string, ProviderCredential>;
  /** 能力的公开标识，键是能力的记录标识 */
  readonly identities: ReadonlyMap<string, CapabilityIdentity>;
}

export interface PlatformCatalog {
  /** 写进 `media_platform_configuration.models` 的内容 */
  readonly models: readonly StoredCandidate[];
  /** 写进 `media_platform_configuration.capabilities` 的内容 */
  readonly capabilities: readonly StoredCandidate[];
  /** 用户端看到的样子，不含地址、密钥和上游型号 */
  readonly published: { readonly models: readonly PlatformModel[]; readonly capabilities: readonly MediaCapability[] };
  readonly waiting: readonly CatalogWaiting[];
  /** 有一处就拒绝合并，其余几项都为空 */
  readonly problems: readonly CatalogProblem[];
}

/** 两种公开条目的差别。 */
interface EntryKind {
  readonly kind: CatalogWaiting['kind'];
  readonly entity: string;
  readonly label: string;
  readonly keyField: string;
  readonly limit: number;
  readonly check: (fields: RecordFields) => readonly RecordProblem[];
  readonly child: {
    readonly entity: string;
    readonly parentField: string;
    readonly label: string;
    readonly limit: number;
    readonly check: (fields: RecordFields) => readonly RecordProblem[];
    /** 这条公开的条目要不要子记录：必须有、有没有都行、不能有，还是用不到就不管 */
    readonly need: (parent: RecordFields) => 'required' | 'optional' | 'forbidden' | 'ignored';
    /** 同一个父记录下不能重复的取值，也用在说明里 */
    readonly identity: (fields: RecordFields) => string;
  };
}

const imageModels: EntryKind = {
  kind: 'image-model',
  entity: 'ImageModel',
  label: '图片模型',
  keyField: 'key',
  limit: PLATFORM_MODEL_LIMIT,
  check: imageModelProblems,
  child: {
    entity: 'ImageModelOption',
    parentField: 'modelId',
    label: '画幅组合',
    limit: 60,
    check: imageOptionProblems,
    // 官方预设自带画幅组合，填了就以填的为准
    need: parent =>
      parent['protocol'] !== 'gemini' ? 'forbidden'
      : isBlank(parent['preset']) ? 'required'
      : 'optional',
    identity: fields => `${fields['aspectRatio']} ${fields['resolution']}`
  }
};
const capabilities: EntryKind = {
  kind: 'media-capability',
  entity: 'MediaCapability',
  label: '音视频能力',
  keyField: 'modelKey',
  limit: MEDIA_CAPABILITY_LIMIT,
  check: capabilityProblems,
  child: {
    entity: 'CapabilityVoice',
    parentField: 'capabilityId',
    label: '音色',
    limit: 200,
    check: voiceProblems,
    // 四种能力共用一个实体，改了类型后留下的音色和别的用不到的字段一样，不管它
    need: parent => (parent['operation'] === 'text-to-speech' ? 'required' : 'ignored'),
    identity: fields => String(fields['voiceKey'])
  }
};

/** 一条公开的条目和它的子记录，都按排序排好。 */
interface PublicEntry {
  readonly record: WorkbenchRecord;
  readonly children: readonly WorkbenchRecord[];
}

function publicEntries(records: readonly WorkbenchRecord[], { entity, child }: EntryKind): PublicEntry[] {
  const children = Map.groupBy(
    records.filter(record => record.entity === child.entity),
    record => record.fields[child.parentField]
  );
  return byPosition(records.filter(record => record.entity === entity && record.fields['visibility'] === 'public')).map(
    record => ({ record, children: byPosition(children.get(record.id) ?? []) })
  );
}

type Refusal = readonly [CatalogRefusalCode, string];

/** 子记录的第一处问题。 */
function childRefusal({ record, children }: PublicEntry, { child }: EntryKind): Refusal | undefined {
  const need = child.need(record.fields);
  if (need === 'ignored') return undefined;
  if (need === 'required' && children.length === 0) return ['missing-child', `至少要有一个${child.label}`];
  if (need === 'forbidden')
    return children.length === 0 ?
        undefined
      : [
          'unexpected-child',
          `用的是 ${PROTOCOL_NAMES[record.fields['protocol'] as ImageResponseProtocol]}，用不到${child.label}，请删掉`
        ];
  if (children.length > child.limit)
    return ['too-many-children', `最多 ${child.limit} 个${child.label}，现在有 ${children.length} 个`];

  const seen = new Set<string>();
  for (const { fields } of children) {
    const [problem] = child.check(fields);
    if (problem) return ['invalid-child', `的${child.label}：${problem.message}`];
    const identity = child.identity(fields);
    if (seen.has(identity)) return ['duplicate-child', `的${child.label} ${identity} 重复了`];
    seen.add(identity);
  }
  return undefined;
}

/** 一条公开条目自己的第一处问题。先看记录本身，再看连接，最后看子记录。 */
function entryRefusal(entry: PublicEntry, kind: EntryKind, connections: ReadonlySet<string>): Refusal | undefined {
  const { fields } = entry.record;
  const [problem] = kind.check(fields);
  if (problem) return ['invalid-field', `：${problem.message}`];
  if (!connections.has(String(fields['connectionId'])))
    return ['missing-connection', '用的供应商连接已经不在了，请重新选'];
  return childRefusal(entry, kind);
}

const titled = (record: WorkbenchRecord, kind: EntryKind) =>
  // 名称空着时用标识，标识也没有就用记录标识，总要指得出是哪条
  `${kind.label}「${[record.fields['name'], record.fields[kind.keyField], record.id].find(value => !isBlank(value))}」`;

function catalogProblems(
  entries: readonly PublicEntry[],
  kind: EntryKind,
  connections: ReadonlySet<string>
): CatalogProblem[] {
  const problems: CatalogProblem[] = entries.flatMap(entry => {
    const refusal = entryRefusal(entry, kind, connections);
    if (!refusal) return [];
    const [code, reason] = refusal;
    return [{ recordId: entry.record.id, code, message: `${titled(entry.record, kind)}${reason}` }];
  });
  // 能力靠另存的公开标识区分，模型标识可以相同；图片模型公开的就是标识，不能重复
  if (kind.kind === 'image-model') {
    const owners = new Map<unknown, WorkbenchRecord>();
    for (const { record } of entries) {
      const owner = owners.get(record.fields['key']);
      if (!owner) owners.set(record.fields['key'], record);
      else
        problems.push({
          recordId: record.id,
          code: 'duplicate-key',
          message: `${titled(record, kind)}的标识和「${owner.fields['name']}」重复`
        });
    }
  }
  if (entries.length > kind.limit)
    problems.push({
      recordId: entries[kind.limit].record.id,
      code: 'too-many-public',
      message: `公开的${kind.label}最多 ${kind.limit} 个，现在有 ${entries.length} 个`
    });
  return problems;
}

/**
 * 整份主干换成平台配置。
 *
 * @remarks 内部的条目不看，没填完也不影响发布。缺密钥的条目不出现，记在 `waiting` 里；
 * 但它们一样要合格、一样算进数量上限，否则补上密钥的那一刻才发现发布不了。
 * @throws Error 公开的能力没有公开标识；发布的一方要先给它存一个
 */
export function platformCatalog({ records, credentials, identities }: PlatformCatalogInput): PlatformCatalog {
  const connections = new Set(
    records.filter(record => record.entity === 'ProviderConnection').map(record => record.id)
  );
  const models = publicEntries(records, imageModels);
  const media = publicEntries(records, capabilities);
  const problems = [
    ...catalogProblems(models, imageModels, connections),
    ...catalogProblems(media, capabilities, connections)
  ];
  if (problems.length > 0)
    return { models: [], capabilities: [], published: { models: [], capabilities: [] }, waiting: [], problems };

  const waiting: CatalogWaiting[] = [];
  const stored = (
    entries: readonly PublicEntry[],
    { kind, keyField }: EntryKind,
    convert: (entry: PublicEntry, credential: ProviderCredential) => StoredCandidate
  ) =>
    entries.flatMap(entry => {
      const { id, fields } = entry.record;
      const connectionId = String(fields['connectionId']);
      const credential = credentials.get(connectionId);
      if (credential) return [convert(entry, credential)];
      waiting.push({ kind, id, name: String(fields['name']), key: String(fields[keyField]), connectionId });
      return [];
    });
  const storedModels = stored(models, imageModels, ({ record, children }, credential) =>
    toStoredImageModel(record.fields, children, credential)
  );
  const storedCapabilities = stored(media, capabilities, ({ record, children }, credential) => {
    const identity = identities.get(record.id);
    if (!identity) throw new Error(`${titled(record, capabilities)}还没有公开标识。`);
    return toStoredCapability(record.fields, children, credential, identity);
  });
  return {
    models: storedModels,
    capabilities: storedCapabilities,
    published: {
      models: storedModels.map(validateStoredImageModel),
      capabilities: storedCapabilities.map(validateStoredCapability)
    },
    waiting,
    problems: []
  };
}
