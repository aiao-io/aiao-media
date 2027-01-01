import type { CreditAccount, CreditEntry, GenerationJobRequest } from '@aiao-media/api-contracts';

/** 分页读取的一页。页码从 1 开始，与数据库函数一致。 */
export interface ConsolePageRequest {
  readonly page: number;
  readonly limit: number;
  readonly signal?: AbortSignal;
}
export interface ConsolePage<T> {
  readonly rows: readonly T[];
  readonly total: number;
}
/** 流水和操作记录里只有账号标识，邮箱和名称由数据库按页附上。 */
export type ConsolePeople = Readonly<
  Record<string, { readonly email: string | null; readonly displayName: string | null }>
>;

export interface ConsoleUserQuery {
  /** 邮箱或账号标识的一部分 */
  readonly search: string;
  readonly status: '' | 'active' | 'disabled';
  /** 只要可以加为成员的账号；联合部署里是在平台上有媒体管理权限的 */
  readonly candidates?: true;
}
export interface ConsoleUser extends CreditAccount {
  readonly id: string;
  readonly email: string | null;
  readonly displayName: string | null;
  readonly createdAt: string | null;
  readonly lastSignInAt: string | null;
  /** 旧版后台在账号服务里设过的登录限制，现在的停用不碰它 */
  readonly bannedUntil: string | null;
  readonly disabled: boolean;
  readonly revision: number;
  readonly admin: boolean;
  /** 组织里的员工，还是普通用户。独立部署的账号不分这两种，是 null。 */
  readonly accountKind: 'staff' | 'customer' | null;
}
export interface ConsoleAccountChange {
  readonly disabled: boolean;
  readonly revision: number;
  readonly reason: string;
  readonly requestId: string;
}
export interface ConsoleCreditChange {
  readonly delta: number;
  readonly reason: string;
  readonly requestId: string;
}
export interface ConsoleCredits extends ConsolePage<CreditEntry> {
  readonly account: CreditAccount;
  readonly people: ConsolePeople;
}

export interface ConsoleOperationQuery {
  readonly action: string;
  /** 操作人或对象：邮箱、账号标识的一部分 */
  readonly search: string;
  readonly from: string | null;
  readonly to: string | null;
}
export interface ConsoleOperation {
  readonly id: number;
  readonly actorId: string;
  readonly action: string;
  readonly targetId: string;
  readonly requestId: string | null;
  readonly before: unknown;
  readonly after: unknown;
  readonly createdAt: string;
}
export interface ConsoleOperations extends ConsolePage<ConsoleOperation> {
  readonly people: ConsolePeople;
}

export type ConsoleTaskOperation = GenerationJobRequest['operation'];
export type ConsoleTaskState = 'reserved' | 'charged' | 'released';
export interface ConsoleTaskQuery {
  readonly from: string | null;
  readonly to: string | null;
  readonly operation: ConsoleTaskOperation | '';
  readonly model: string;
  readonly state: ConsoleTaskState | '';
  /** 邮箱、账号标识的一部分，或完整的任务标识 */
  readonly search: string;
}
/** 升级前的任务没有记下能力类型、模型和结束时间，冻结中的还没有结束，账号注销了的没有标识和邮箱，都是 null。 */
export interface ConsoleTask {
  readonly id: string;
  readonly userId: string | null;
  readonly email: string | null;
  readonly operation: string | null;
  readonly modelId: string | null;
  readonly modelLabel: string | null;
  readonly state: string;
  readonly credits: number;
  readonly createdAt: string;
  readonly endedAt: string | null;
}
export interface ConsoleUsageCount {
  readonly tasks: number;
  readonly charged: number;
  readonly released: number;
  readonly reserved: number;
  /** 只算已扣的 */
  readonly credits: number;
  /** 冻结中的，不算消费 */
  readonly reservedCredits: number;
}
export interface ConsoleUsageRow extends ConsoleUsageCount {
  readonly day: string;
  readonly operation: string | null;
  readonly modelId: string | null;
  readonly modelLabel: string | null;
}
export interface ConsoleUsage {
  readonly rows: readonly ConsoleUsageRow[];
  readonly totals: ConsoleUsageCount;
}

