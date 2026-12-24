/** 样例的共同写法。只含数据，Node 能直接加载 `.ts`。 */
import type { RecordFields } from './record-values.ts';

/**
 * 一条样例。`fields` 就是工作台记录里的字段，写法与浏览器或脚本提交上来的相同。
 * 取值为 undefined 表示记录里没有这个键，`JSON.stringify` 会去掉它。
 */
export interface RecordSample<Field extends string = string> {
  /** 说明，用作用例名 */
  readonly name: string;
  readonly fields: RecordFields;
  /** 不合格的字段；合格时为 null */
  readonly problem: Field | null;
}

/** 在一条合格的记录上改几个字段，得到合格和不合格的样例。 */
export function samplesFrom<Field extends string>(base: RecordFields) {
  return {
    good: (name: string, fields: RecordFields = {}): RecordSample<Field> => ({
      name,
      fields: { ...base, ...fields },
      problem: null
    }),
    bad: (name: string, problem: Field, fields: RecordFields): RecordSample<Field> => ({
      name,
      fields: { ...base, ...fields },
      problem
    })
  };
}

/** 生成多行文本，一行一项。 */
export const lines = (count: number, text: (index: number) => string) =>
  Array.from({ length: count }, (_, i) => text(i)).join('\n');
