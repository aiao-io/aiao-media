import { PromptTemplate } from './prompt-template.ts';

export { PromptTemplate };

/**
 * 工作台的数据模式编号，打进管理端产物，运行时与工作台登记的编号比较。
 *
 * @remarks 改了实体的结构就加一，再跑 `pnpm nx run domain:schema-manifest`。登记过的实体只能收紧约束，
 * 删字段、加字段、改取值类型都会被拒绝；能做的是新增实体。
 */
export const WORKBENCH_SCHEMA_VERSION = 1;

/**
 * 工作台实体的唯一声明：注册即进工作台。管理端的工作台副本、数据模式清单和侧栏菜单都从这里派生。
 *
 * @remarks 两个导出的名字与模板的 `workbench-entities.ts` 相同，数据模式清单的脚本按名字读取。
 */
export const ENTITIES = [PromptTemplate] as const;