/** 公开了、但因为连接没有密钥而不出现在用户端的条目。 */
export interface ConsoleWaitingEntry {
  readonly kind: 'image-model' | 'media-capability';
  readonly id: string;
  readonly name: string;
  readonly key: string;
}
/** 主干上的一个供应商连接。地址和密钥读不回来，只知道设过没有。 */
export interface ConsoleConnection {
  readonly id: string;
  readonly key: string;
  readonly name: string;
  readonly configured: boolean;
  readonly updatedAt: string | null;
  readonly updatedBy: {
    readonly id: string;
    readonly email: string | null;
    readonly displayName: string | null;
  } | null;
  readonly waiting: readonly ConsoleWaitingEntry[];
}
export interface ConsoleCredentials {
  /** 图片模型和音视频能力有没有改由工作台发布；没有时设好的密钥先不影响用户端 */
  readonly enabled: boolean;
  readonly connections: readonly ConsoleConnection[];
}
export interface ConsoleCredentialChange {
  readonly baseUrl: string;
  readonly apiKey: string;
  readonly requestId: string;
}

/** 生成设置。从来没有改过时修订号是 0，时间和操作者为空。 */
export interface ConsoleGenerationSettings {
  /** 每个账号最多同时生成几张图片 */
  readonly imageLimit: number;
  readonly revision: number;
  readonly updatedAt: string | null;
  readonly updatedBy: string | null;
  readonly people: ConsolePeople;
}
export interface ConsoleImageLimitChange {
  readonly imageLimit: number;
  readonly revision: number;
  readonly requestId: string;
}
export const IMAGE_LIMIT = { min: 1, max: 10 } as const;
export const validImageLimit = (value: unknown): value is number =>
  Number.isSafeInteger(value) && (value as number) >= IMAGE_LIMIT.min && (value as number) <= IMAGE_LIMIT.max;

/** 回执缺字段或类型不对。调用方据此保留页面上已有的内容，不拿半截数据覆盖。 */
export class InvalidReceipt extends Error {}

type Row = Record<string, unknown>;

function row(value: unknown): Row {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new InvalidReceipt();
  return value as Row;
}
function rows<T>(value: unknown, read: (item: Row) => T): T[] {
  if (!Array.isArray(value)) throw new InvalidReceipt();
  return value.map(item => read(row(item)));
}
function text(value: unknown): string {
  if (typeof value !== 'string') throw new InvalidReceipt();
  return value;
}
const optionalText = (value: unknown): string | null => (value === null || value === undefined ? null : text(value));
function whole(value: unknown): number {
  if (!Number.isSafeInteger(value)) throw new InvalidReceipt();
  return value as number;
}
function count(value: unknown): number {
  if (whole(value) < 0) throw new InvalidReceipt();
  return value as number;
}
function flag(value: unknown): boolean {
  if (typeof value !== 'boolean') throw new InvalidReceipt();
  return value;
}
function accountKind(value: unknown): ConsoleUser['accountKind'] {
  const kind = optionalText(value);
  if (kind !== null && kind !== 'staff' && kind !== 'customer') throw new InvalidReceipt();
  return kind;
}

function people(value: unknown): ConsolePeople {
  return Object.fromEntries(
    Object.entries(row(value)).map(([id, person]) => {
      const { email, displayName } = row(person);
      return [id, { email: optionalText(email), displayName: optionalText(displayName) }];
    })
  );
}
const creditAccount = (value: Row): CreditAccount => ({
  balance: count(value['balance']),
  reserved: count(value['reserved']),
  available: count(value['available'])
});
export function parseCreditEntry(value: unknown): CreditEntry {
  const entry = row(value);
  const source = entry['source'];
  if (source !== 'admin' && source !== 'generation') throw new InvalidReceipt();
  return {
    id: whole(entry['id']),
    user_id: text(entry['user_id']),
    actor_id: text(entry['actor_id']),
    delta: whole(entry['delta']),
    balance_after: count(entry['balance_after']),
    reason: text(entry['reason']),
    source,
    request_id: text(entry['request_id']),
    created_at: text(entry['created_at'])
  };
}

