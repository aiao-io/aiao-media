import type { CollaborationLabels } from '@rx-admin-template/collaboration';
import { visibleEntityEntries } from './entity-registry';
import { ENTITIES } from './workbench-entities';

const entityLabels = new Map(visibleEntityEntries(ENTITIES).map(entry => [entry.name, entry.displayName]));

/**
 * 传给协作界面的实体与字段标签：协作包不认识任何具体实体，标签由应用提供。
 * 实体与字段都取声明里的显示名，不另写一份。
 */
export const collaborationLabels: CollaborationLabels = {
  entity: entity => entityLabels.get(entity) ?? entity,
  field: (_entity, _field, declared) => declared
};
