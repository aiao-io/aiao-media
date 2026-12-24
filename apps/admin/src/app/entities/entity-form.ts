import { isBlank, type RecordProblem, type RecordValue } from '@aiao-media/domain/workbench';
import type { ImageModel, PromptTemplate, ProviderConnection } from '@aiao-media/domain/workbench/entities';
import type { EntityFormData, FormFieldConfig, FormFieldValidationError } from '@aiao/rx-model/headless';

/** 用 `key` 标识一条记录的实体。 */
export type KeyedEntity = typeof PromptTemplate | typeof ProviderConnection | typeof ImageModel;

/** 表单现在的情形，填的内容之外还要知道的。 */
export interface EntityFormContext {
  /** 已经有子记录的页签，写成 `命名空间:实体` */
  readonly usedTabs: readonly string[];
  /** 只看不改 */
  readonly view?: boolean;
  /** 在还没保存的记录里新建：存在那条记录名下，等它一起保存，现在还不能有自己的子记录 */
  readonly nested?: boolean;
}

/**
 * 一个实体的表单：说明、选项和边填边查。字段本身仍以实体声明为准，这里只补声明里放不下的。
 *
 * @remarks 用不到的字段空着时不显示，填过的一直显示到清空为止，说明里写清楚会怎样，不悄悄丢掉。
 */
export interface EntityForm {
  /** 换上说明和选项的字段，一个不少 */
  fields(fields: readonly FormFieldConfig[], data: EntityFormData, context: EntityFormContext): FormFieldConfig[];
  /** 要显示的问题，与送审、发布时用的是同一套检查 */
  errors(data: EntityFormData): FormFieldValidationError[];
  /** `key` 不能和别的记录相同的实体。实体上不声明唯一，合并时才拒绝，所以表单先提醒 */
  readonly keyed?: KeyedEntity;
  /** 现在选的协议或能力类型用不到的字段 */
  unused?(data: EntityFormData): readonly string[];
  /** 空文本之外，也算没填的取值 */
  readonly blank?: Readonly<Record<string, unknown>>;
  /** 现在用不到的子记录页签，写成 `命名空间:实体` */
  unusedTabs?(data: EntityFormData): readonly string[];
  /** 表单自己多出来的字段，按记录里的值填上 */
  derived?(data: EntityFormData): Readonly<Record<string, unknown>>;
  /** 反过来：改了表单自己多出来的字段，真正的字段跟着改成什么 */
  stored?(field: string, value: unknown): Readonly<Record<string, unknown>>;
}

/** 这个字段有没有填过。 */
export function isFilled({ blank }: EntityForm, data: EntityFormData, field: string): boolean {
  const value: unknown = data[field];
  return !isBlank(value as RecordValue) && blank?.[field] !== value;
}

/** 按显示名表的顺序排字段，表里没有的（标识、时间）留在后面；关联在表单里叫 `<关联名>Id`。 */
export function orderFields(
  fields: readonly FormFieldConfig[],
  labels: Readonly<Record<string, string>>
): readonly FormFieldConfig[] {
  const order = Object.keys(labels);
  const place = ({ field }: FormFieldConfig) => {
    const index = order.findIndex(name => name === field || `${name}Id` === field);
    return index < 0 ? order.length : index;
  };
  return [...fields].sort((a, b) => place(a) - place(b));
}

/**
 * 记录检查的问题换成表单上的提示。必填的空着时不提，保存时表单自己会说；
 * 整条记录的问题没有对应的字段，显示在 `whole` 旁边。
 */
export function formErrors(
  problems: readonly RecordProblem[],
  data: EntityFormData,
  { required, whole }: { readonly required: readonly string[]; readonly whole: string }
): FormFieldValidationError[] {
  return problems
    .filter(({ field }) => !(required.includes(field) && isBlank(data[field] as RecordValue)))
    .map(({ field, message }) => ({ field: field === '$record' ? whole : field, message }));
}
