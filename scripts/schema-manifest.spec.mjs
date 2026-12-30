import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { defaultPaths, runSchemaManifest, serialize } from './schema-manifest.mjs';

/**
 * 数据模式清单的门禁（MEDIA-US-309 AC13）：实体声明写错、清单没跟着改，两种都要失败并指出问题。
 * 判定规则的完整用例在协作包自己的仓库里，这里只保证接到了本仓库的实体声明上。
 */

/** 临时目录里的清单与指纹表；`run(source)` 用给定的实体声明源码跑一次，不给就用仓库里真的那份。 */
async function withWorkspace(body) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'media-schema-manifest-spec-'));
  const files = { manifest: path.join(dir, 'schema.json'), lock: path.join(dir, 'lock.json') };
  let count = 0;
  const run = async (source, check = false) => {
    if (source === undefined) return runSchemaManifest({ ...files, check });
    const entities = path.join(dir, `declaration-${count++}.ts`);
    await writeFile(entities, source);
    return runSchemaManifest({ ...files, entities, check });
  };
  const read = async () => [await readFile(files.manifest, 'utf8'), await readFile(files.lock, 'utf8')];
  try {
    await body({ run, read, files });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** 一份只有一个实体的声明，写法与 `workbench-entities.ts` 相同。 */
const declaration = (version, properties) => `
import { Entity, EntityBase, PropertyType } from '@aiao/rx';
@Entity({ name: 'Note', namespace: 'media', tableName: 'note', properties: [${properties.join(', ')}] })
class Note extends EntityBase {}
export const ENTITIES = [Note] as const;
export const WORKBENCH_SCHEMA_VERSION = ${version};
`;
const name = `{ name: 'name', type: PropertyType.string }`;
const requiredName = `{ name: 'name', type: PropertyType.string, required: true }`;

test('仓库里的清单由真实的实体声明生成，重跑没有改动，门禁通过', async () => {
  await withWorkspace(async ({ run, read }) => {
    const first = await run();
    assert.deepEqual([first.ok, first.appended], [true, true], first.lines.join('\n'));
    const written = await read();
    assert.deepEqual(JSON.parse(written[0]), JSON.parse(await readFile(defaultPaths.manifest, 'utf8')));
    assert.deepEqual((await run()).wrote, []);
    assert.deepEqual(await run(undefined, true), { ok: true, lines: [], wrote: [] });
    assert.deepEqual(await read(), written);
  });
});

// 装过的库里登记着编号 1。提示词模板在那之后有任何变化，升级就不只是「多了几个实体」
test('提示词模板和编号 1 登记时完全一样', async () => {
  const entity = path.join(path.dirname(defaultPaths.entities), 'prompt-template.ts');
  await withWorkspace(async ({ run, read }) => {
    const first = await run(`
export { PromptTemplate } from ${JSON.stringify(entity)};
import { PromptTemplate } from ${JSON.stringify(entity)};
export const ENTITIES = [PromptTemplate] as const;
export const WORKBENCH_SCHEMA_VERSION = 1;
`);
    assert.equal(first.ok, true, first.lines.join('\n'));
    const [manifest, lock] = (await read()).map(text => JSON.parse(text));
    const registered = JSON.parse(await readFile(defaultPaths.lock, 'utf8')).versions;
    // 指纹按整份清单算，显示名、约束和选项变了都对不上
    assert.deepEqual(lock.versions[0], registered[0]);
    assert.equal(registered[0].fingerprint, 'sha256:5e973096fa7986aef153a12769645276d69273e3f712eebfaccc19207e3c8036');
    const current = JSON.parse(await readFile(defaultPaths.manifest, 'utf8'));
    assert.deepEqual(current.entities[0], manifest.entities[0]);
  });
});

test('实体声明写错时，生成和门禁都失败，并指出哪个实体的哪个字段', async () => {
  await withWorkspace(async ({ run, read }) => {
    assert.equal((await run(declaration(1, [name]))).ok, true);
    const before = await read();
    const wrong = [
      // 工作台放不下数组和 JSON
      [declaration(1, [name, `{ name: 'tags', type: PropertyType.stringArray }`]), /"media\/Note" field "tags"/],
      [declaration(2, [name, `{ name: 'extra', type: PropertyType.json }`]), /"media\/Note" field "extra"/],
      // 登记过的实体不能加不可空或必填的字段、不能改取值类型
      [declaration(2, [name, `{ name: 'extra', type: PropertyType.string }`]), /media\/Note\.extra: field added/],
      [
        declaration(2, [name, `{ name: 'extra', type: PropertyType.string, nullable: true, required: true }`]),
        /media\/Note\.extra: field added/
      ],
      // 默认值只有注册清单里有，生成的清单里看不出
      [
        declaration(2, [name, `{ name: 'extra', type: PropertyType.string, nullable: true, default: 'x' }`]),
        /media\/Note\.extra: a field added to an existing entity/
      ],
      [declaration(2, [`{ name: 'name', type: PropertyType.integer }`]), /media\/Note\.name: value type changed/]
    ];
    for (const [source, expected] of wrong)
      for (const check of [false, true]) {
        const result = await run(source, check);
        assert.equal(result.ok, false);
        assert.match(result.lines.join('\n'), expected);
        assert.deepEqual(result.wrote, []);
      }
    assert.deepEqual(await read(), before);
  });
});

test('清单没跟着实体声明改时门禁失败；编号没提高时也不能重新生成', async () => {
  await withWorkspace(async ({ run, read, files }) => {
    assert.equal((await run(declaration(1, [name]))).ok, true);
    const before = await read();

    // 收紧约束而没提高编号
    for (const check of [false, true]) {
      const result = await run(declaration(1, [requiredName]), check);
      assert.equal(result.ok, false);
      assert.match(result.lines.join('\n'), /content changed but the schema version was not raised/);
    }
    // 提高了编号，还没重新生成
    const stale = await run(declaration(2, [requiredName]), true);
    assert.equal(stale.ok, false);
    assert.match(stale.lines.join('\n'), /schemaVersion/);
    assert.deepEqual(await read(), before);
    // 重新生成后通过，指纹表只追加
    const raised = await run(declaration(2, [requiredName]));
    assert.deepEqual([raised.ok, raised.appended], [true, true], raised.lines.join('\n'));
    assert.deepEqual(await run(declaration(2, [requiredName]), true), { ok: true, lines: [], wrote: [] });
    const [previous, next] = [before[1], (await read())[1]].map(text => JSON.parse(text).versions);
    assert.deepEqual(next.slice(0, 1), previous);
    assert.equal(next.length, 2);

    // 手改清单
    const edited = JSON.parse(await readFile(files.manifest, 'utf8'));
    edited.entities[0].fields.find(field => field.field === 'name').required = false;
    await writeFile(files.manifest, serialize(edited));
    const drift = await run(declaration(2, [requiredName]), true);
    assert.equal(drift.ok, false);
    assert.match(drift.lines.join('\n'), /media\/Note\.name\.required: expected true, found false/);
  });
});

// 打开过旧版的浏览器由协作包补上可空的新列（`teamDatabaseOptions()` 带的迁移），所以这种字段可以加
test('已经登记的实体加可空、非必填的字段：提高编号后可以生成，没提高时拒绝', async () => {
  await withWorkspace(async ({ run, read }) => {
    assert.equal((await run(declaration(1, [name]))).ok, true);
    const before = await read();
    const optional = `{ name: 'remark', type: PropertyType.string, nullable: true }`;
    for (const check of [false, true]) {
      const result = await run(declaration(1, [name, optional]), check);
      assert.equal(result.ok, false);
      assert.match(result.lines.join('\n'), /content changed but the schema version was not raised/);
    }
    assert.deepEqual(await read(), before);

    const raised = await run(declaration(2, [name, optional]));
    assert.deepEqual([raised.ok, raised.appended], [true, true], raised.lines.join('\n'));
    assert.deepEqual(await run(declaration(2, [name, optional]), true), { ok: true, lines: [], wrote: [] });
    const [previous, next] = [before[1], (await read())[1]].map(text => JSON.parse(text).versions);
    assert.deepEqual(next.slice(0, 1), previous);
    assert.equal(next.length, 2);
  });
});

test('指纹表丢了时不重新登记', async () => {
  await withWorkspace(async ({ run, files }) => {
    assert.equal((await run(declaration(1, [name]))).ok, true);
    await rm(files.lock);
    for (const check of [false, true]) {
      const result = await run(declaration(1, [name]), check);
      assert.equal(result.ok, false);
      assert.match(result.lines.join('\n'), /lock\.json is missing/);
    }
  });
});
