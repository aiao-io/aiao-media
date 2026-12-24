/** 安装前查有没有别的应用占着工作台的名字（MEDIA-US-009 AC20 里数据库看得到的那一半）。 */
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import {
  account,
  hostSql,
  initialize,
  install,
  installBaseline,
  jointProject,
  mediaProject,
  platformSource,
  rollback,
  rows,
  run,
  value,
  workbenchSource
} from './workbench-fixture.mjs';

const guard = db => run(db, workbenchSource('name-guard.sql'));
async function withDatabase(open, work) {
  const db = await open();
  try {
    await work(db);
  } finally {
    await db.close();
  }
}

test('两份名单与协作包装进 public 的名字一致，协作包加了名字这里就会红', async () => {
  const { relations, functions } = await installBaseline();
  const own = names =>
    Object.keys(names)
      .map(name => name.split('(')[0])
      .filter(name => /^(admin_|rx_team_)/.test(name) && !name.includes('.'));
  // 名单里只有表和视图；序列跟着表走，不会单独撞上
  const tables = own(relations).filter(name => !name.endsWith('_seq'));
  const names = (await readFile(workbenchSource('name-guard.sql'), 'utf8'))
    .match(/c_names constant text\[\] := ARRAY\[([\s\S]*?)\]/)[1]
    .match(/\w+/g);
  assert.deepEqual(names.toSorted(), [...new Set([...tables, ...own(functions)])].sort());
  await withDatabase(jointProject, async db =>
    assert.deepEqual(await value(db, 'SELECT media_private.workbench_relations()'), tables.toSorted())
  );
});

test('自己的库都放行：没装过、重放了平台 SQL、装好、启用、回退，装到一半失败过的也行', () =>
  withDatabase(mediaProject, async db => {
    await guard(db);
    await db.exec('BEGIN');
    await run(db, platformSource('04-rx-utils-functions.sql'), { nested: true });
    await guard(db);
    await db.exec(`CREATE SCHEMA admin_private;
      COMMENT ON SCHEMA admin_private IS 'aiao admin collaboration: installed in host mode'; CREATE SCHEMA rx_team;`);
    await guard(db);
    await db.exec('ROLLBACK');
    await install(db);
    await guard(db);
    await initialize(db, await account(db, 'admin'));
    await guard(db);
    await rollback(db);
    await guard(db);
  }));

const grantsFunction = (body, signature = 'public.rx_caller_grants()') =>
  `CREATE OR REPLACE FUNCTION ${signature} RETURNS TABLE (scope text, permissions text[]) LANGUAGE sql STABLE AS $$ ${body} $$`;
