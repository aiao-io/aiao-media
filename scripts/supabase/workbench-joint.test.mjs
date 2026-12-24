/**
 * 联合部署里的工作台（MEDIA-US-009、MEDIA-US-209、MEDIA-US-210 联合部署部分的 SQL 与命令行）。
 *
 * 平台的表、权限函数和令牌都是替身：证明的是产品自己的判断，不是平台的行为。
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { runCommand } from '../../apps/workbench/src/commands.ts';
import { describe } from '../../apps/workbench/src/refusal.ts';
import { serveDatabase } from '../../apps/workbench/test/database.ts';
import { buildJointUpgrade } from './build-production-supabase-bundle.mjs';
import { bindVariables, foreignTokens, grant, joinTenant, mediaSso, revoke, useClaims } from './platform-standin.mjs';
import {
  account,
  as,
  initialize,
  install,
  jointProject,
  memberOf,
  merge,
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

const denied = { code: '42501' };
const missing = { code: 'PT404' };

/** 组织里的一个账号，有媒体的哪些平台权限由 `actions` 写明。 */
async function person(db, name, actions, state) {
  const user = await account(db, name, state);
  await joinTenant(db, user);
  for (const action of actions) await grant(db, user, action);
  return user;
}
/**
 * 联合部署的几种账号。owner、peer、editor 都有平台的管理权限，manager 只有管理权限、不能用媒体；
 * member 只能用，colleague 没开通媒体，outsider 是别的应用的账号。
 */
async function seedPeople(db) {
  return {
    owner: await person(db, 'owner', ['use', 'admin']),
    peer: await person(db, 'peer', ['use', 'admin']),
    editor: await person(db, 'editor', ['use', 'admin']),
    manager: await person(db, 'manager', ['admin']),
    member: await person(db, 'member', ['use']),
    colleague: await person(db, 'colleague', []),
    outsider: await account(db, 'outsider')
  };
}
/** 初始化好的联合部署，owner 是首名管理员。 */
async function withWorkbench(work) {
  const db = await jointProject();
  try {
    const people = await seedPeople(db);
    await initialize(db, people.owner);
    await work(db, people);
  } finally {
    await db.close();
  }
}

const call = (db, name, ...args) =>
  value(db, `SELECT public.media_console_${name}(${args.map((_, index) => `$${index + 1}`).join(', ')})`, args);
const add = (db, user, permissions = roles.editor) => call(db, 'add_member', user, permissions);
const emails = async (db, candidates = false) =>
  (await value(db, 'SELECT public.media_console_users(p_candidates => $1)', [candidates])).users.map(user =>
    user.email.replace('@example.test', '')
  );
const oldAdmin = (db, user) =>
  value(db, 'SELECT enabled FROM public.media_admin_memberships WHERE user_id = $1', [user]);
const problems = async db =>
  (await rows(db, 'SELECT p FROM media_private.workbench_problems() AS p')).map(row => row.p);
/** 只重放迁移，不跑 media-sso.sql。 */
async function replayMigrations(db) {
  for (const file of ['034-workbench-foundation.sql', '035-console-operations.sql'])
    await db.exec(await readFile(new URL(`../../infra/supabase/migrations/${file}`, import.meta.url), 'utf8'));
}

/** 这个账号什么也做不了：读不到工作台，没有团队的授权，运营函数和改成员都被拒。 */
async function assertShutOut(db, user, { identity = true } = {}) {
  const generation = (await memberOf(db, user))?.generation ?? 0;
  await as(db, user, async () => {
    if (identity)
      for (const name of ['identity', 'account']) await assert.rejects(call(db, name), denied, `media_console_${name}`);
    else assert.equal((await call(db, 'account')).role, null);
    for (const relation of ['admin_workspaces', 'admin_schemas', 'admin_members', 'admin_audit_events', 'rx_team_refs'])
      assert.deepEqual(await rows(db, `SELECT * FROM public.${relation}`), [], relation);
    assert.deepEqual(await rows(db, 'SELECT * FROM public.rx_team_members($1)', [team]), []);
    assert.deepEqual(await rows(db, 'SELECT scope FROM public.rx_caller_grants()'), [{ scope: `user:${user}` }]);
    await assert.rejects(emails(db), denied);
    await assert.rejects(add(db, user), denied);
    // 带着现在的权限代次，拒绝才说明是调用者不够格
    await assert.rejects(
      db.query('SELECT public.rx_team_set_permissions($1, $2, $3, $4)', [team, user, roles.admin, generation]),
      denied
    );
  });
}

