/** 工作台的安装、核对、停写、回退和清空（MEDIA-US-009 AC3、AC4、AC6、AC10，MEDIA-US-309 AC9、AC11、AC12 的 SQL 部分）。 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import {
  account,
  addMember,
  as,
  catalogue,
  initialize,
  install,
  installBaseline,
  installedProject,
  installPackage,
  mediaProject,
  memberOf,
  merge,
  packageDeviations,
  platformConfiguration,
  platformSource,
  resetCallerGrants,
  roles,
  rollback,
  rows,
  run,
  setPermissions,
  team,
  template,
  value,
  workbenchSource
} from './workbench-fixture.mjs';

async function withDatabase(open, work) {
  const db = await open();
  try {
    await work(db);
  } finally {
    await db.close();
  }
}
const problems = async db =>
  (await rows(db, 'SELECT p FROM media_private.workbench_problems() AS p')).map(row => row.p);

/** 产品自己的函数和表：定义与授权。工作台新增的不算，协作包的授权函数本来就要换掉。 */
async function mediaObjects(db, only) {
  const found = await rows(
    db,
    `SELECT p.oid::regprocedure::text AS name, md5(p.prosrc) AS body, ARRAY(SELECT unnest(p.proacl)::text ORDER BY 1) AS acl
       FROM pg_proc p WHERE p.pronamespace IN ('public'::regnamespace, 'media_private'::regnamespace)
     UNION ALL
     SELECT c.oid::regclass::text, NULL, ARRAY(SELECT unnest(c.relacl)::text ORDER BY 1)
       FROM pg_class c WHERE c.relkind IN ('r', 'v') AND c.relnamespace IN ('public'::regnamespace, 'media_private'::regnamespace)`
  );
  return Object.fromEntries(
    found
      .filter(row => row.name !== 'rx_caller_grants()' && (!only || row.name in only))
      .map(row => [row.name, `${row.body} ${row.acl}`])
      .sort(([a], [b]) => (a < b ? -1 : 1))
  );
}

const draft = text =>
  JSON.stringify({
    version: 1,
    state: {
      document: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] },
      fields: [],
      values: {}
    }
  });
/** 普通账号新建一份草稿再改一次，和用户端推送写的是同一张表。返回记录标识。 */
const pushWork = (db, user) =>
  as(db, user, async () => {
    const id = await value(
      db,
      `INSERT INTO public.media_sync_records ("workspaceId", "sourceId", kind, payload)
       SELECT id, $1, 'draft', $2 FROM public.media_workspaces WHERE owner_id = auth.uid() RETURNING id`,
      [randomUUID(), draft('第一稿')]
    );
    const updated = await rows(
      db,
      `UPDATE public.media_sync_records SET payload = $2, "baseRevision" = revision, revision = revision + 1
       WHERE id = $1 RETURNING revision`,
      [id, draft('第二稿')]
    );
    assert.equal(updated.length, 1);
    return id;
  });

test('安装、再安装、回退、再安装都成功，回退后产品的函数和授权与安装前一样', () =>
  withDatabase(mediaProject, async db => {
    const before = await mediaObjects(db);
    await install(db);
    await install(db);
    assert.deepEqual(await mediaObjects(db, before), {
      ...before,
      'media_private.console_role()': (await mediaObjects(db))['media_private.console_role()']
    });

    const admin = await account(db, 'admin');
    assert.equal(await initialize(db, admin), true);
    assert.equal(await initialize(db, admin), false);
    await merge(db, admin, { one: template('cup') });
    await install(db);
    const active = await mediaObjects(db, before);
    assert.deepEqual(
      Object.keys(before).filter(name => before[name] !== active[name]),
      [
        'media_admin_content(uuid,text,text,text,bigint,uuid,jsonb)',
        'media_admin_content_self(text,text,text,bigint,uuid,jsonb)',
        'media_admin_memberships',
        'media_content_drafts',
        'media_private.console_role()',
        'media_public_content',
        'media_trusted_membership(uuid,boolean,bigint,uuid)',
        'release_media_template_commit(uuid)'
      ]
    );

    for (let times = 0; times < 2; times++) {
      await rollback(db);
      assert.deepEqual(await mediaObjects(db, before), before);
    }
    // 协作数据和成员都还在，再装一次、初始化一次就接着用
    assert.equal(await value(db, 'SELECT count(*)::int FROM rx_team.records'), 1);
    await install(db);
    assert.equal(await initialize(db, admin), true);
    assert.deepEqual(await problems(db), []);
    assert.deepEqual(Object.keys(await catalogue(db)), ['cup']);
  }));

