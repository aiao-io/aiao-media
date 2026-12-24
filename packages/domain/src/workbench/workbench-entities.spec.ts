import { GEMINI_ASPECT_RATIOS, MEDIA_CAPABILITY_OPERATIONS } from '@aiao-media/api-contracts';
import {
  AiaoRx,
  EntityBase,
  PropertyType,
  RelationKind,
  SyncType,
  getEntityMetadata,
  type EntityPropertyMetadata,
  type EntityType
} from '@aiao/rx';
import { AiaoRxAdapterPGlite } from '@aiao/rx-adapter-pglite';
import { build } from 'esbuild';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { firstValueFrom } from 'rxjs';
import { describe, expect, it } from 'vitest';
import {
  CAPABILITY_FIELD_LABELS,
  CONNECTION_FIELD_LABELS,
  IMAGE_MODEL_FIELD_LABELS,
  IMAGE_OPTION_FIELD_LABELS,
  VOICE_FIELD_LABELS
} from './capability-fields.js';
import { TEMPLATE_FIELD_LABELS } from './template-fields.js';
import {
  CapabilityVoice,
  ENTITIES,
  ImageModel,
  ImageModelOption,
  MediaCapability,
  PromptTemplate,
  ProviderConnection,
  WORKBENCH_SCHEMA_VERSION
} from './workbench-entities.js';

const property = (name: string, entity: EntityType = PromptTemplate): EntityPropertyMetadata => {
  const found = getEntityMetadata(entity).propertyMap.get(name);
  if (!found) throw new Error(`没有字段：${name}`);
  return found;
};
/** 实体自己声明的字段，去掉主键和修改时间这些每个实体都有的。 */
const ownFields = (entity: EntityType) => {
  const shared = new Set(getEntityMetadata(EntityBase)?.properties.map(item => item.name));
  return getEntityMetadata(entity).properties.filter(item => !shared.has(item.name));
};

const choices = (name: string, entity: EntityType) => {
  const found = property(name, entity);
  return found.type === PropertyType.enum ? found.enum : undefined;
};

/** 计划 5.7 的表，字段名和顺序照抄；关联写关联名。 */
const planned: [string, EntityType, Readonly<Record<string, string>>, string][] = [
  [
    'media/PromptTemplate',
    PromptTemplate,
    TEMPLATE_FIELD_LABELS,
    'name key prompt purpose style tags image alt author source rights needsReference referenceModel featuredRank visibility note'
  ],
  ['media/ProviderConnection', ProviderConnection, CONNECTION_FIELD_LABELS, 'name key note'],
  [
    'media/ImageModel',
    ImageModel,
    IMAGE_MODEL_FIELD_LABELS,
    'name key connection upstreamModel preset protocol credits sizes qualities complexities thinkingLevels counts supportsImageEditing visibility position note'
  ],
  [
    'media/ImageModelOption',
    ImageModelOption,
    IMAGE_OPTION_FIELD_LABELS,
    'model aspectRatio resolution outputSize position'
  ],
  [
    'media/MediaCapability',
    MediaCapability,
    CAPABILITY_FIELD_LABELS,
    'name modelKey operation connection protocol upstreamModel path credits maxBytes maxDurationMs languages speeds durationsSeconds ratios resolutions instrumental visibility position note'
  ],
  ['media/CapabilityVoice', CapabilityVoice, VOICE_FIELD_LABELS, 'capability name voiceKey position']
];