test('联合部署的命令行：没有平台权限的旧管理员不加为成员，跳过的写在日志里，不挡住启用', async () => {
  const database = await serveDatabase(await jointProject());
  const lines = [];
  const command = async (name, env = {}) => {
    lines.length = 0;
    await runCommand([name], {
      env: {
        ADMIN_OWNER_DATABASE_URL: database.url('postgres'),
        ADMIN_DATABASE_URL: database.url('admin_collaboration'),
        ADMIN_TEAM_ID: team,
        MEDIA_WORKBENCH_ENVIRONMENT: 'test',
        ...env
      },
      log: line => lines.push(line)
    });
    return lines.join('\n');
  };
  const refusal = (name, env) =>
    command(name, env).then(
      () => assert.fail('没有被拒绝'),
      error => describe(error)
    );
  const skipped = output => /没有媒体的管理权限，没有加为成员：(.*)/.exec(output)?.[1].split('、').sort();
  try {
    const people = await database.exclusive(async db => {
      await db.exec('ALTER ROLE admin_collaboration LOGIN');
      const { owner, member } = await seedPeople(db);
      return {
        owner,
        member,
        // 合并账号库之前就在旧管理员表里的人
        second: await person(db, 'second', ['admin'], { admin: true }),
        former: await person(db, 'former', ['use'], { admin: true }),
        stranger: await account(db, 'stranger', { admin: true, verified: false })
      };
    });
    const teams = () => database.exclusive(db => value(db, 'SELECT count(*)::int FROM rx_team.teams'));

    assert.match(
      await refusal('init', { ADMIN_INITIAL_USER_ID: people.member }),
      new RegExp(`账号 ${people.member} 已停用，或在平台上没有媒体的管理权限，不能当管理员`)
    );
    assert.equal(await teams(), 0);

    const output = await command('init', { ADMIN_INITIAL_USER_ID: people.owner });
    assert.deepEqual(skipped(output), [people.former, people.stranger].sort());
    assert.doesNotMatch(output, /stranger@|former@/);
    await database.exclusive(async db => {
      for (const user of [people.owner, people.second]) {
        assert.deepEqual((await memberOf(db, user)).permissions, roles.admin);
        assert.equal(await oldAdmin(db, user), true);
      }
      for (const user of [people.former, people.stranger]) {
        assert.equal(await memberOf(db, user), undefined);
        assert.equal(await oldAdmin(db, user), false);
      }
      assert.deepEqual(await problems(db), []);
    });
    assert.equal(skipped(await command('init', { ADMIN_INITIAL_USER_ID: people.owner })), undefined);
    assert.match(await command('verify'), /核对全部通过/);

    assert.match(
      await refusal('reappoint-admin', { ADMIN_MEMBER_USER_ID: people.member }),
      /在平台上没有媒体的管理权限，不能指定为管理员/
    );
    await command('rollback');
    await command('install');
    // 还是成员、只是平台权限收回了的，不算「没有加为成员」
    await database.exclusive(db => revoke(db, people.second, 'admin'));
    assert.equal(skipped(await command('init', { ADMIN_INITIAL_USER_ID: people.owner })), undefined);
  } finally {
    await database.close();
  }
});

