import type { ConsolePeople, ConsoleTask, ConsoleUsageRow, ConsoleUser } from '../product-client-console';

/** 运维命令写入的操作记录没有登录账号，用全零标识。 */
const OPERATOR = '00000000-0000-0000-0000-000000000000';

const dateTime = new Intl.DateTimeFormat('zh-CN', {
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hourCycle: 'h23'
});
const zoneOffset = new Intl.DateTimeFormat('en-US', { timeZoneName: 'shortOffset' });

export const localTimezone = (): string => Intl.DateTimeFormat().resolvedOptions().timeZone;

function offsetOf(date: Date): string {
  return zoneOffset.formatToParts(date).find(part => part.type === 'timeZoneName')?.value ?? '';
}

/** 页面上的时间都按浏览器所在时区显示，这里给出时区名和当前偏移。 */
export function timezoneLabel(now = new Date()): string {
  return `${localTimezone()}（${offsetOf(now)}）`;
}

export function formatTime(value: string | null, missing = '—'): string {
  if (value === null) return missing;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : dateTime.format(date);
}

/** 详情里的时间带上那一刻的偏移：有夏令时的地方，同一时区一年里有两个。 */
export function formatZonedTime(value: string | null, missing = '—'): string {
  if (value === null) return missing;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : `${dateTime.format(date)} ${offsetOf(date)}`;
}

/** `datetime-local` 输入框的值按本地时间理解。没填返回 null。 */
export function localInputToIso(value: string): string | null {
  const date = new Date(value);
  return value === '' || Number.isNaN(date.getTime()) ? null : date.toISOString();
}

export function toLocalInput(date: Date): string {
  const pad = (part: number, width = 2) => String(part).padStart(width, '0');
  const day = [pad(date.getFullYear(), 4), pad(date.getMonth() + 1), pad(date.getDate())].join('-');
  return `${day}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export const formatCount = (value: number): string => value.toLocaleString('zh-CN');
export const formatDelta = (value: number): string => (value > 0 ? `+${formatCount(value)}` : formatCount(value));

/** 联合部署的管理员都是员工，只写管理员；其他人写明是员工还是普通用户。 */
export function accountRole({ admin, accountKind }: Pick<ConsoleUser, 'admin' | 'accountKind'>): string {
  if (admin) return '管理员';
  return accountKind === 'staff' ? '员工' : '普通用户';
}

/** 名称和邮箱都没有时显示标识：账号可能已删除，标识还能拿去查。 */
export function personLabel(id: string, people: ConsolePeople): string {
  if (id === OPERATOR) return '运维命令';
  const person = Object.hasOwn(people, id) ? people[id] : undefined;
  if (!person?.email) return person?.displayName || id;
  return person.displayName ? `${person.email}（${person.displayName}）` : person.email;
}

/** 没有登记过的代码原样显示，新增的操作不会变成空白。 */
const labelled = (labels: Readonly<Record<string, string>>, code: string): string =>
  Object.hasOwn(labels, code) ? labels[code] : code;

const NOT_RECORDED = '未记录';
export const taskOperations: Readonly<Record<string, string>> = {
  'text-to-image': '文字生成图片',
  'reference-image': '参考图生成',
  'text-to-speech': '文字转语音',
  'speech-to-text': '语音转文字',
  'text-to-music': '生成音乐',
  'text-to-video': '生成视频'
};
export const taskStates: Readonly<Record<string, string>> = {
  reserved: '冻结中',
  charged: '已扣费',
  released: '未扣费'
};
export const taskOperationLabel = (code: string | null): string =>
  code === null ? NOT_RECORDED : labelled(taskOperations, code);
export const taskStateLabel = (code: string): string => labelled(taskStates, code);
export function modelLabel({ modelId, modelLabel: name }: Pick<ConsoleUsageRow, 'modelId' | 'modelLabel'>): string {
  if (modelId === null) return name ?? NOT_RECORDED;
  return name && name !== modelId ? `${name}（${modelId}）` : modelId;
}
export function taskCredits(task: Pick<ConsoleTask, 'state' | 'credits'>): string {
  const amount = formatCount(task.credits);
  return (
    task.state === 'charged' ? amount
    : task.state === 'reserved' ? `${amount}（冻结中）`
    : `0（原定 ${amount}）`
  );
}
/** 冻结中的任务还没有结算；没扣费却没有时间的，是升级前就退回的。 */
export const settledTime = (task: Pick<ConsoleTask, 'state' | 'endedAt'>, format = formatTime): string =>
  format(task.endedAt, task.state === 'reserved' ? '—' : NOT_RECORDED);

const operationActions: Readonly<Record<string, string>> = {
  'account-state': '停用或恢复媒体访问',
  'credits-adjust': '调整积分',
  'profile-update': '修改名称',
  'trusted-membership': '授予或撤销管理员',
  'content-save': '保存内容',
  'content-publish': '发布内容',
  'content-withdraw': '撤下内容',
  'config-commit-apply': '应用配置提交',
  'config-commit-rollback': '回滚配置提交',
  'template-commit-release': '发布模板',
  'platform-configuration': '修改媒体平台配置',
  'provider-credential': '设置或清除供应商密钥',
  'generation-settings': '修改生成设置'
};
export const operationActionOptions = Object.entries(operationActions).map(([code, label]) => ({ code, label }));

const field = (value: unknown, name: string): unknown =>
  value && typeof value === 'object' && !Array.isArray(value) && Object.hasOwn(value, name) ?
    (value as Record<string, unknown>)[name]
  : undefined;

/** 同一个操作代码有两个方向时，按写入后的数据说清是哪一个。 */
export function operationLabel(action: string, after: unknown): string {
  const disabled = field(after, 'disabled');
  if (action === 'account-state' && typeof disabled === 'boolean') return disabled ? '停用媒体访问' : '恢复媒体访问';
  const delta = field(after, 'delta');
  if (action === 'credits-adjust' && typeof delta === 'number') return delta > 0 ? '增加积分' : '扣减积分';
  const enabled = field(after, 'enabled');
  if (action === 'trusted-membership' && typeof enabled === 'boolean') return enabled ? '授予管理员' : '撤销管理员';
  const configured = field(after, 'configured');
  if (action === 'provider-credential' && typeof configured === 'boolean')
    return configured ? '设置供应商密钥' : '清除供应商密钥';
  return labelled(operationActions, action);
}
export function operationSummary(action: string, before: unknown, after: unknown): string {
  const delta = field(after, 'delta');
  const [old, limit] = [field(before, 'imageLimit'), field(after, 'imageLimit')];
  const amount =
    action === 'credits-adjust' && typeof delta === 'number' ? `${formatDelta(delta)} 积分`
    : action === 'generation-settings' && typeof old === 'number' && typeof limit === 'number' ?
      `每个账号同时生成的图片 ${old} → ${limit} 张`
    : '';
  return [amount, operationReason(after)].filter(Boolean).join('，') || '—';
}
/** 模板发布没有单独填原因，用的是提交说明。 */
export const operationReason = (after: unknown): string | null => {
  const reason = field(after, 'reason') ?? field(after, 'message');
  return typeof reason === 'string' && reason ? reason : null;
};
