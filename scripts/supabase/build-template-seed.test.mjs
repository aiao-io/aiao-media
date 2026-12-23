import { PGlite } from '@electric-sql/pglite';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { validatePublishedTemplate } from '../../packages/api-contracts/src/contracts/product-data.mjs';
import { starterTemplates } from '../../packages/api-contracts/src/starter-templates.ts';
import { buildTemplateSeed, localTemplateSeed, writeTemplateSeed } from './build-template-seed.mjs';

const migrations = resolve(import.meta.dirname, '../../infra/supabase/migrations');
/** 取迁移里的一段原文；锚点变了直接失败，测试库的表结构始终是正式的那一份。 */
async function migrationPart(name, from, to) {
  const sql = await readFile(join(migrations, name), 'utf8');
  const start = sql.indexOf(from);
  const end = sql.indexOf(to, start);
  assert.ok(start >= 0 && end > start, `${name}: ${from}`);
  return sql.slice(start, end);
}
async function contentProject(t, { workbench = true } = {}) {
  const db = await PGlite.create();
  t.after(() => db.close());
  await db.exec('CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role; CREATE SCHEMA media_private;');
  await db.exec(
    await migrationPart(
      '005-product-content.sql',
      'CREATE TABLE IF NOT EXISTS public.media_content_drafts',
      'CREATE OR REPLACE FUNCTION public.media_admin_content'
    )
  );
  if (workbench)
    await db.exec(
      await migrationPart(
        '034-workbench-foundation.sql',
        'CREATE TABLE IF NOT EXISTS media_private.workbench',
        '-- 上过线的内容各存修订号和摘要'
      )
    );
  return db;
}
/** 种子自带 BEGIN / COMMIT；失败时丢弃它打开的事务。 */
async function run(db, sql = buildTemplateSeed()) {
  try {
    return await db.exec(sql);
  } catch (error) {
    await db.exec('ROLLBACK');
    throw error;
  }
}
const rows = async (db, table) =>
  (await db.query(`SELECT * FROM public.${table} WHERE kind = 'template' ORDER BY key`)).rows;
const ids = starterTemplates.map(template => template.id).sort();
const activate = db =>
  db.exec(`INSERT INTO media_private.workbench(team_id, app_id, name, bootstrap_key, initial_admin_id, environment, schema_version, manifest)
    VALUES ('aiao-media', 'media', '测试', 'bootstrap-key-000001', '00000000-0000-4000-8000-000000000001', 'local', 1, '{}')`);

test('空目录写入全部首批模板，匿名访客读到的每条都能通过公开目录校验', async t => {
  const db = await contentProject(t);
  const results = await run(db);
  await db.exec('SET ROLE anon');
  const published = await rows(db, 'media_public_content');
  await db.exec('RESET ROLE');

  assert.deepEqual(
    published.map(row => row.key),
    ids
  );
  assert.ok(published.every(row => row.revision === 1));
  for (const template of starterTemplates) {
    const { payload } = published.find(row => row.key === template.id);
    assert.deepEqual(payload, template);
    assert.deepEqual(validatePublishedTemplate(payload), template);
  }
  assert.deepEqual(
    (await rows(db, 'media_content_drafts')).map(row => row.key),
    ids
  );
  // 最后一条查询列出线上目录，执行的人据此核对。
  assert.equal(results.at(-1).rows.length, starterTemplates.length);
});

test('重复执行不改任何一行', async t => {
  const db = await contentProject(t);
  await run(db);
  const drafts = await rows(db, 'media_content_drafts');
  const published = await rows(db, 'media_public_content');
  await run(db);
  assert.deepEqual(await rows(db, 'media_content_drafts'), drafts);
  assert.deepEqual(await rows(db, 'media_public_content'), published);
});