test('启用之前平台管理员都能用后台；启用以后只有成员能用，其余的角色为空', async () => {
  const db = await jointProject();
  try {
    const { owner, peer, editor, manager, member } = await seedPeople(db);
    for (const user of [owner, peer, editor, manager])
      await as(db, user, async () => {
        const { role, workbench } = await call(db, 'account');
        assert.deepEqual([role, workbench], ['admin', false]);
        assert.deepEqual(await emails(db), ['editor', 'manager', 'member', 'owner', 'peer']);
      });
    await as(db, member, () => assert.rejects(call(db, 'identity'), denied));

    await initialize(db, owner);
    await as(db, owner, async () => {
      const { role, workbench } = await call(db, 'account');
      assert.deepEqual([role, workbench], ['admin', true]);
      assert.deepEqual(await emails(db), ['editor', 'manager', 'member', 'owner', 'peer']);
      assert.deepEqual(await emails(db, true), ['editor', 'manager', 'owner', 'peer']);
    });
    // 令牌和平台权限都对，只是还没加为成员
    for (const user of [peer, manager]) await assertShutOut(db, user, { identity: false });
    await as(db, peer, () => assert.rejects(call(db, 'credentials'), denied));
  } finally {
    await db.close();
  }
});

test('添加成员：只收有平台管理权限的，没有的说明原因，组织外的与不存在的回答相同', () =>
  withWorkbench(async (db, { owner, peer, editor, manager, member, colleague, outsider }) => {
    await as(db, owner, async () => {
      await assert.rejects(add(db, member), { code: '23514', detail: 'platform_permission_missing' });
      for (const target of [colleague, outsider, randomUUID()]) await assert.rejects(add(db, target), missing);
    });
    assert.equal(await value(db, 'SELECT count(*)::int FROM rx_team.members'), 1);

    // 停用和邮箱照旧先查
    await db.query('UPDATE auth.users SET email_confirmed_at = NULL WHERE id = $1', [peer]);
    await as(db, owner, () => assert.rejects(add(db, peer), { code: '23514', detail: 'email_unverified' }));
    await db.query('UPDATE auth.users SET email_confirmed_at = now() WHERE id = $1', [peer]);

    await as(db, owner, async () => {
      assert.equal((await add(db, peer, roles.admin)).role, 'admin');
      assert.equal((await add(db, manager, roles.admin)).role, 'admin');
      assert.equal((await add(db, editor)).role, 'editor');
    });
    // 不能用媒体的管理员也能用工作台
    await as(db, manager, async () => {
      assert.deepEqual(await emails(db, true), ['editor', 'manager', 'owner', 'peer']);
      assert.equal((await rows(db, 'SELECT * FROM public.admin_workspaces')).length, 1);
      assert.equal((await rows(db, 'SELECT * FROM public.rx_team_members($1)', [team])).length, 4);
    });
    // 编辑者有平台的管理权限，运营页仍然不归他
    await as(db, editor, async () => {
      assert.equal((await call(db, 'account')).role, 'editor');
      await assert.rejects(emails(db), denied);
      await assert.rejects(call(db, 'credentials'), denied);
    });
    // 停用不了的是工作台的管理员，不是所有有平台权限的人
    const disable = target => call(db, 'set_account', target, 0, true, randomUUID());
    await as(db, owner, async () => {
      for (const target of [owner, peer]) await assert.rejects(disable(target), { code: '23514' });
      assert.equal((await disable(editor)).account.disabled, true);
    });
    assert.deepEqual(await problems(db), []);
  }));

test('密钥页写明是谁设的；设的人离开组织以后不再给出他的邮箱', () =>
  withWorkbench(async (db, { owner, peer }) => {
    await as(db, owner, () => add(db, peer, roles.admin));
    const id = randomUUID();
    await merge(db, owner, [{ entity: 'ProviderConnection', id, fields: { key: 'main', name: '主连接' } }]);
    await as(db, peer, () => call(db, 'set_credential', id, 'https://api.example.test', 'k'.repeat(20), randomUUID()));
    const setBy = async () => (await as(db, owner, () => call(db, 'credentials'))).connections[0].updatedBy;
    assert.equal((await setBy()).email, 'peer@example.test');
    await db.query('DELETE FROM platform_registry.tenant_memberships WHERE user_id = $1', [peer]);
    assert.equal(await setBy(), null);
  }));

