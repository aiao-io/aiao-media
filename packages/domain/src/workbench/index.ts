/**
 * 工作台内容的规则：取值范围、与公开目录的对应关系、记录检查。
 *
 * 实体在 `@aiao-media/domain/workbench/entities`，单独一个入口：它用了装饰器，Node 不能直接加载，
 * 命令服务也用不到。包的主入口不导出这里的任何东西，接口和用户端的产物因此不带工作台的代码。
 */
export * from './capability-checks.ts';
export * from './capability-fields.ts';
export * from './platform-catalog.ts';
export * from './platform-records.ts';
export * from './public-template.ts';
export * from './record-checks.ts';
export * from './record-values.ts';
export * from './template-fields.ts';
