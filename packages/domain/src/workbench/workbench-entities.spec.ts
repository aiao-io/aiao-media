import { AiaoRx, SyncType, getEntityMetadata, type EntityPropertyMetadata } from '@aiao/rx';
import { AiaoRxAdapterPGlite } from '@aiao/rx-adapter-pglite';
import { build } from 'esbuild';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { firstValueFrom } from 'rxjs';
import { describe, expect, it } from 'vitest';
import { TEMPLATE_FIELD_LABELS } from './template-fields.js';
import { ENTITIES, PromptTemplate } from './workbench-entities.js';

const property = (name: string): EntityPropertyMetadata => {
  const found = getEntityMetadata(PromptTemplate).propertyMap.get(name);
  if (!found) throw new Error(`没有字段：${name}`);
  return found;
};

describe('工作台实体', () => {
  it('命名空间都是 media，字段、顺序和显示名与计划一致', () => {
    expect(ENTITIES.map(entity => getEntityMetadata(entity)).map(item => `${item.namespace}/${item.name}`)).toEqual([
      'media/PromptTemplate'
    ]);
    const declared = getEntityMetadata(PromptTemplate).properties.filter(item => item.name in TEMPLATE_FIELD_LABELS);
    expect(Object.fromEntries(declared.map(item => [item.name, item.displayName]))).toEqual(TEMPLATE_FIELD_LABELS);
    expect(declared.map(item => item.name)).toEqual(Object.keys(TEMPLATE_FIELD_LABELS));
  });

  it('只有标题、标识和可见范围必填，标识唯一，可见范围默认内部', () => {
    const fields = Object.keys(TEMPLATE_FIELD_LABELS);
    expect(fields.filter(name => property(name).required)).toEqual(['name', 'key', 'visibility']);
    expect(fields.filter(name => !property(name).nullable)).toEqual(['name', 'key', 'visibility']);
    expect(fields.filter(name => property(name).unique)).toEqual(['key']);
    expect(property('visibility')).toMatchObject({ enum: ['internal', 'public'], default: 'internal' });
  });

  it('没填完的草稿能存进本机库，默认是内部、不需要参考图', { timeout: 30_000 }, async () => {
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
      const [saved] = await firstValueFrom(PromptTemplate.findAll({ where: { combinator: 'and', rules: [] } }));
      expect(saved).toMatchObject({ key: 'new-idea', visibility: 'internal', needsReference: false, prompt: null });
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
      inputs.filter(file => /\/workbench\/(prompt-template|workbench-entities|template-samples)/.test(file))
    ).toEqual([]);
  });

  it.each(['workbench/index.ts', 'workbench/template-samples.ts'])('Node 不经打包就能加载 %s', async entry => {
    const url = new URL(`../${entry}`, import.meta.url).href;
    const { stdout } = await promisify(execFile)(process.execPath, [
      '--input-type=module',
      '--eval',
      `process.stdout.write(String(Object.keys(await import(${JSON.stringify(url)})).length))`
    ]);
    expect(Number(stdout)).toBeGreaterThan(0);
  });
});