describe('工作台实体', () => {
  it('命名空间都是 media，被引用的排在前面，提示词模板仍是第一个', () => {
    expect(ENTITIES.map(entity => getEntityMetadata(entity)).map(item => `${item.namespace}/${item.name}`)).toEqual(
      planned.map(([name]) => name)
    );
    expect(WORKBENCH_SCHEMA_VERSION).toBe(2);
  });

  it.each(planned)('%s 的字段、顺序和显示名与计划一致', (_name, entity, labels, fields) => {
    expect(Object.keys(labels)).toEqual(fields.split(' '));
    const single = [...getEntityMetadata(entity).relationMap.values()].filter(
      relation => relation.kind === RelationKind.MANY_TO_ONE
    );
    const relations = new Set<string>(single.map(relation => relation.name));
    const declared = ownFields(entity);
    expect(declared.map(item => item.name)).toEqual(fields.split(' ').filter(name => !relations.has(name)));
    for (const item of [...declared, ...single]) expect(item.displayName, item.name).toBe(labels[item.name]);
  });

  it('单值关联指向计划里的实体；删连接会被拦下，删模型或能力时子记录一起删', () => {
    const single = planned.flatMap(([, entity]) =>
      [...getEntityMetadata(entity).relationMap.values()]
        .filter(relation => relation.kind === RelationKind.MANY_TO_ONE)
        .map(relation => [
          `${getEntityMetadata(entity).name}.${relation.name}`,
          relation.mappedEntity,
          relation.onDelete,
          relation.nullable ?? false
        ])
    );
    expect(single).toEqual([
      ['ImageModel.connection', 'ProviderConnection', 'RESTRICT', true],
      ['ImageModelOption.model', 'ImageModel', 'CASCADE', false],
      ['MediaCapability.connection', 'ProviderConnection', 'RESTRICT', true],
      ['CapabilityVoice.capability', 'MediaCapability', 'CASCADE', false]
    ]);
  });

  it('没填完也能存成草稿：必填的只有认得出这条记录要用的字段', () => {
    const rules = (entity: EntityType) => ({
      required: ownFields(entity)
        .filter(item => item.required)
        .map(item => item.name),
      mandatory: ownFields(entity)
        .filter(item => !item.nullable)
        .map(item => item.name)
    });
    const required = (fields: string[]) => ({ required: fields, mandatory: fields });
    expect(rules(ProviderConnection)).toEqual(required(['name', 'key']));
    expect(rules(ImageModel)).toEqual(required(['name', 'key', 'visibility']));
    expect(rules(ImageModelOption)).toEqual(required(['aspectRatio', 'resolution', 'outputSize']));
    expect(rules(MediaCapability)).toEqual(required(['name', 'modelKey', 'operation', 'visibility']));
    expect(rules(CapabilityVoice)).toEqual(required(['name', 'voiceKey']));
  });

  it('枚举的取值与接口的契约相同', () => {
    expect(choices('protocol', ImageModel)).toEqual(['openai', 'minimax', 'gemini']);
    expect(choices('preset', ImageModel)).toEqual(['official']);
    expect(choices('aspectRatio', ImageModelOption)).toEqual(GEMINI_ASPECT_RATIOS);
    expect(choices('resolution', ImageModelOption)).toEqual(['512', '1K', '2K', '4K']);
    expect(choices('operation', MediaCapability)).toEqual(MEDIA_CAPABILITY_OPERATIONS);
    expect(choices('protocol', MediaCapability)).toEqual(['openai', 'minimax']);
    expect(choices('instrumental', MediaCapability)).toEqual(['both', 'yes', 'no']);
    for (const entity of [ImageModel, MediaCapability])
      expect(property('visibility', entity)).toMatchObject({ enum: ['internal', 'public'], default: 'internal' });
    // 每个选项都要有中文显示名
    for (const [, entity] of planned)
      for (const item of ownFields(entity))
        if (item.type === PropertyType.enum) expect(Object.keys(item.options ?? {}), item.name).toEqual(item.enum);
  });

  // 官方预设自己写着支不支持参考图，存下的「否」会盖过它，所以没填要和「否」分得开
  it('参考图支持没有默认值', () => {
    expect(property('supportsImageEditing', ImageModel).default).toBeUndefined();
  });

  // 本机库逐条重放提交，唯一索引会让互换标识的那次合并谁也拉不下来；重复由发布函数在合并时拒绝
  it('业务字段都不声明唯一', () => {
    for (const entity of ENTITIES)
      expect(
        ownFields(entity)
          .filter(item => item.unique)
          .map(item => `${entity.name}.${item.name}`)
      ).toEqual([]);
  });

  it('提示词模板只有标题、标识和可见范围必填，可见范围默认内部', () => {
    const fields = Object.keys(TEMPLATE_FIELD_LABELS);
    expect(fields.filter(name => property(name).required)).toEqual(['name', 'key', 'visibility']);
    expect(fields.filter(name => !property(name).nullable)).toEqual(['name', 'key', 'visibility']);
    expect(property('visibility')).toMatchObject({ enum: ['internal', 'public'], default: 'internal' });
  });

  it('没填完的草稿能存进本机库；还有能力在用的连接删不掉，删能力时音色一起删', { timeout: 30_000 }, async () => {
    const rx = new AiaoRx({
      dbName: 'domain-workbench',
      context: { userId: 'tester' },
      entities: [...ENTITIES],
      sync: { type: SyncType.None, local: { adapter: 'pglite' } }
    });
    rx.adapter('pglite', async db => new AiaoRxAdapterPGlite(db, { store: 'memory' }));
    await rx.connect('pglite');
    try {
      const draft = new PromptTemplate();
      draft.name = '还没想好';
      draft.key = 'new-idea';
      await draft.save();
      const everything = { where: { combinator: 'and' as const, rules: [] } };
      const [saved] = await firstValueFrom(PromptTemplate.findAll(everything));
      expect(saved).toMatchObject({ key: 'new-idea', visibility: 'internal', needsReference: false, prompt: null });

      const model = new ImageModel();
      model.name = '还没定型号';
      model.key = 'new-model';
      await model.save();
      expect((await firstValueFrom(ImageModel.findAll(everything)))[0]).toMatchObject({
        visibility: 'internal',
        connectionId: null,
        protocol: null,
        supportsImageEditing: null
      });

      const connection = new ProviderConnection();
      connection.name = '主力供应商';
      connection.key = 'main';
      await connection.save();
      const capability = new MediaCapability();
      capability.name = '文字转语音';
      capability.modelKey = 'tts';
      capability.operation = 'text-to-speech';
      capability.connectionId = connection.id;
      await capability.save();
      const voice = new CapabilityVoice();
      voice.name = '青涩青年';
      voice.voiceKey = 'male-qn-qingse';
      voice.capabilityId = capability.id;
      await voice.save();
      await expect(connection.remove()).rejects.toThrow();
      await capability.remove();
      expect(await firstValueFrom(CapabilityVoice.findAll(everything))).toEqual([]);
      await connection.remove();
      expect(await firstValueFrom(ProviderConnection.findAll(everything))).toEqual([]);
    } finally {
      await rx.disconnect('pglite');
    }
  });
});