const conflicts = [
  ['别人的团队模式', 'CREATE SCHEMA rx_team', '模式 rx_team'],
  ['别人的后台模式', 'CREATE SCHEMA admin_private', '模式 admin_private'],
  ['别人的表', 'CREATE TABLE public.admin_tasks ()', 'public.admin_tasks'],
  ['别人的视图', 'CREATE VIEW public.rx_team_refs AS SELECT 1 AS id', 'public.rx_team_refs'],
  ['别人的函数', grantsFunction("SELECT '', '{}'::text[]", 'public.admin_pr_page()'), 'public.admin_pr_page'],
  [
    '授权函数被别的应用改过',
    grantsFunction("SELECT 'org:1', ARRAY['read']"),
    'public.rx_caller_grants() 不是平台默认，也不是协作包的版本'
  ],
  [
    '函数用着授权函数，名字像工作台的也算',
    'CREATE FUNCTION public.admin_list() RETURNS bigint LANGUAGE sql AS $$ SELECT count(*) FROM public.rx_caller_grants() $$',
    '函数 admin_list()'
  ],
  [
    '别的模式里的函数用着团队的表',
    `CREATE SCHEMA shop; CREATE FUNCTION shop.teams() RETURNS bigint LANGUAGE plpgsql AS $$ BEGIN RETURN (SELECT count(*) FROM rx_team.teams); END $$`,
    '函数 shop.teams()'
  ],
  [
    '策略用着授权函数，策略名像平台的也算',
    `CREATE TABLE public.orders (scope text); ALTER TABLE public.orders ENABLE ROW LEVEL SECURITY;
     CREATE POLICY rx_scope_read ON public.orders FOR SELECT USING (scope IN (SELECT g.scope FROM public.rx_caller_grants() g))`,
    '策略 rx_scope_read on public.orders'
  ],
  ['安装会删掉的表', 'CREATE TABLE public.admin_presence ()', 'public.admin_presence（安装会连数据一起删掉它）'],
  ['协作包见到就拒绝的表', 'CREATE TABLE public.shared_records ()', 'public.shared_records（协作包装到一半会停下）'],
  [
    '客户端能执行的团队函数',
    "CREATE FUNCTION public.rx_team_roster() RETURNS int LANGUAGE sql AS 'SELECT 1'",
    '函数 rx_team_roster()（客户端能执行，协作包装到一半会停下）'
  ],
  [
    '函数体用标准写法的也查得到',
    'CREATE FUNCTION public.shop_scopes() RETURNS bigint LANGUAGE sql BEGIN ATOMIC SELECT count(*) FROM public.rx_caller_grants(); END',
    '函数 shop_scopes()'
  ],
  [
    '频道的策略用着授权函数，策略名像平台的也算',
    'CREATE POLICY rx_other_read ON realtime.messages FOR SELECT USING (EXISTS (SELECT 1 FROM public.rx_caller_grants()))',
    '策略 rx_other_read on realtime.messages'
  ],
  ['视图用着授权函数', 'CREATE VIEW public.my_scopes AS SELECT scope FROM public.rx_caller_grants()', '视图 my_scopes']
];
test('别的应用占着名字或用着授权函数时不安装，逐条写出是哪些', () =>
  withDatabase(mediaProject, async db => {
    for (const [name, change, expected] of conflicts) {
      await db.exec(`BEGIN; ${change};`);
      await assert.rejects(guard(db), error => {
        assert.equal(error.code, '55000', name);
        assert.deepEqual(error.message.split('\n  - ').slice(1), [expected], name);
        return true;
      });
    }
    // 一次说全
    await db.exec('CREATE TABLE public.admin_tasks (); CREATE TABLE public.admin_prs ()');
    await assert.rejects(guard(db), /public\.admin_prs\n {2}- public\.admin_tasks$/);
  }));

test('协作包会从 public 删掉的东西都在检查里：包更新以后多删一样，这里就会红', async () => {
  const guarded = await readFile(workbenchSource('name-guard.sql'), 'utf8');
  const sources = await hostSql();
  assert.ok(sources.length > 10);
  const dropped = sources.flatMap(source =>
    [...source.matchAll(/DROP (?:TABLE|VIEW|FUNCTION|TYPE|SEQUENCE)(?: IF EXISTS)? public\.(\w+)/g)].map(
      match => match[1]
    )
  );
  assert.ok(dropped.includes('admin_presence'));
  for (const name of new Set(dropped)) assert.ok(guarded.includes(`'${name}'`), name);
});

test('装好以后别的应用再建了会被安装删掉的表，下次安装也会停下，表还在', () =>
  withDatabase(mediaProject, async db => {
    await install(db);
    await db.exec('CREATE TABLE public.admin_presence (id int); INSERT INTO public.admin_presence VALUES (1)');
    await assert.rejects(guard(db), /public\.admin_presence/);
    assert.equal(await value(db, 'SELECT count(*)::int FROM public.admin_presence'), 1);
  }));

test('名字只是相像的不受影响，工作台照样装得上、核对得过', () =>
  withDatabase(mediaProject, async db => {
    await db.exec(`
      CREATE TABLE public.admin_reports (id int);
      INSERT INTO public.admin_reports VALUES (1);
      GRANT ALL ON public.admin_reports TO anon, authenticated;
      CREATE TABLE public.rx_team_notes (id int);
      CREATE FUNCTION public.admin_list_users() RETURNS int LANGUAGE sql AS 'SELECT 1';
      CREATE FUNCTION public.rx_team_roster() RETURNS int LANGUAGE sql AS 'SELECT 1';
      REVOKE ALL ON FUNCTION public.rx_team_roster() FROM PUBLIC, anon, authenticated;
      -- 协作包的示例迁移也用这四个名字，这里没有装它们
      CREATE TABLE public.published_catalog_items (id int);
      CREATE TABLE public.admin_orders (id int);
      CREATE TABLE public.storefront_cart_items (id int);
      CREATE TABLE public.storefront_my_orders (id int);
    `);
    await guard(db);
    await install(db);
    await guard(db);
    await initialize(db, await account(db, 'admin'));
    assert.deepEqual(await rows(db, 'SELECT * FROM media_private.workbench_problems()'), []);
  }));