export function parseUsers(value: unknown): ConsolePage<ConsoleUser> {
  const page = row(value);
  return {
    total: count(page['total']),
    rows: rows(page['users'], user => ({
      ...creditAccount(user),
      id: text(user['id']),
      email: optionalText(user['email']),
      displayName: optionalText(user['displayName']),
      createdAt: optionalText(user['createdAt']),
      lastSignInAt: optionalText(user['lastSignInAt']),
      bannedUntil: optionalText(user['bannedUntil']),
      disabled: flag(user['disabled']),
      revision: count(user['revision']),
      admin: flag(user['admin']),
      accountKind: accountKind(user['accountKind'])
    }))
  };
}

export function parseCredits(value: unknown): ConsoleCredits {
  const page = row(value);
  return {
    account: creditAccount(row(page['account'])),
    rows: rows(page['entries'], parseCreditEntry),
    total: count(page['total']),
    people: people(page['people'])
  };
}

export function parseAccountState(value: unknown): { disabled: boolean; revision: number } {
  const account = row(row(value)['account']);
  return { disabled: flag(account['disabled']), revision: count(account['revision']) };
}

export function parseOperations(value: unknown): ConsoleOperations {
  const page = row(value);
  return {
    total: count(page['total']),
    people: people(page['people']),
    rows: rows(page['entries'], entry => ({
      id: whole(entry['id']),
      actorId: text(entry['actor_id']),
      action: text(entry['action']),
      targetId: text(entry['target_id']),
      requestId: optionalText(entry['request_id']),
      before: entry['before_data'] ?? null,
      after: entry['after_data'] ?? null,
      createdAt: text(entry['created_at'])
    }))
  };
}

function waitingEntry(value: Row): ConsoleWaitingEntry {
  const kind = value['kind'];
  if (kind !== 'image-model' && kind !== 'media-capability') throw new InvalidReceipt();
  return { kind, id: text(value['id']), name: text(value['name']), key: text(value['key']) };
}

/** 逐个字段取：万一回执里多带了什么，也不会留在页面上。 */
export function parseConnection(value: unknown): ConsoleConnection {
  const connection = row(value);
  const person = connection['updatedBy'] === null ? null : row(connection['updatedBy']);
  return {
    id: text(connection['id']),
    key: text(connection['key']),
    name: text(connection['name']),
    configured: flag(connection['configured']),
    updatedAt: optionalText(connection['updatedAt']),
    updatedBy: person && {
      id: text(person['id']),
      email: optionalText(person['email']),
      displayName: optionalText(person['displayName'])
    },
    waiting: rows(connection['waiting'], waitingEntry)
  };
}

export function parseCredentials(value: unknown): ConsoleCredentials {
  const credentials = row(value);
  return { enabled: flag(credentials['enabled']), connections: rows(credentials['connections'], parseConnection) };
}

export function parseGenerationSettings(value: unknown): ConsoleGenerationSettings {
  const { imageLimit, revision, updatedAt, updatedBy, people: names } = row(value);
  if (!validImageLimit(imageLimit)) throw new InvalidReceipt();
  return {
    imageLimit,
    revision: count(revision),
    updatedAt: optionalText(updatedAt),
    updatedBy: optionalText(updatedBy),
    people: people(names)
  };
}

const taskKind = (value: Row) => ({
  operation: optionalText(value['operation']),
  modelId: optionalText(value['modelId']),
  modelLabel: optionalText(value['modelLabel'])
});

export function parseTasks(value: unknown): ConsolePage<ConsoleTask> {
  const page = row(value);
  return {
    total: count(page['total']),
    rows: rows(page['tasks'], task => ({
      ...taskKind(task),
      id: text(task['id']),
      userId: optionalText(task['userId']),
      email: optionalText(task['email']),
      state: text(task['state']),
      credits: count(task['credits']),
      createdAt: text(task['createdAt']),
      endedAt: optionalText(task['endedAt'])
    }))
  };
}

const usageCount = (value: Row): ConsoleUsageCount => ({
  tasks: count(value['tasks']),
  charged: count(value['charged']),
  released: count(value['released']),
  reserved: count(value['reserved']),
  credits: count(value['credits']),
  reservedCredits: count(value['reservedCredits'])
});

export function parseUsage(value: unknown): ConsoleUsage {
  const usage = row(value);
  return {
    totals: usageCount(row(usage['totals'])),
    rows: rows(usage['rows'], item => ({ ...usageCount(item), ...taskKind(item), day: text(item['day']) }))
  };
}
