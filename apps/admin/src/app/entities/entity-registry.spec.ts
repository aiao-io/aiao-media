import { Entity, EntityBase, PropertyType } from '@aiao/rx';
import { describe, expect, it } from 'vitest';
import { findWorkbenchEntity, visibleEntityEntries } from './entity-registry';
import { ENTITIES } from './workbench-entities';

@Entity({
  name: 'HiddenThing',
  namespace: 'secret',
  tableName: 'hidden_thing',
  displayName: '隐藏实体',
  properties: [{ name: 'title', type: PropertyType.string }]
})
class HiddenThing extends EntityBase {
  title!: string;
}

describe('entity-registry', () => {
  it('只给出工作台命名空间内、有自己一页的实体，按登记的先后：先连接，再是用它的模型和能力', () => {
    expect(visibleEntityEntries([...ENTITIES, HiddenThing])).toEqual([
      { namespace: 'media', name: 'PromptTemplate', displayName: '提示词模板' },
      { namespace: 'media', name: 'ProviderConnection', displayName: '供应商连接' },
      { namespace: 'media', name: 'ImageModel', displayName: '图片模型' },
      { namespace: 'media', name: 'MediaCapability', displayName: '音视频能力' }
    ]);
  });

  it('画幅组合和音色在上级里编辑，不单独列出；从变更记录点过来的地址照样打得开', () => {
    for (const name of ['ImageModelOption', 'CapabilityVoice'])
      expect(findWorkbenchEntity(ENTITIES, 'media', name), name).not.toBeNull();
  });

  it('findWorkbenchEntity 命中可见实体，未注册实体返回 null', () => {
    expect(findWorkbenchEntity(ENTITIES, 'media', 'PromptTemplate')).toBe(ENTITIES[0]);
    expect(findWorkbenchEntity(ENTITIES, 'media', 'Nope')).toBeNull();
  });

  it('findWorkbenchEntity 对非工作台命名空间的实体返回 null', () => {
    expect(findWorkbenchEntity([HiddenThing], 'secret', 'HiddenThing')).toBeNull();
  });

  it('替换可见命名空间后，导航和实体路由查找使用同一份配置', () => {
    const entities = [...ENTITIES, HiddenThing];
    const namespaces = ['secret'];
    expect(visibleEntityEntries(entities, namespaces)).toEqual([
      { namespace: 'secret', name: 'HiddenThing', displayName: '隐藏实体' }
    ]);
    expect(findWorkbenchEntity(entities, 'secret', 'HiddenThing', namespaces)).toBe(HiddenThing);
    expect(findWorkbenchEntity(entities, 'media', 'PromptTemplate', namespaces)).toBeNull();
  });
});