test('从中央、别的应用、别的组织来的令牌，和平台权限被收回的成员，都进不了工作台；恢复以后照常', () =>
  withWorkbench(async (db, { owner }) => {
    const usable = () =>
      as(db, owner, async () => {
        assert.equal((await call(db, 'identity')).userId, owner);
        assert.equal((await rows(db, 'SELECT * FROM public.admin_workspaces')).length, 1);
        assert.ok((await rows(db, 'SELECT scope FROM public.rx_caller_grants()')).length > 1);
      });
    await usable();
    for (const token of Object.values(foreignTokens)) {
      await useClaims(db, token);
      await assertShutOut(db, owner);
    }
    await useClaims(db);
    await revoke(db, owner, 'admin');
    await assertShutOut(db, owner);
    await grant(db, owner, 'admin');
    await usable();
    await as(db, owner, () => setPermissions(db, owner, roles.admin));
  }));

test('最后一名管理员：平台权限被收回的不算数，也不能重新指定', () =>
  withWorkbench(async (db, { owner, peer, member }) => {
    await as(db, owner, () => add(db, peer, roles.admin));
    await revoke(db, peer, 'admin');
    await as(db, owner, async () => {
      for (const permissions of [roles.editor, []])
        await assert.rejects(setPermissions(db, owner, permissions), {
          code: '22023',
          detail: /whose account can sign in/
        });
    });
    const appoint = user => db.query('SELECT media_private.workbench_appoint_admin($1)', [user]);
    for (const role of ['authenticated', 'service_role'])
      await as(db, owner, () => assert.rejects(appoint(owner), denied), role);
    for (const user of [peer, member])
      await assert.rejects(appoint(user), {
        code: '23514',
        message: `账号 ${user} 不存在、邮箱没验证、已停用，或在平台上没有媒体的管理权限，不能指定为管理员`
      });
    await grant(db, peer, 'admin');
    await as(db, owner, () => setPermissions(db, owner, roles.editor));
    await appoint(owner);
    assert.equal(await oldAdmin(db, owner), true);
  }));

test('用户照常推送自己的作品；库里有同步过的记录时，核对不拿平台不认的令牌去试', () =>
  withWorkbench(async (db, { member }) => {
    const draft = { version: 1, state: { document: { type: 'doc', content: [] }, fields: [], values: {} } };
    const pushed = await as(db, member, () =>
      rows(
        db,
        `INSERT INTO public.media_sync_records ("workspaceId", "sourceId", kind, payload)
         SELECT id, $1, 'draft', $2 FROM public.media_workspaces WHERE owner_id = auth.uid() RETURNING id`,
        [randomUUID(), JSON.stringify(draft)]
      )
    );
    assert.equal(pushed.length, 1);
    assert.deepEqual(await problems(db), []);
  }));

test('漏跑 media-sso.sql 时核对说明缺了哪几个函数，命令服务不启动，谁的权限也没有变大', () =>
  withWorkbench(async (db, { owner, peer }) => {
    await replayMigrations(db);
    const expected = [
      'media_private.console_access()',
      'media_private.console_accounts()',
      'media_private.console_admits(uuid)',
      'media_private.console_administrator(uuid)'
    ].map(name => `${name} 不是这种部署的版本`);
    const startup = await as(
      db,
      null,
      () => rows(db, 'SELECT p FROM admin_private.media_startup_problems() AS p'),
      'admin_collaboration'
    );
    const found = startup.map(row => row.p).filter(problem => problem.includes('不是这种部署的版本'));
    assert.deepEqual(found.sort(), expected.sort());
    await assert.rejects(run(db, workbenchSource('95-assertions.sql')), /console_accounts\(\) 不是这种部署的版本/);
    for (const user of [owner, peer]) await as(db, user, () => assert.rejects(call(db, 'identity'), denied));

    await db.exec(await mediaSso());
    await install(db);
    await as(db, owner, async () => assert.equal((await emails(db)).length, 5));
  }));

