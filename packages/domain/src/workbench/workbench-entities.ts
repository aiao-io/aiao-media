import { ImageModel, ImageModelOption } from './image-model.ts';
import { CapabilityVoice, MediaCapability } from './media-capability.ts';
import { PromptTemplate } from './prompt-template.ts';
import { ProviderConnection } from './provider-connection.ts';

export { CapabilityVoice, ImageModel, ImageModelOption, MediaCapability, PromptTemplate, ProviderConnection };

/**
 * 工作台的数据模式编号，打进管理端产物，运行时与工作台登记的编号比较。
 *
 * @remarks 改了实体的结构就加一，再跑 `pnpm nx run domain:schema-manifest`。登记过的实体只能收紧约束，
 * 或者加可空、非必填、不带默认值的字段；删字段、改取值类型会被拒绝。新增实体不受限制。
 *
 * - 1：提示词模板。
 * - 2：加上供应商连接、图片模型、画幅组合、音视频能力和音色。提示词模板一个字节都没变。
 */
export const WORKBENCH_SCHEMA_VERSION = 2;

/**
 * 工作台实体的唯一声明：注册即进工作台。管理端的工作台副本、数据模式清单和侧栏菜单都从这里派生。
 *
 * @remarks 被引用的排在引用它的前面，清单按这个顺序写。两个导出的名字与模板的 `workbench-entities.ts` 相同，数据模式清单的脚本按名字读取。
 */
export const ENTITIES = [
  PromptTemplate,
  ProviderConnection,
  ImageModel,
  ImageModelOption,
  MediaCapability,
  CapabilityVoice
] as const;