test('核对不改任何数据，也不留下登录身份', () =>
  withDatabase(installedProject, async db => {
    const admin = await account(db, 'admin');
    const user = await account(db, 'user');
    await initialize(db, admin);
    await merge(db, admin, { one: template('cup') });
    await pushWork(db, user);
    const state = async () =>
      JSON.stringify([
        await rows(db, 'SELECT * FROM public.media_sync_records'),
        await rows(db, 'SELECT count(*) FROM public.rx_change'),
        await rows(db, 'SELECT * FROM rx_team.members'),
        await value(db, `SELECT current_user || coalesce(auth.uid()::text, '')`)
      ]);
    const before = await state();
    await run(db, workbenchSource('95-assertions.sql'));
    assert.equal(await state(), before);
  }));

/** 协作包的读取函数不再判定谁能读。 */
const anyoneCanRead =
  'CREATE OR REPLACE FUNCTION admin_private.can_read(wanted_team text, wanted_app text) RETURNS boolean LANGUAGE sql STABLE AS $$ SELECT true $$';
/** 每一种改坏的方式，核对都要指出来。`break` 可以是 SQL，也可以是要重放的文件。 */
const breakages = [
  [
    '准入条件换回默认',
    'CREATE OR REPLACE FUNCTION admin_private.host_admits_caller() RETURNS boolean LANGUAGE sql STABLE AS $$ SELECT true $$',
    /host_admits_caller\(\) 不是媒体版本/
  ],
  [
    '访客被当成已验证的账号',
    'CREATE OR REPLACE FUNCTION admin_private.caller_verified() RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER AS $$ SELECT admin_private.host_admits_caller() $$',
    /访客被当成了已验证的账号/
  ],
  ['授权函数换回平台默认', () => platformSource('04-rx-utils-functions.sql'), /rx_caller_grants\(\) 不是协作包的版本/],
  [
    '后台准入换成了联合部署的版本',
    'CREATE OR REPLACE FUNCTION media_private.console_access() RETURNS boolean LANGUAGE sql STABLE AS $$ SELECT false $$',
    /console_access\(\) 不是这种部署的版本/
  ],
  [
    '后台的账号范围被改掉',
    'CREATE OR REPLACE FUNCTION media_private.console_accounts() RETURNS SETOF uuid LANGUAGE sql STABLE AS $$ SELECT gen_random_uuid() $$',
    /console_accounts\(\) 不是这种部署的版本/
  ],
  ['协作包的安装标记被改掉', "COMMENT ON SCHEMA admin_private IS 'something else'", /admin_private 的注释被改了/],
  [
    '重放平台的同步函数',
    () => platformSource('04-rx-utils-functions.sql'),
    /rx_caller_can_edit\(text,text,jsonb\) 不是媒体版本/
  ],
  ['访客不能调授权函数', 'REVOKE EXECUTE ON FUNCTION public.rx_caller_grants() FROM anon', /没有对 anon 开放/],
  [
    '角色换回只看旧管理员表',
    `CREATE OR REPLACE FUNCTION media_private.console_role() RETURNS text LANGUAGE sql STABLE AS $$ SELECT 'admin' $$`,
    /console_role\(\) 不是媒体版本/
  ],
  [
    '命令服务能读产品表',
    'GRANT SELECT ON public.media_accounts TO admin_collaboration',
    /admin_collaboration 多了一项权限：public.media_accounts SELECT/
  ],
  [
    '命令服务能读初始化密钥',
    'GRANT SELECT (bootstrap_key) ON admin_private.workspaces TO admin_collaboration',
    /多了一项权限：admin_private.workspaces SELECT\(bootstrap_key\)/
  ],
  [
    '命令服务能改成员',
    'GRANT UPDATE ON rx_team.members TO rx_team_commands',
    /rx_team_commands 多了一项权限：rx_team.members UPDATE/
  ],
  [
    '命令服务能执行产品函数',
    'GRANT EXECUTE ON FUNCTION media_private.workbench_apply() TO admin_collaboration',
    /多了一项权限：media_private.workbench_apply\(\) EXECUTE/
  ],
  [
    '产品表对所有人开放',
    'GRANT SELECT ON public.media_accounts TO PUBLIC',
    /admin_collaboration 能访问 public.media_accounts/
  ],
  [
    '命令服务加入了别的角色',
    'GRANT service_role TO admin_collaboration',
    /admin_collaboration 多加入了角色 service_role/
  ],
  ['命令服务绕过行级安全', 'ALTER ROLE admin_collaboration BYPASSRLS', /admin_collaboration 带有/],
  ['登录用户能进团队模式', 'GRANT USAGE ON SCHEMA rx_team TO authenticated', /authenticated 能访问 rx_team/],
  [
    '整个 public 又授了一次权',
    'GRANT ALL ON ALL TABLES IN SCHEMA public TO anon, authenticated',
    /anon 对 public.admin_audit 有多余的权限/
  ],
  [
    '成员触发器停用',
    'ALTER TABLE rx_team.members DISABLE TRIGGER media_members_sync',
    /触发器 media_members_sync 不在或没有生效/
  ],
  [
    '发布触发器删掉',
    'DROP TRIGGER media_publish_on_merge ON rx_team.trunk_commits',
    /触发器 media_publish_on_merge 不在或没有生效/
  ],
  ['示例业务的表', 'CREATE TABLE admin_private.cart_keys ()', /示例迁移：public.storefront_cart_items/],
  [
    '示例业务的日志触发器',
    'CREATE TRIGGER admin_guard_pushed_log BEFORE INSERT ON public.rx_change FOR EACH ROW EXECUTE FUNCTION suppress_redundant_updates_trigger()',
    /协作包的触发器：admin_guard_pushed_log/
  ],
  ['普通账号推送被拒', 'REVOKE UPDATE ON public.media_sync_records FROM authenticated', /普通账号推送自己的记录被拒/],
  [
    '推送悄悄丢掉',
    'CREATE POLICY blocked ON public.media_sync_records AS RESTRICTIVE FOR UPDATE USING (false)',
    /普通账号推送自己的记录被拒/
  ],
  [
    '非成员能读工作台的表',
    `CREATE OR REPLACE FUNCTION admin_private.caller_can_read() RETURNS text[] LANGUAGE sql STABLE SECURITY DEFINER AS $$
       SELECT array_agg('team:' || team_id || ':app:' || app_id) FROM rx_team.workbenches
     $$`,
    /不是成员的账号能用 public\.admin_schemas$/
  ],
  ['非成员能用读取函数', anyoneCanRead, /不是成员的账号能用 public\.admin_pr_page\(\)$/],
  [
    '只有一个读取函数不再判定',
    `CREATE OR REPLACE FUNCTION public.admin_review_inbox(p_team_id text, p_app_id text) RETURNS jsonb
       LANGUAGE sql STABLE SECURITY DEFINER AS $$ SELECT '[]'::jsonb $$`,
    /不是成员的账号能用 public\.admin_review_inbox\(\)$/
  ],
  [
    '旧函数又能写',
    'GRANT EXECUTE ON FUNCTION public.media_admin_content_self(text, text, text, bigint, uuid, jsonb) TO authenticated',
    /authenticated 还能执行 public.media_admin_content_self/
  ],
  [
    '服务角色又能写',
    'GRANT UPDATE ON public.media_public_content TO service_role',
    /service_role 还能写 public.media_public_content/
  ],
  [
    '服务角色又能授管理员',
    'GRANT EXECUTE ON FUNCTION public.media_trusted_membership(uuid, boolean, bigint, uuid) TO service_role',
    /service_role 还能执行 public.media_trusted_membership/
  ],
  [
    '服务角色又能写旧管理员表',
    'GRANT UPDATE ON public.media_admin_memberships TO service_role',
    /service_role 还能写 public.media_admin_memberships/
  ],
  [
    '目录被改动',
    `UPDATE public.media_public_content SET payload = payload || '{"title":"改过"}'`,
    /公开目录与主干不一致：cup/
  ],
  ['旧管理员表被改动', 'UPDATE public.media_admin_memberships SET enabled = false', /管理员与成员角色不一致/]
];
test('协作包的读取函数核对时逐个试过：它加了一个，或者参数变得没法试，这里就会红', async () => {
  const { functions } = await installBaseline();
  const readers = Object.keys(functions)
    .filter(name => /^admin_\w+\(p_team_id text, p_app_id text\b/.test(name))
    .map(name => name.split('(')[0]);
  const source = await readFile(workbenchSource('95-assertions.sql'), 'utf8');
  const checked = [...source.match(/c_reads constant [\s\S]*?\];/)[0].matchAll(/'(admin_\w+)\(/g)].map(
    match => match[1]
  );
  assert.deepEqual(checked, readers.toSorted());
  await withDatabase(installedProject, async db => {
    await db.exec(anyoneCanRead);
    assert.deepEqual(
      await problems(db),
      checked.map(name => `不是成员的账号能用 public.${name}()`)
    );
  });
});

test('权限函数被换回默认、命令服务多一项权限等情况，核对都会指出来', () =>
  withDatabase(installedProject, async db => {
    const admin = await account(db, 'admin');
    await initialize(db, admin);
    await merge(db, admin, { one: template('cup') });
    await pushWork(db, await account(db, 'user'));
    assert.deepEqual(await problems(db), []);
    for (const [name, change, expected] of breakages) {
      await db.exec('BEGIN');
      if (typeof change === 'string') await db.exec(change);
      else await run(db, await change(), { nested: true });
      const found = await problems(db);
      await db.exec('ROLLBACK');
      assert.ok(
        found.some(problem => expected.test(problem)),
        `${name}：没有指出来，得到 ${JSON.stringify(found)}`
      );
    }
    assert.deepEqual(await problems(db), []);

    await db.exec('GRANT SELECT ON public.media_accounts TO admin_collaboration');
    await assert.rejects(run(db, workbenchSource('95-assertions.sql')), error => {
      assert.equal(error.code, '55000');
      assert.match(
        error.message,
        /不要启动命令服务[\s\S]*admin_collaboration 多了一项权限：public.media_accounts SELECT/
      );
      return true;
    });
  }));

test('命令服务用自己的角色就能查出权限被改，启动前不用拿到数据库属主的口令', () =>
  withDatabase(installedProject, async db => {
    const startupProblems = role =>
      as(
        db,
        null,
        async () => (await rows(db, 'SELECT p FROM admin_private.media_startup_problems() AS p')).map(row => row.p),
        role
      );
    await initialize(db, await account(db, 'admin'));
    assert.deepEqual(await startupProblems('admin_collaboration'), []);
    for (const role of ['anon', 'authenticated', 'service_role'])
      await assert.rejects(startupProblems(role), { code: '42501' });

    await db.exec('GRANT SELECT ON public.media_accounts TO admin_collaboration');
    assert.ok(
      (await startupProblems('admin_collaboration')).includes(
        'admin_collaboration 多了一项权限：public.media_accounts SELECT'
      )
    );
    await db.exec('REVOKE SELECT ON public.media_accounts FROM admin_collaboration');
    await resetCallerGrants(db);
    assert.ok((await startupProblems('admin_collaboration')).some(problem => problem.includes('rx_caller_grants()')));
  }));

test('升级平台 SQL 之后权限函数被换掉，重跑安装就恢复', () =>
  withDatabase(installedProject, async db => {
    await initialize(db, await account(db, 'admin'));
    await resetCallerGrants(db);
    assert.notDeepEqual(await problems(db), []);
    await install(db);
    assert.deepEqual(await problems(db), []);
  }));

test('已有公开目录时安装，还没初始化也不清空；模型和能力配置不变', () =>
  withDatabase(mediaProject, async db => {
    await db.exec(`
      INSERT INTO public.media_content_drafts (kind, key, payload, revision) VALUES ('template', 'old', '{"id":"old"}', 7);
      INSERT INTO public.media_public_content (kind, key, payload, revision) VALUES ('template', 'old', '{"id":"old"}', 7);
      ${platformConfiguration}
    `);
    const state = async () => [
      await rows(db, 'SELECT * FROM public.media_public_content'),
      await rows(db, 'SELECT * FROM public.media_content_drafts'),
      await rows(db, 'SELECT * FROM public.media_platform_configuration')
    ];
    const before = await state();
    await install(db);
    assert.deepEqual(await state(), before);
    await initialize(db, await account(db, 'admin'));
    await install(db);
    assert.deepEqual(await state(), before);
  }));

const saveTemplate = (db, key = 'cup') =>
  db.query(`SELECT public.media_admin_content_self('template', $1, 'save', 0, gen_random_uuid(), '{"id":"x"}')`, [key]);

test('启用之后，旧函数和直接写表都改不了公开模板；没启用时照常', () =>
  withDatabase(installedProject, async db => {
    const admin = await account(db, 'admin', { admin: true });
    // 装好了但没初始化：旧页面还要用
    await as(db, admin, () => saveTemplate(db, 'before'));
    await initialize(db, admin);
    await merge(db, admin, { one: template('cup') });
    const before = await catalogue(db);
    const denied = { code: '42501' };
    await as(db, admin, async () => {
      await assert.rejects(saveTemplate(db), denied);
      await assert.rejects(db.query('SELECT public.release_media_template_commit(gen_random_uuid())'), denied);
      await assert.rejects(db.query('DELETE FROM public.media_public_content'), denied);
    });
    const service = work => as(db, null, work, 'service_role');
    await service(async () => {
      await assert.rejects(
        db.query(`SELECT public.media_admin_content($1, 'template', 'cup', 'withdraw', 1, gen_random_uuid())`, [admin]),
        denied
      );
      for (const table of ['media_public_content', 'media_content_drafts'])
        for (const write of [
          `DELETE FROM public.${table}`,
          `UPDATE public.${table} SET revision = revision + 1`,
          `INSERT INTO public.${table} (kind, key, payload, revision) VALUES ('template', 'x', '{}', 1)`
        ])
          await assert.rejects(db.query(write), denied);
      // 读取不受影响，API 要用
      assert.equal((await rows(db, 'SELECT * FROM public.media_public_content')).length, 1);
    });
    assert.deepEqual(await catalogue(db), before);
    // 合并发布照常
    await merge(db, admin, { one: template('cup', { name: '新标题' }) });
    assert.equal((await catalogue(db)).cup.title, '新标题');
    // 编号迁移重放会把权限授回去，重跑安装再收掉
    await db.exec(`GRANT ALL ON public.media_public_content TO service_role`);
    await install(db);
    await assert.rejects(
      service(() => db.query('DELETE FROM public.media_public_content')),
      denied
    );
  }));

test('启用之后，服务角色不能再绕过成员表加减管理员；回退以后照常', () =>
  withDatabase(installedProject, async db => {
    const admin = await account(db, 'admin', { admin: true });
    const second = await account(db, 'second', { admin: true });
    const outsider = await account(db, 'outsider');
    const state = () =>
      rows(db, 'SELECT user_id, enabled, revision FROM public.media_admin_memberships ORDER BY user_id');
    const service = (sql, params) => as(db, null, () => db.query(sql, params), 'service_role');
    const setMembership = async (user, enabled) =>
      service('SELECT public.media_trusted_membership($1, $2, $3, gen_random_uuid())', [
        user,
        enabled,
        (await value(db, 'SELECT revision FROM public.media_admin_memberships WHERE user_id = $1', [user])) ?? 0
      ]);
    // 装好了但没初始化：首个管理员还是这样授权
    await setMembership(outsider, true);
    await setMembership(outsider, false);

    await initialize(db, admin);
    const before = await state();
    const denied = { code: '42501' };
    await assert.rejects(setMembership(second, false), denied);
    await assert.rejects(setMembership(outsider, true), denied);
    for (const write of [
      'UPDATE public.media_admin_memberships SET enabled = NOT enabled',
      'DELETE FROM public.media_admin_memberships',
      `INSERT INTO public.media_admin_memberships (user_id) VALUES ('${await account(db, 'another')}')`
    ])
      await assert.rejects(service(write), denied);
    assert.deepEqual(await state(), before);
    // 读取不受影响，安装向导要用；加减管理员走成员表
    assert.equal((await service('SELECT * FROM public.media_admin_memberships')).rows.length, before.length);
    await as(db, admin, () => setPermissions(db, second, roles.editor));
    assert.equal((await state()).find(row => row.user_id === second).enabled, false);

    await rollback(db);
    await setMembership(second, true);
    assert.equal((await state()).find(row => row.user_id === second).enabled, true);
  }));

test('回退之后旧页面能撤下工作台新建的模板，改成内部的不会重新公开', () =>
  withDatabase(installedProject, async db => {
    const admin = await account(db, 'admin');
    await initialize(db, admin);
    await merge(db, admin, { one: template('cup'), two: template('lamp'), three: template('vase') });
    await merge(db, admin, { two: template('lamp', { visibility: 'internal' }) });
    await rollback(db);
    const draftOf = key =>
      rows(db, `SELECT * FROM public.media_content_drafts WHERE kind = 'template' AND key = $1`, [key]);
    // 旧页面照着草稿整批提交，留着草稿就等于又公开了
    assert.deepEqual(await draftOf('lamp'), []);
    const [{ revision }] = await draftOf('cup');
    await as(db, admin, () =>
      db.query(`SELECT public.media_admin_content_self('template', 'cup', 'withdraw', $1, gen_random_uuid())`, [
        revision
      ])
    );
    assert.deepEqual(Object.keys(await catalogue(db)), ['vase']);
    // 停掉以后合并不再改公开目录
    await merge(db, admin, { four: template('plate') });
    assert.deepEqual(Object.keys(await catalogue(db)), ['vase']);
  }));

test('回退之后旧页面的整批提交还能用：停用的一条撤下，别的内容不变，工作台撤下过的不会回来', () =>
  withDatabase(installedProject, async db => {
    const admin = await account(db, 'admin');
    await initialize(db, admin);
    await merge(db, admin, { one: template('cup'), two: template('lamp'), three: template('vase') });
    await merge(db, admin, { two: template('lamp', { visibility: 'internal' }) });
    const { vase } = await catalogue(db);
    await rollback(db);

    // 旧页面第一次打开时把服务器上的草稿全部导入本机，提交时一条不少地带上，这里只停用杯子
    const drafts = await rows(
      db,
      `SELECT key, payload FROM public.media_content_drafts WHERE kind = 'template' ORDER BY key`
    );
    const commit = randomUUID();
    const workspace = await value(db, 'SELECT id FROM public.media_workspaces WHERE owner_id = $1', [admin]);
    await as(db, admin, async () => {
      await db.query(
        `INSERT INTO public.media_config_projection_commits
           (id, "workspaceId", "branchId", "authorId", message, "operationId", "contentFingerprint", "changeCount")
         VALUES ($1, $2, 'main', $3, '撤下杯子', $4, $5, $6)`,
        [commit, workspace, admin, randomUUID(), 'a'.repeat(64), drafts.length]
      );
      for (const [index, { key, payload }] of drafts.entries()) {
        const { title, prompt, image, alt, author, source, rights } = payload;
        const fields = { key, title, prompt, image, alt, author, source, rights, enabled: key !== 'cup' };
        await db.query(
          `INSERT INTO public.media_config_projection_changes
             (id, "workspaceId", "commitId", sequence, entity, "entityId", operation, patch, "contentFingerprint")
           VALUES ($1, $2, $3, $4, 'MediaPromptTemplate', $5, 'insert', $6, $7)`,
          [randomUUID(), workspace, commit, index + 1, randomUUID(), JSON.stringify({ value: fields }), 'b'.repeat(64)]
        );
      }
      await db.query(`UPDATE public.media_config_projection_commits SET status = 'synced' WHERE id = $1`, [commit]);
      await db.query(
        `SELECT public.apply_media_config_commit(id, "operationId")
         FROM public.media_config_projection_commits WHERE id = $1`,
        [commit]
      );
      await db.query('SELECT public.release_media_template_commit($1)', [commit]);
    });
    const after = await catalogue(db);
    assert.deepEqual(Object.keys(after), ['vase']);
    assert.deepEqual({ ...after.vase, revision: 0 }, { ...vase, revision: 0 });
  }));

test('回退只删工作台公开过又撤下的草稿：之前就有的、回退期间写的，还没启用过的，都留着', () =>
  withDatabase(installedProject, async db => {
    const admin = await account(db, 'admin', { admin: true });
    const old = (key, action, revision, payload = null) =>
      as(db, admin, () =>
        db.query(`SELECT public.media_admin_content_self('template', $1, $2, $3, gen_random_uuid(), $4)`, [
          key,
          action,
          revision,
          payload && JSON.stringify(payload)
        ])
      );
    /** 只有草稿、没有公开的标识。 */
    const drafts = async () =>
      (
        await rows(
          db,
          `SELECT d.key FROM public.media_content_drafts d LEFT JOIN public.media_public_content p USING (kind, key)
           WHERE p.key IS NULL ORDER BY 1`
        )
      ).map(row => row.key);
    const enable = async () => {
      await install(db);
      await initialize(db, admin);
    };

    // 旧页面里只存过的一条，和撤下的一条
    await old('idea', 'save', 0, { id: 'idea' });
    await old('withdrawn', 'save', 0, { id: 'withdrawn' });
    await old('withdrawn', 'publish', 1);
    await old('withdrawn', 'withdraw', 1);
    await rollback(db);
    assert.deepEqual(await drafts(), ['idea', 'withdrawn']);

    await enable();
    await merge(db, admin, { one: template('cup'), two: template('lamp') });
    await merge(db, admin, { two: template('lamp', { visibility: 'internal' }) });
    assert.deepEqual(await drafts(), ['idea', 'lamp', 'withdrawn']);
    await rollback(db);
    assert.deepEqual(await drafts(), ['idea', 'withdrawn']);

    // 回退期间旧页面说了算，再回退一次不能动它写的
    await old('later', 'save', 0, { id: 'later' });
    await old('between', 'save', 0, { id: 'between' });
    await old('between', 'publish', 1);
    await rollback(db);
    assert.deepEqual(await drafts(), ['idea', 'later', 'withdrawn']);
    // 重新启用时公开目录回到主干，回退期间公开的那条被撤下；它从没进过工作台，草稿也留着
    await enable();
    assert.deepEqual(Object.keys(await catalogue(db)), ['cup']);
    await rollback(db);
    assert.deepEqual(await drafts(), ['between', 'idea', 'later', 'withdrawn']);
  }));

test('不是成员的账号读不到工作台、调不了团队函数，推送自己的作品照常', () =>
  withDatabase(installedProject, async db => {
    const admin = await account(db, 'admin');
    await initialize(db, admin);
    await merge(db, admin, { one: template('cup') });
    const user = await account(db, 'user');
    const unverified = await account(db, 'unverified', { verified: false });
    for (const caller of [user, unverified]) {
      await pushWork(db, caller);
      await as(db, caller, async () => {
        assert.deepEqual(await rows(db, 'SELECT scope, permissions FROM public.rx_caller_grants()'), [
          { scope: `user:${caller}`, permissions: ['read', 'edit'] }
        ]);
        assert.deepEqual(await rows(db, 'SELECT * FROM public.admin_workspaces'), []);
        assert.deepEqual(await rows(db, 'SELECT * FROM public.rx_team_refs'), []);
        assert.deepEqual(await rows(db, 'SELECT * FROM public.rx_team_members($1)', [team]), []);
        for (const call of [
          `SELECT public.rx_team_set_permissions('${team}', '${caller}', '{read}', 0)`,
          `SELECT public.rx_team_leave('${team}')`,
          'SELECT * FROM rx_team.members',
          'SELECT media_private.workbench_apply()'
        ])
          await assert.rejects(db.query(call), { code: '42501' }, call);
      });
    }
  }));

test('没有登录账号的调用通过准入，访客并不因此读到工作台或调得了团队函数', () =>
  withDatabase(installedProject, async db => {
    const admin = await account(db, 'admin');
    await initialize(db, admin);
    await merge(db, admin, { one: template('cup') });
    assert.equal(await value(db, 'SELECT admin_private.host_admits_caller()'), true);
    assert.equal(await value(db, 'SELECT admin_private.caller_verified()'), false);
    await as(db, null, async () => {
      // 授权函数给空结果而不是报错，匿名读取才不会失败
      assert.deepEqual(await rows(db, 'SELECT * FROM public.rx_caller_grants()'), []);
      for (const call of [
        'SELECT * FROM public.admin_workspaces',
        'SELECT * FROM public.rx_team_refs',
        `SELECT * FROM public.rx_team_members('${team}')`,
        `SELECT public.rx_team_set_permissions('${team}', '${admin}', '{read}', 1)`,
        `SELECT public.media_console_add_member('${admin}', '{read}')`,
        'SELECT admin_private.caller_verified()'
      ])
        await assert.rejects(db.query(call), { code: '42501' }, call);
    });
    // 有登录身份的角色、却没有账号标识的令牌也一样
    await as(
      db,
      null,
      async () => {
        assert.deepEqual(await rows(db, 'SELECT * FROM public.admin_workspaces'), []);
        assert.deepEqual(await rows(db, 'SELECT * FROM public.rx_team_members($1)', [team]), []);
        await assert.rejects(setPermissions(db, admin, roles.viewer), { code: '42501' });
      },
      'authenticated'
    );
  }));

test('只有本地和测试环境能清空；清空后公开目录和管理员还在，能换一个团队重建', () =>
  withDatabase(installedProject, async db => {
    const admin = await account(db, 'admin');
    const editor = await account(db, 'editor');
    await initialize(db, admin, { environment: 'production' });
    await addMember(db, editor, roles.editor);
    await merge(db, admin, { one: template('cup') });
    const state = async () => [
      await catalogue(db),
      await rows(db, 'SELECT * FROM rx_team.members ORDER BY user_id'),
      await rows(db, 'SELECT * FROM rx_team.records')
    ];
    const before = await state();
    const wipe = (teamId = team) => db.query('SELECT media_private.workbench_wipe($1)', [teamId]);
    await assert.rejects(wipe(), { code: '55000', message: '只有本地和测试环境能清空工作台，这个是 production' });
    assert.deepEqual(await state(), before);

    for (const environment of ['local', 'test']) {
      await db.query('UPDATE media_private.workbench SET environment = $1', [environment]);
      await assert.rejects(wipe('other'), { code: '55000' });
      await db.exec('BEGIN');
      await wipe();
      assert.deepEqual(await catalogue(db), before[0]);
      for (const table of [
        'rx_team.teams',
        'rx_team.members',
        'rx_team.records',
        'rx_team.commits',
        'admin_private.workspaces',
        'public.admin_audit',
        'media_private.workbench',
        'media_private.workbench_environments'
      ])
        assert.deepEqual(await rows(db, `SELECT * FROM ${table}`), [], table);
      assert.equal(
        await value(db, 'SELECT enabled FROM public.media_admin_memberships WHERE user_id = $1', [admin]),
        true
      );
      await db.exec(environment === 'test' ? 'COMMIT' : 'ROLLBACK');
    }

    assert.equal(await initialize(db, admin, { teamId: 'aiao-media-2' }), true);
    assert.deepEqual((await memberOf(db, admin, 'aiao-media-2')).permissions, roles.admin);
    // 新主干还是空的，公开目录先留着，第一次合并接着原来的修订号
    assert.deepEqual(await catalogue(db), before[0]);
    await merge(db, admin, { one: template('cup', { name: '新标题' }) }, { teamId: 'aiao-media-2' });
    assert.equal((await catalogue(db)).cup.revision, 2);
    assert.deepEqual(await problems(db), []);
  }));

test('已经启用了一个工作台，不能再启用另一个；没建好的也不能启用', () =>
  withDatabase(installedProject, async db => {
    await assert.rejects(db.query(`SELECT media_private.workbench_activate('nobody', 'media', 'test')`), {
      code: '55000',
      message: '工作台 nobody/media 还没有建好，先运行初始化'
    });
    const admin = await account(db, 'admin');
    await initialize(db, admin);
    await assert.rejects(initialize(db, admin, { teamId: 'other' }), {
      code: '55000',
      message: `已经启用了工作台 ${team}/media（test），先回退或清空它`
    });
    // 环境第一次启用时就定了，回退也不改
    const environment = {
      code: '55000',
      message: `工作台 ${team}/media 第一次启用时的环境是 test，不能改成 local`
    };
    await assert.rejects(initialize(db, admin, { environment: 'local' }), environment);
    await rollback(db);
    await install(db);
    await assert.rejects(initialize(db, admin, { environment: 'local' }), environment);
    assert.equal(await initialize(db, admin), true);
    await assert.rejects(initialize(db, admin, { environment: 'production' }), { code: '55000' });
  }));

test('产品的 SQL 装好以后，协作包自己的核对照样通过；只重跑协作包的安装，也不会换掉产品改过的部分', () =>
  withDatabase(installedProject, async db => {
    await initialize(db, await account(db, 'admin'));
    assert.deepEqual(await packageDeviations(db), []);
    await installPackage(db);
    assert.deepEqual(await problems(db), []);
  }));

test('0.0.33 的协作包装过的库：它留下的空表不碰，重装以后两边的核对都通过', () =>
  withDatabase(installedProject, async db => {
    const admin = await account(db, 'admin');
    await initialize(db, admin);
    await merge(db, admin, { one: template('cup') });
    // 协作包 0.1.0 不再建这张表，也不删旧的。写法与 0.0.33 的迁移 202612200290 相同
    await db.exec(`
      CREATE TABLE admin_private.catalog_item_ids (
        entity_id text PRIMARY KEY,
        team_id text NOT NULL,
        app_id text NOT NULL,
        FOREIGN KEY (team_id, app_id) REFERENCES admin_private.workspaces(team_id, app_id) ON DELETE CASCADE
      );
      REVOKE ALL ON admin_private.catalog_item_ids FROM PUBLIC, anon, authenticated, admin_collaboration;
      ALTER TABLE admin_private.catalog_item_ids ENABLE ROW LEVEL SECURITY;
    `);
    const before = await catalogue(db);

    await run(db, workbenchSource('name-guard.sql'));
    await install(db);
    assert.deepEqual(await problems(db), []);
    assert.deepEqual(await catalogue(db), before);
    assert.deepEqual(await rows(db, 'SELECT * FROM admin_private.catalog_item_ids'), []);
  }));