test('启用着的时候升级，到重跑安装之前没有人多出权限，停写也还在；安装以后照常', () =>
  withWorkbench(async (db, { owner, peer, editor }) => {
    await as(db, owner, () => add(db, editor));
    await merge(db, owner, { one: template('cup') });
    await db.exec(bindVariables((await buildJointUpgrade()).sql));

    for (const user of [peer, editor])
      await as(db, user, async () => {
        assert.equal((await call(db, 'account')).role, null);
        await assert.rejects(emails(db), denied);
      });
    await as(db, owner, async () => {
      assert.equal((await emails(db)).length, 5);
      await assert.rejects(
        db.query(`SELECT public.media_admin_content_self('template', 'cup', 'withdraw', 1, gen_random_uuid())`),
        denied
      );
    });

    await install(db);
    await as(db, editor, async () => assert.equal((await call(db, 'account')).role, 'editor'));
    assert.deepEqual(await problems(db), []);
  }));

test('回退之前按手册的查询收权限：移出过的、从来没加进来的也在里面，回退以后只剩原来的管理员', () =>
  withWorkbench(async (db, people) => {
    const { owner, peer, editor, manager, member } = people;
    const removed = await person(db, 'removed', ['use', 'admin']);
    await as(db, owner, async () => {
      await add(db, peer, roles.admin);
      await add(db, editor);
      await add(db, removed);
    });
    await as(db, owner, () => setPermissions(db, removed, []));
    assert.equal((await memberOf(db, removed)).active, false);

    const manual = await readFile(new URL('../../deploy/self-sso-hosted/rollback.md', import.meta.url), 'utf8');
    const [, query] = manual.match(/```sql\n([\s\S]*?)```/);
    const listed = async () => (await rows(db, query)).map(row => row.id).sort();
    assert.deepEqual(await listed(), [editor, manager, removed].sort());
    for (const user of await listed()) await revoke(db, user, 'admin');
    assert.deepEqual(await listed(), []);

    await rollback(db);
    for (const [user, admin] of [
      [owner, true],
      [peer, true],
      [editor, false],
      [manager, false],
      [removed, false],
      [member, false]
    ])
      await as(db, user, async () => assert.equal(await value(db, 'SELECT public.media_admin_authorized()'), admin));
  }));

test('回退以后又由平台权限决定谁是管理员，不用重跑 media-sso.sql；再启用时权限已收回的不挡路', () =>
  withWorkbench(async (db, { owner, peer, editor }) => {
    await as(db, owner, async () => {
      await add(db, peer, roles.admin);
      await add(db, editor);
    });
    await rollback(db);
    for (const [key, user] of Object.entries({ owner, peer, editor }))
      await as(db, user, async () => {
        assert.deepEqual(await call(db, 'account').then(({ role, workbench }) => [role, workbench]), ['admin', false]);
        // 上一版页面用的那一组也恢复
        assert.equal((await value(db, 'SELECT public.media_sso_admin_account()')).userId, user);
        await db.query(`SELECT public.media_admin_content_self('template', $1, 'save', 0, gen_random_uuid(), $2)`, [
          key,
          JSON.stringify({ id: key })
        ]);
      });

    // 手册要求先在平台上收回编辑者的管理权限，否则回退会让他变成管理员
    for (const user of [peer, editor]) {
      await revoke(db, user, 'admin');
      await as(db, user, async () => {
        await assert.rejects(call(db, 'account'), denied);
        await assert.rejects(emails(db), denied);
      });
    }
    await install(db);
    assert.equal(await initialize(db, owner), true);
    await assertShutOut(db, peer);
    assert.deepEqual(await problems(db), []);
    for (const user of [peer, editor]) await grant(db, user, 'admin');
    await as(db, peer, async () => assert.equal((await call(db, 'account')).role, 'admin'));
    await as(db, editor, () => assert.rejects(emails(db), denied));
  }));
