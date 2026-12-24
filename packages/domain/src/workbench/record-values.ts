/**
 * 工作台记录里取值的读法，提示词模板、图片模型和音视频能力共用。
 * 数据库的发布函数按同样的规则读，改这里要同改 `infra/supabase/workbench/`。
 */

/** 工作台记录里一个字段的取值，与协作包的 `Value` 相同。 */
export type RecordValue = string | number | boolean | null;

/** 一条工作台记录的字段。键可能不存在，与 null 同义。 */
export type RecordFields = Readonly<Record<string, RecordValue | undefined>>;

/** 主干上的一条工作台记录。 */
export interface WorkbenchRecord {
  readonly id: string;
  /** 实体名，例如 `ImageModel` */
  readonly entity: string;
  readonly fields: RecordFields;
}

/** 一条记录里的一处问题。`field` 为 `$record` 时指整条记录。 */
export interface RecordProblem<Field extends string = string> {
  readonly field: Field | '$record';
  readonly message: string;
}

/** 空文本当作没有。只含空白的也算，与协作包判断必填的口径一致。 */
export function isBlank(value: RecordValue | undefined): boolean {
  return value === null || value === undefined || (typeof value === 'string' && value.trim() === '');
}

/** 多行文本拆成列表：一行一项，去掉每行首尾空白，跳过空行。取值不是文本时原样返回，留给校验去拒绝。 */
export function textLines(value: RecordValue | undefined): unknown {
  if (isBlank(value)) return [];
  if (typeof value !== 'string') return value;
  return value
    .split(/\r\n|\r|\n/)
    .map(line => line.trim())
    .filter(line => line !== '');
}

/** 一行里算数字的写法：不带正负号、指数和多余的前导零，小数最多六位。 */
const NUMBER_LINE = /^(?:0|[1-9]\d{0,9})(?:\.\d{1,6})?$/;

/** 多行文本拆成数字列表。写得不像数字的那一行留着文本，校验会拒绝，不会变成 0 或者悄悄丢掉。 */
export function numberLines(value: RecordValue | undefined): unknown {
  const lines = textLines(value);
  if (!Array.isArray(lines)) return lines;
  return lines.map((line: string) => (NUMBER_LINE.test(line) ? Number(line) : line));
}

/** 布尔值在记录里有两种写法：SQLite 系写 0 和 1，PGlite 写 true 和 false。空着算否，其余原样返回，留给校验去拒绝。 */
export function recordFlag(value: RecordValue | undefined): unknown {
  if (isBlank(value)) return false;
  if (value === 0 || value === 1) return value === 1;
  return value;
}