test('保留后台改过的、撤下的、只存了草稿的和自己新建的模板', async t => {
  const db = await contentProject(t);
  const [edited, withdrawn, draftOnly] = starterTemplates;
  await run(db, buildTemplateSeed([edited, withdrawn]));
  await db.query(
    `UPDATE public.media_content_drafts SET revision = 4, payload = payload || '{"title":"后台改过的标题"}' WHERE key = $1`,
    [edited.id]
  );
  await db.query(
    `UPDATE public.media_public_content SET revision = 4, payload = payload || '{"title":"后台改过的标题"}' WHERE key = $1`,
    [edited.id]
  );
  await db.query('DELETE FROM public.media_public_content WHERE key = $1', [withdrawn.id]);
  for (const [key, title] of [
    [draftOnly.id, '没有发布的草稿'],
    ['own-template', '后台新建的模板']
  ])
    await db.query(
      `INSERT INTO public.media_content_drafts(kind, key, payload, revision) VALUES ('template', $1, $2, 2)`,
      [key, { ...draftOnly, id: key, title }]
    );
  await db.exec(`INSERT INTO public.media_public_content(kind, key, payload, revision)
    SELECT kind, key, payload, revision FROM public.media_content_drafts WHERE key = 'own-template'`);

  await run(db);

  const published = new Map((await rows(db, 'media_public_content')).map(row => [row.key, row]));
  assert.equal(published.get(edited.id).payload.title, '后台改过的标题');
  assert.equal(published.get(edited.id).revision, 4);
  assert.equal(published.has(withdrawn.id), false);
  assert.equal(published.has(draftOnly.id), false);
  assert.equal(published.get('own-template').payload.title, '后台新建的模板');
  assert.equal(published.size, starterTemplates.length - 2 + 1);
  const drafts = new Map((await rows(db, 'media_content_drafts')).map(row => [row.key, row]));
  assert.equal(drafts.get(draftOnly.id).payload.title, '没有发布的草稿');
});

test('工作台启用后拒绝执行，回退之后和没有工作台表的旧库照常', async t => {
  const db = await contentProject(t);
  await activate(db);
  await assert.rejects(
    run(db),
    error => error.code === '55006' && /workbench owns the public catalog/.test(error.message)
  );
  assert.deepEqual(await rows(db, 'media_content_drafts'), []);
  await db.exec('DELETE FROM media_private.workbench');
  await run(db);
  assert.equal((await rows(db, 'media_public_content')).length, starterTemplates.length);

  const older = await contentProject(t, { workbench: false });
  await run(older);
  assert.equal((await rows(older, 'media_public_content')).length, starterTemplates.length);
});

test('缺少内容表，或写入后公开模板超过 200 条时整批回滚', async t => {
  const empty = await PGlite.create();
  t.after(() => empty.close());
  await assert.rejects(run(empty), error => error.code === '55006' && /tables are missing/.test(error.message));

  const db = await contentProject(t);
  await db.query(
    `INSERT INTO public.media_content_drafts(kind, key, payload, revision)
      SELECT 'template', 'existing-' || n, $1::jsonb || jsonb_build_object('id', 'existing-' || n), 1 FROM generate_series(1, 190) n`,
    [starterTemplates[0]]
  );
  await db.exec(`INSERT INTO public.media_public_content(kind, key, payload, revision)
    SELECT kind, key, payload, revision FROM public.media_content_drafts`);
  await assert.rejects(run(db), error => error.code === '54000');
  assert.equal((await rows(db, 'media_content_drafts')).length, 190);
});

test('生成时拒绝无效、重复或含有引用标签的模板', () => {
  const [first] = starterTemplates;
  assert.throws(() => buildTemplateSeed([]), /没有模板/);
  assert.throws(() => buildTemplateSeed([{ ...first, image: 'https://private.invalid/a.jpg' }]));
  assert.throws(() => buildTemplateSeed([first, first]), /重复/);
  assert.throws(() => buildTemplateSeed([{ ...first, prompt: '$aiao_media_templates$; DROP TABLE x;' }]), /引用标签/);
});

test('写出的文件与生成结果一致，本地版在工作台启用时跳过', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'aiao-media-template-seed-'));
  try {
    const output = join(directory, 'nested/seed.sql');
    await writeTemplateSeed(output);
    assert.equal(await readFile(output, 'utf8'), buildTemplateSeed());
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
  assert.match(localTemplateSeed(), /\\gset\n\\if :workbench_active\n[\s\S]+\\else\n/);
  assert.ok(localTemplateSeed().includes(buildTemplateSeed()));
});
