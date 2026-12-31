import type { ProductRecordKind } from '@aiao-media/api-contracts';
import { Entity, EntityBase, PropertyType, type UUID } from '@aiao/rx';

export type MediaSyncRecordKind = ProductRecordKind;
/** 写成对象，类型里多一种或少一种都编译不过。 */
const kinds = { draft: true, provider: true, work: true } satisfies Record<ProductRecordKind, true>;
export const MEDIA_SYNC_RECORD_KINDS = Object.keys(kinds) as ProductRecordKind[];

/**
 * 与现有 Supabase media_sync_records 表一一对应的共享同步实体。
 * 用户端的本机同步库另有一份声明（apps/web 的 product-sync-store.ts），表名、字段和唯一索引的列要一样。
 */
@Entity({
  name: 'MediaSyncRecord',
  tableName: 'media_sync_records',
  namespace: 'public',
  displayName: '媒体同步记录',
  properties: [
    { name: 'workspaceId', type: PropertyType.uuid, displayName: '工作区' },
    { name: 'sourceId', type: PropertyType.string, displayName: '来源标识' },
    { name: 'kind', type: PropertyType.enum, enum: MEDIA_SYNC_RECORD_KINDS, displayName: '记录类型' },
    { name: 'payload', type: PropertyType.string, displayName: '公开载荷' },
    { name: 'revision', type: PropertyType.integer, displayName: '修订号' },
    { name: 'deleted', type: PropertyType.boolean, displayName: '已删除' },
    { name: 'baseRevision', type: PropertyType.integer, displayName: '基准修订号' }
  ],
  indexes: [{ name: 'workspace_kind_source', properties: ['workspaceId', 'kind', 'sourceId'], unique: true }]
})
export class MediaSyncRecord extends EntityBase {
  workspaceId!: UUID;
  sourceId!: string;
  kind!: MediaSyncRecordKind;
  payload!: string;
  revision = 1;
  deleted = false;
  baseRevision = 0;
}
