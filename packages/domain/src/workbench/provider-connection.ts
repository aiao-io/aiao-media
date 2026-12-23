import { Entity, EntityBase, PropertyType, RelationKind } from '@aiao/rx';
import { CONNECTION_FIELD_LABELS as labels } from './capability-fields.ts';

/**
 * 供应商连接（命名空间 `media`）：图片模型和音视频能力经它找到供应商的地址和密钥。
 *
 * @remarks 地址和密钥不在这里：它们存在数据库的私有表里，按这条记录的标识绑定，由管理员在密钥页填写。
 */
@Entity({
  name: 'ProviderConnection',
  namespace: 'media',
  tableName: 'provider_connection',
  displayName: '供应商连接',
  properties: [
    { name: 'name', type: PropertyType.string, required: true, searchable: true, displayName: labels.name },
    { name: 'key', type: PropertyType.string, unique: true, required: true, searchable: true, displayName: labels.key },
    {
      name: 'note',
      type: PropertyType.string,
      format: { kind: 'multilineText' },
      displayName: labels.note,
      nullable: true
    }
  ],
  relations: [
    {
      name: 'imageModels',
      displayName: '图片模型',
      kind: RelationKind.ONE_TO_MANY,
      mappedNamespace: 'media',
      mappedEntity: 'ImageModel',
      mappedProperty: 'connection'
    },
    {
      name: 'capabilities',
      displayName: '音视频能力',
      kind: RelationKind.ONE_TO_MANY,
      mappedNamespace: 'media',
      mappedEntity: 'MediaCapability',
      mappedProperty: 'connection'
    }
  ]
})
export class ProviderConnection extends EntityBase {
  name!: string;
  key!: string;
  note?: string | null;
}
