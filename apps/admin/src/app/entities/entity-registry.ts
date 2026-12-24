import { getEntityMetadata, type EntityType } from '@aiao/rx';
import { appConfig } from '../app-config';

/**
 * 工作台实体可见性：导航与「声明可见」从同一份元数据派生（US-526 AC#1）。
 *
 * @remarks 不另建菜单配置表——AiaoRx 实例注册的实体就是单一真相源，
 * 命名空间不在 {@link WORKBENCH_NAMESPACES} 内的实体即使注册了也不给出导航入口。
 */

/** 只在上级记录里编辑的实体：画幅组合在图片模型的详情里，音色在音视频能力的详情里。 */
const EMBEDDED: readonly string[] = ['media/ImageModelOption', 'media/CapabilityVoice'];

/** 工作台可见的实体命名空间。 */
export const WORKBENCH_NAMESPACES = appConfig.visibleNamespaces;

/** 导航条目：一个可见实体。 */
export interface WorkbenchEntityEntry {
  namespace: string;
  name: string;
  displayName: string;
}

/**
 * 从实体注册表派生可见实体的导航条目，按登记的先后：被引用的登记在前，正好是填写的先后。
 *
 * @remarks 只在上级里编辑的实体不列出来。它们的地址照样打得开（{@link findWorkbenchEntity}），变更记录和搜索会链接过去。
 */
export function visibleEntityEntries(
  entities: readonly EntityType[],
  namespaces: readonly string[] = WORKBENCH_NAMESPACES
): WorkbenchEntityEntry[] {
  return entities
    .map(cls => getEntityMetadata(cls))
    .filter(meta => namespaces.includes(meta.namespace) && !EMBEDDED.includes(`${meta.namespace}/${meta.name}`))
    .map(meta => ({ namespace: meta.namespace, name: meta.name, displayName: meta.displayName ?? meta.name }));
}

/** 在工作台可见实体里按命名空间与名称查找；不可见或不存在返回 `null`。 */
export function findWorkbenchEntity(
  entities: readonly EntityType[],
  namespace: string,
  name: string,
  namespaces: readonly string[] = WORKBENCH_NAMESPACES
): EntityType | null {
  const found = entities.find(cls => {
    const meta = getEntityMetadata(cls);
    return meta.namespace === namespace && meta.name === name;
  });
  if (found === undefined) return null;
  const meta = getEntityMetadata(found);
  return namespaces.includes(meta.namespace) ? found : null;
}
