/** 安装前查有没有别的应用占着工作台的名字（MEDIA-US-009 AC20 里数据库看得到的那一半）。 */
import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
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

test('同步用的三份名单与装好的库一致，同步 SQL 加了表或函数、媒体多同步一张表，这里就会红', async () => {
  const source = await readFile(workbenchSource('name-guard.sql'), 'utf8');
  const listed = name =>
    source
      .match(new RegExp(`${name} constant text\\[\\] := ARRAY\\[([\\s\\S]*?)\\]`))[1]
      .match(/\w+/g)
      .toSorted();
  await withDatabase(mediaProject, async db => {
    const installed = async sql => (await rows(db, sql)).map(row => row.name).toSorted();
    assert.deepEqual(
      listed('c_tables'),
      await installed(`SELECT relname AS name FROM pg_class
        WHERE relnamespace = 'public'::regnamespace AND relkind IN ('r', 'p') AND relname ~ '^rx_'`)
    );
    assert.deepEqual(
      listed('c_functions'),
      await installed(`SELECT DISTINCT proname AS name FROM pg_proc
        WHERE pronamespace = 'public'::regnamespace AND proname ~ '^rx_'`)
    );
    assert.deepEqual(listed('c_synced'), await installed('SELECT "tableName" AS name FROM public.rx_sync_entity'));
  });
  // 联合部署的升级第一步就查名字，那时库里还是旧版的函数：新版去掉的要另外列着，不然会把自己当成别的应用
  const frozen = new URL('fixtures/platform-0.0.33/', import.meta.url);
  const former = (
    await Promise.all((await readdir(frozen)).map(name => readFile(new URL(name, frozen), 'utf8')))
  ).flatMap(sql => [...sql.matchAll(/^CREATE (?:OR REPLACE )?FUNCTION public\.(rx_\w+)/gm)].map(match => match[1]));
  assert.ok(former.length > 50);
  assert.deepEqual(
    listed('c_retired'),
    [...new Set(former)].filter(name => !listed('c_functions').includes(name)).sort()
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
  // 上面的写法确实找得到删除语句，下面才不是空转
  assert.ok(dropped.includes('admin_workspace_versions'));
  for (const name of new Set(dropped)) assert.ok(guarded.includes(`'${name}'`), name);
});

test('装好以后别的应用再建了协作包见到就拒绝的表，下次安装也会停下', () =>
  withDatabase(mediaProject, async db => {
    await install(db);
    await db.exec('CREATE TABLE public.shared_records (id int)');
    await assert.rejects(guard(db), /public\.shared_records/);
  }));

test('协作包以前会删 admin_presence，现在不用这个名字：别的应用有这张表，安装和升级都照常，数据还在', () =>
  withDatabase(mediaProject, async db => {
    await db.exec('CREATE TABLE public.admin_presence (id int); INSERT INTO public.admin_presence VALUES (1)');
    for (let times = 0; times < 2; times++) {
      await guard(db);
      await install(db);
    }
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
      -- 旧协作包的示例迁移也用这四个名字，这里没有装它们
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

const sharedSync = [
  [
    '别人的表登记了同步，名字像媒体的也算',
    `CREATE TABLE public.media_orders (id uuid PRIMARY KEY);
     SELECT public.rx_enable_sync_for_table('media_orders', 'public', 'Order')`,
    '表 media_orders（登记了同步）'
  ],
  [
    '别的模式里的表登记了同步',
    `CREATE SCHEMA shop; CREATE TABLE shop.carts (id uuid PRIMARY KEY);
     SELECT public.rx_enable_sync_for_table('carts', 'shop', 'Cart')`,
    '表 shop.carts（登记了同步）'
  ],
  [
    '同步表上有别人的策略',
    'CREATE POLICY shop_read ON public.rx_change FOR SELECT USING (true)',
    '策略 shop_read on public.rx_change'
  ],
  [
    '别的同步表上有别人的策略',
    'CREATE POLICY shop_branches ON public.rx_branch FOR SELECT USING (true)',
    '策略 shop_branches on public.rx_branch'
  ],
  [
    '同步表上有别人的触发器',
    `CREATE FUNCTION public.shop_feed() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NULL; END $$;
     CREATE TRIGGER shop_feed AFTER INSERT ON public.rx_change FOR EACH ROW EXECUTE FUNCTION public.shop_feed()`,
    '触发器 shop_feed on rx_change'
  ],
  [
    '触发器的名字像媒体的也算',
    `CREATE FUNCTION public.media_change_shop() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NULL; END $$;
     CREATE TRIGGER media_change_shop AFTER INSERT ON public.rx_change FOR EACH ROW EXECUTE FUNCTION public.media_change_shop()`,
    '触发器 media_change_shop on rx_change'
  ],
  [
    '别人的写入策略用到同步的分区，升级会把分区换回默认',
    `CREATE TABLE public.carts (bucket text); ALTER TABLE public.carts ENABLE ROW LEVEL SECURITY;
     CREATE POLICY shop_buckets ON public.carts FOR INSERT WITH CHECK (bucket = ANY (public.rx_caller_buckets()))`,
    '策略 shop_buckets on public.carts'
  ],
  [
    '别人的表按变更日志判断权限，策略名像平台的也算',
    `CREATE TABLE public.orders (id text); ALTER TABLE public.orders ENABLE ROW LEVEL SECURITY;
     CREATE POLICY rx_branch_read ON public.orders FOR SELECT USING (EXISTS (SELECT 1 FROM public.rx_change c WHERE c."entityId" = orders.id))`,
    '策略 rx_branch_read on public.orders'
  ],
  [
    '别人的策略放行变更频道',
    "CREATE POLICY shop_receive ON realtime.messages FOR SELECT USING (topic LIKE 'rx:changes:shop:%')",
    '策略 shop_receive on realtime.messages'
  ],
  [
    '函数往变更频道发消息，名字像媒体的也算',
    `CREATE FUNCTION public.media_shop_notify() RETURNS void LANGUAGE sql AS $$ SELECT pg_notify('rx:changes', '') $$`,
    '函数 media_shop_notify()'
  ],
  [
    '函数名像同步 SQL 的也算',
    `CREATE FUNCTION public.rx_shop_head() RETURNS bigint LANGUAGE sql BEGIN ATOMIC SELECT max(id) FROM public.rx_change; END`,
    '函数 rx_shop_head()'
  ],
  [
    '函数调用同步的写入函数',
    `CREATE FUNCTION public.shop_push() RETURNS void LANGUAGE plpgsql AS $$ BEGIN PERFORM public.rx_insert_changes('[]'); END $$`,
    '函数 shop_push()'
  ],
  ['视图读着变更日志', 'CREATE VIEW public.shop_log AS SELECT id FROM public.rx_change', '视图 shop_log'],
  [
    '物化视图读着分支',
    'CREATE MATERIALIZED VIEW public.shop_branches AS SELECT id FROM public.rx_branch',
    '视图 shop_branches'
  ]
];
test('联合部署里别的应用在用媒体的同步表或变更频道时不安装，逐条写出是哪些；独立部署不查', async () => {
  await withDatabase(jointProject, async db => {
    await guard(db);
    for (const [name, change, expected] of sharedSync) {
      await db.exec(`BEGIN; ${change};`);
      await assert.rejects(guard(db), error => {
        assert.equal(error.code, '55000', name);
        assert.match(error.message, /在用媒体的同步表或变更频道，不安装：/, name);
        assert.deepEqual(error.message.split('\n  - ').slice(1), [expected], name);
        return true;
      });
    }
    // 没有用到同步的表和频道，名字再像也不拦；平台自己的监控函数读同步表是正常的
    await db.exec(`
      CREATE TABLE public.media_orders (id int);
      CREATE TABLE public.rx_notes (id int);
      CREATE POLICY shop_receive ON realtime.messages FOR SELECT USING (topic = 'rx:changes-shop');
      CREATE FUNCTION public.rx_shop_notify() RETURNS void LANGUAGE sql AS $$ SELECT pg_notify('shop-rx:changes', '') $$;
      CREATE FUNCTION platform_registry.sync_backend() RETURNS uuid LANGUAGE sql AS 'SELECT id FROM public.rx_backend';
      CREATE FUNCTION public.platform_sync_head() RETURNS bigint LANGUAGE sql AS 'SELECT max(id) FROM public.rx_change';
    `);
    await guard(db);
  });
  await withDatabase(mediaProject, async db => {
    for (const [, change] of sharedSync) await db.exec(change);
    await guard(db);
  });
});

test('平台 SQL 从 0.1.0 退回 0.0.33 以后，变更日志上多一条平台自己的策略，这一版照样装得上', () =>
  withDatabase(jointProject, async db => {
    // 与平台 0.1.0 的 docker/sql/production/rx-change-log-downgrade.sql 同名：退回的最后一步要重跑这一版的安装
    await db.exec(`CREATE POLICY rx_change_read_own_void ON public.rx_change FOR SELECT TO authenticated
      USING (namespace = 'rx:void' AND bucket = 'rx:void:' || (SELECT auth.uid())::text)`);
    await guard(db);
    // 只认同步表上的：别的应用的表用着变更日志，策略叫这个名字也照样拦
    await db.exec(`
      CREATE TABLE public.orders (id text);
      ALTER TABLE public.orders ENABLE ROW LEVEL SECURITY;
      CREATE POLICY rx_change_read_own_void ON public.orders FOR SELECT
        USING (EXISTS (SELECT 1 FROM public.rx_change c WHERE c."entityId" = orders.id));
    `);
    await assert.rejects(guard(db), /不安装：\n {2}- 策略 rx_change_read_own_void on public\.orders$/);
  }));
