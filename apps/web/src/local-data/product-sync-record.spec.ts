import { MediaSyncRecord } from '@aiao-media/domain';
import { getEntityMetadata, type EntityType } from '@aiao/rx';
import { expect, it } from 'vitest';
import { models } from './product-sync-store';

/** 两边连的是同一张远端表，这几样不一样就对不上；索引名和字段类型只影响各自的本机库，不比。 */
function shape(entity: EntityType) {
  const { namespace, name, tableName, properties, indexes } = getEntityMetadata(entity);
  return {
    namespace,
    name,
    tableName,
    fields: properties.map(property => property.name).sort(),
    unique: (indexes ?? []).filter(index => index.unique).map(index => index.properties)
  };
}

it('用户端本机同步库的记录和 domain 的同步实体：表名、字段、唯一索引的列一样', () => {
  const local = shape(models().Record);
  expect(local).toEqual(shape(MediaSyncRecord));
  expect(local.tableName).toBe('media_sync_records');
  expect(local.unique).toEqual([['workspaceId', 'kind', 'sourceId']]);
});