describe('包的入口', () => {
  /** 打包一个入口，返回打进去的源文件（相对本包）。 */
  const inputsOf = async (entry: string) => {
    const result = await build({
      entryPoints: [new URL(`../${entry}`, import.meta.url).pathname],
      bundle: true,
      write: false,
      metafile: true,
      format: 'esm',
      platform: 'node',
      packages: 'external',
      logLevel: 'silent'
    });
    return Object.keys(result.metafile.inputs);
  };

  it('主入口不带工作台的代码', async () => {
    const inputs = await inputsOf('index.ts');
    expect(inputs.some(file => file.includes('media-config'))).toBe(true);
    expect(inputs.filter(file => file.includes('/workbench/'))).toEqual([]);
  });

  it('规则的入口不带实体', async () => {
    const inputs = await inputsOf('workbench/index.ts');
    expect(inputs.some(file => file.includes('record-checks'))).toBe(true);
    expect(
      inputs.filter(file =>
        /\/workbench\/(prompt-template|provider-connection|image-model|media-capability|workbench-entities|record-sample|(.*-)?samples)\./.test(
          file
        )
      )
    ).toEqual([]);
  });

  it.each([
    'workbench/index.ts',
    'workbench/samples.ts',
    'workbench/capability-samples.ts',
    'workbench/template-samples.ts'
  ])('Node 不经打包就能加载 %s', async entry => {
    const url = new URL(`../${entry}`, import.meta.url).href;
    const { stdout } = await promisify(execFile)(process.execPath, [
      '--input-type=module',
      '--eval',
      `process.stdout.write(String(Object.keys(await import(${JSON.stringify(url)})).length))`
    ]);
    expect(Number(stdout)).toBeGreaterThan(0);
  });
});
