/** 工作台的成员规则（MEDIA-US-210 AC1～AC9 的 SQL 部分）。 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import {
  account,
  addMember,
  as,
  initialize,
  install,
  installedProject,
  memberOf,
  roles,
  rollback,
  rows,
  setDisabled,
  setPermissions,
  team,
  value
} from './workbench-fixture.mjs';

/** 初始化好的工作台，跑完关掉。 */
async function withWorkbench(work, prepare = async () => undefined) {
  const db = await installedProject();
  try {
    const admin = await account(db, 'admin');
    const extra = await prepare(db);
    await initialize(db, admin);
    await work(db, admin, extra);
  } finally {
    await db.close();
  }
}
const oldAdmin = (db, user) =>
  value(db, 'SELECT enabled FROM public.media_admin_memberships WHERE user_id = $1', [user]);
const add = (db, user, permissions = roles.editor) =>
  value(db, 'SELECT public.media_console_add_member($1, $2)', [user, permissions]);
const adjustCredits = (db, user) =>
  db.query(`SELECT public.media_console_credit_adjust($1, 5, '补偿', $2)`, [user, randomUUID()]);
const invite = db =>
  db.query(`SELECT public.rx_team_invite($1, $2, 'new@example.test', '{read}', $3)`, [
    team,
    randomUUID(),
    Date.now() + 86_400_000
  ]);
const audit = db =>
  rows(
    db,
    `SELECT actor_id AS actor, action, details->'details'->>'userId' AS target FROM public.admin_audit
     WHERE action <> 'bootstrap' ORDER BY seq`
  );
const denied = { code: '42501' };

test('初始化时已启用的旧管理员都成为管理员成员；撤掉管理权限后旧管理员表随之停用', () =>
  withWorkbench(
    async (db, admin, { second, retired }) => {
      assert.deepEqual((await memberOf(db, second)).permissions, roles.admin);
      assert.equal(await memberOf(db, retired), undefined);
      assert.deepEqual(
        [await oldAdmin(db, admin), await oldAdmin(db, second), await oldAdmin(db, retired)],
        [true, true, false]
      );
      await as(db, second, () => adjustCredits(db, second));
      await as(db, admin, () => setPermissions(db, second, roles.editor));
      assert.equal(await oldAdmin(db, second), false);
      await as(db, second, () => assert.rejects(adjustCredits(db, second), denied));
      await as(db, admin, () => setPermissions(db, second, roles.admin));
      assert.equal(await oldAdmin(db, second), true);
    },
    async db => {
      const second = await account(db, 'second', { admin: true });
      const retired = await account(db, 'retired', { admin: true });
      await db.query('UPDATE public.media_admin_memberships SET enabled = false WHERE user_id = $1', [retired]);
      return { second, retired };
    }
  ));

test('首名管理员的邮箱没验证或账号已停用，初始化被拒，什么都没启用', async () => {
  const db = await installedProject();
  try {
    const disabled = await account(db, 'disabled', { disabled: true });
    await assert.rejects(initialize(db, disabled), { code: '23514' });
    assert.deepEqual(await rows(db, 'SELECT * FROM media_private.workbench'), []);

    const unverified = await account(db, 'unverified', { verified: false, admin: true });
    const admin = await account(db, 'admin');
    await assert.rejects(initialize(db, admin, { teamId: 'second' }), error => {
      assert.equal(error.code, '23514');
      assert.match(error.message, new RegExp(`邮箱没验证.*${unverified}`));
      return true;
    });
    assert.deepEqual(await rows(db, 'SELECT * FROM media_private.workbench'), []);
  } finally {
    await db.close();
  }
});

test('添加成员：直接加入，移出以后还能再加；操作记录里是添加他的那位管理员', () =>
  withWorkbench(async (db, admin) => {
    const user = await account(db, 'user');
    const added = await as(db, admin, () => add(db, user));
    assert.deepEqual(added, {
      userId: user,
      email: 'user@example.test',
      permissions: roles.editor,
      role: 'editor',
      generation: 1
    });
    await as(db, user, async () =>
      assert.deepEqual(
        (await rows(db, 'SELECT scope FROM public.rx_caller_grants()')).map(row => row.scope),
        [`team:${team}`, `team:${team}:app:media`, `user:${user}`]
      )
    );
    await as(db, admin, () => assert.rejects(add(db, user), { code: 'PT409', detail: 'already_member' }));

    await as(db, admin, () => setPermissions(db, user, []));
    assert.equal((await memberOf(db, user)).active, false);
    // 移出期间换了邮箱
    await db.query(`UPDATE auth.users SET email = ' New@Example.test ' WHERE id = $1`, [user]);
    const again = await as(db, admin, () => add(db, user, roles.admin));
    assert.deepEqual([again.role, again.email], ['admin', 'new@example.test']);
    assert.equal(await oldAdmin(db, user), true);

    assert.deepEqual(await audit(db), Array(3).fill({ actor: admin, action: 'member', target: user }));
  }));

test('添加成员：邮箱没验证、已停用、不存在的账号和预设以外的角色都被拒，不留下成员行', () =>
  withWorkbench(async (db, admin) => {
    const user = await account(db, 'user');
    const banned = await account(db, 'banned');
    await db.query(`UPDATE auth.users SET banned_until = now() + interval '1 day' WHERE id = $1`, [banned]);
    const cases = [
      [
        await account(db, 'unverified', { verified: false }),
        roles.editor,
        { code: '23514', detail: 'email_unverified' }
      ],
      [await account(db, 'disabled', { disabled: true }), roles.editor, { code: '23514', detail: 'account_disabled' }],
      [banned, roles.editor, { code: '23514', detail: 'account_disabled' }],
      [randomUUID(), roles.editor, { code: 'PT404' }],
      [user, ['read', 'manage'], { code: '22023', detail: 'role_invalid' }],
      [user, [], { code: '22023', detail: 'role_invalid' }],
      [user, null, { code: '22023', detail: 'role_invalid' }]
    ];
    for (const [target, permissions, expected] of cases)
      await as(db, admin, () => assert.rejects(add(db, target, permissions), expected));
    assert.equal(await value(db, 'SELECT count(*)::int FROM rx_team.members'), 1);
  }));

test('没启用工作台时不能添加成员，管理员照常用运营页', async () => {
  const db = await installedProject();
  try {
    const admin = await account(db, 'admin', { admin: true });
    const user = await account(db, 'user');
    await as(db, admin, async () => {
      await assert.rejects(add(db, user), { code: 'PT409', detail: 'workbench_inactive' });
      await adjustCredits(db, user);
    });
  } finally {
    await db.close();
  }
});

test('不是管理员的成员和外人不能添加、改权限、邀请，也不能直接写表；管理员也不能邀请', () =>
  withWorkbench(async (db, admin) => {
    const editor = await account(db, 'editor');
    const user = await account(db, 'user');
    await addMember(db, editor, roles.editor);
    for (const caller of [editor, user])
      await as(db, caller, async () => {
        await assert.rejects(add(db, user), denied);
        await assert.rejects(setPermissions(db, editor, roles.admin), denied);
        await assert.rejects(invite(db), denied);
      });
    await as(db, admin, () => assert.rejects(invite(db), denied));
    for (const caller of [editor, admin])
      await as(db, caller, async () => {
        await assert.rejects(db.query(`UPDATE rx_team.members SET permissions = '{read}'`), denied);
        await assert.rejects(db.query('DELETE FROM rx_team.invitations'), denied);
      });
    assert.deepEqual(await rows(db, 'SELECT * FROM rx_team.invitations'), []);
    assert.deepEqual((await memberOf(db, editor)).permissions, roles.editor);
  }));

test('团队的写函数逐个试：不是管理员的成员和外人都调不动，手上有还有效的邀请也一样；只有退出自己可以', () =>
  withWorkbench(async (db, admin) => {
    const editor = await account(db, 'editor');
    const visitor = await account(db, 'visitor');
    await addMember(db, editor, roles.editor);
    const token = 'invitation-token';
    // 页面上建不了邀请，由属主直接放进去：有这么一条，接受和拒绝才走得到最后一步
    const invitation = (name, permissions) =>
      value(
        db,
        `INSERT INTO rx_team.invitations
           (team_id, id, email, permissions, inviter_id, token_hash, version, expires_at, state)
         VALUES ($1, $2, $3, $4, $5, encode(sha256(convert_to($6, 'UTF8')), 'hex'), 1, $7, 'pending')
         RETURNING id`,
        [team, randomUUID(), `${name}@example.test`, permissions, admin, token, Date.now() + 86_400_000]
      );
    const callers = [
      [editor, await invitation('editor', roles.admin)],
      [visitor, await invitation('visitor', roles.editor)]
    ];
    /** 每个写函数怎么调。上游多出一个而这里没有，下面的名单就对不上。 */
    const calls = {
      rx_team_invitation_accept: (_caller, id) => [team, id, token],
      rx_team_invitation_decline: (_caller, id) => [team, id, token],
      rx_team_invitation_revoke: (_caller, id) => [team, id, 1],
      rx_team_invite: () => [team, randomUUID(), 'new@example.test', ['read'], Date.now() + 86_400_000],
      rx_team_set_permissions: caller => [team, caller, roles.admin, caller === editor ? 1 : 0]
    };
    const writers = await rows(
      db,
      `SELECT proname AS name FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND starts_with(proname, 'rx_team_')
         AND provolatile = 'v' AND has_function_privilege('authenticated', oid, 'EXECUTE') ORDER BY 1`
    );
    assert.deepEqual(
      writers.map(({ name }) => name),
      [...Object.keys(calls), 'rx_team_leave'].sort()
    );
    const state = async () => [
      await rows(db, 'SELECT * FROM rx_team.members ORDER BY user_id'),
      await rows(db, 'SELECT * FROM rx_team.invitations ORDER BY id')
    ];
    const before = await state();
    const call = (name, args) =>
      db.query(`SELECT public.${name}(${args.map((_, index) => `$${index + 1}`).join(', ')})`, args);
    for (const [caller, id] of callers)
      await as(db, caller, async () => {
        for (const [name, args] of Object.entries(calls))
          await assert.rejects(call(name, args(caller, id)), denied, name);
      });
    assert.deepEqual(await state(), before);

    // 退出只会少权限，成员自己就能做；不是成员的没有可退的
    await as(db, visitor, () => assert.rejects(call('rx_team_leave', [team]), denied));
    await as(db, editor, () => call('rx_team_leave', [team]));
    assert.equal((await memberOf(db, editor)).active, false);
    await as(db, editor, async () => assert.deepEqual(await rows(db, 'SELECT * FROM public.admin_workspaces'), []));
  }));

test('其他管理员都登录不了时，不能撤掉、降级最后一名，他自己也不能退出', () =>
  withWorkbench(async (db, admin) => {
    const second = await account(db, 'second');
    await addMember(db, second, roles.admin);
    const refused = { code: '22023', message: 'state', detail: /whose account can sign in/ };
    const lockedOut = [
      () => setDisabled(db, second, true),
      () => db.query(`UPDATE auth.users SET banned_until = now() + interval '1 day' WHERE id = $1`, [second]),
      () => db.query('UPDATE auth.users SET email_confirmed_at = NULL WHERE id = $1', [second])
    ];
    for (const lock of lockedOut) {
      await lock();
      await as(db, admin, async () => {
        await assert.rejects(setPermissions(db, admin, roles.editor), refused);
        await assert.rejects(setPermissions(db, admin, []), refused);
        await assert.rejects(db.query('SELECT public.rx_team_leave($1)', [team]), refused);
      });
      assert.deepEqual((await memberOf(db, admin)).permissions, roles.admin);
      assert.equal(await oldAdmin(db, admin), true);
      await setDisabled(db, second, false);
      await db.query('UPDATE auth.users SET banned_until = NULL, email_confirmed_at = now() WHERE id = $1', [second]);
    }
    await as(db, admin, () => setPermissions(db, admin, roles.editor));
    assert.equal(await oldAdmin(db, admin), false);
  }));

test('撤掉角色以后，读工作台、团队频道、改成员和调积分都被拒', () =>
  withWorkbench(async (db, admin) => {
    const user = await account(db, 'user');
    await as(db, admin, () => add(db, user, roles.admin));
    const readable = async () => [
      (await rows(db, 'SELECT * FROM public.admin_workspaces')).length,
      (await rows(db, 'SELECT * FROM public.rx_team_members($1)', [team])).length
    ];
    await as(db, user, async () => {
      assert.deepEqual(await readable(), [1, 2]);
      await adjustCredits(db, user);
    });
    await as(db, admin, () => setPermissions(db, user, []));
    await as(db, user, async () => {
      assert.deepEqual(await readable(), [0, 0]);
      // 团队频道按授权快照放行
      assert.deepEqual(
        (await rows(db, 'SELECT scope FROM public.rx_caller_grants()')).map(row => row.scope),
        [`user:${user}`]
      );
      await assert.rejects(adjustCredits(db, user), denied);
      await assert.rejects(setPermissions(db, admin, []), denied);
      await assert.rejects(add(db, user, roles.admin), denied);
    });
  }));

test('停用的管理员进不了后台，个人分区还在；恢复以后照常', () =>
  withWorkbench(async (db, admin) => {
    const second = await account(db, 'second');
    await addMember(db, second, roles.admin);
    await setDisabled(db, second, true);
    await as(db, second, async () => {
      await assert.rejects(db.query('SELECT public.media_console_identity()'), denied);
      await assert.rejects(adjustCredits(db, second), denied);
      await assert.rejects(setPermissions(db, admin, roles.viewer), denied);
      await assert.rejects(db.query('SELECT public.rx_team_leave($1)', [team]), denied);
      assert.deepEqual(await rows(db, 'SELECT * FROM public.admin_workspaces'), []);
      assert.deepEqual(await rows(db, 'SELECT scope FROM public.rx_caller_grants()'), [{ scope: `user:${second}` }]);
    });
    await setDisabled(db, second, false);
    await as(db, second, async () => assert.equal((await rows(db, 'SELECT * FROM public.admin_workspaces')).length, 1));
  }));

test('每种角色都认得出来；没有角色、停用、邮箱没验证的为空', () =>
  withWorkbench(async (db, admin) => {
    const roleOf = async user => {
      await db.query("SELECT set_config('request.jwt.claim.sub', $1, false)", [user]);
      return value(db, 'SELECT media_private.console_role()');
    };
    assert.equal(await roleOf(admin), 'admin');
    for (const [role, permissions] of [...Object.entries(roles), ['custom', ['read', 'merge']]]) {
      const user = await account(db, `role-${role}`);
      await addMember(db, user, permissions);
      assert.equal(await roleOf(user), role);
      await setDisabled(db, user, true);
      assert.equal(await roleOf(user), null);
      await setDisabled(db, user, false);
      await db.query('UPDATE auth.users SET email_confirmed_at = NULL WHERE id = $1', [user]);
      assert.equal(await roleOf(user), null);
    }
    assert.equal(await roleOf(await account(db, 'nobody')), null);
    // 编辑者确认得了自己的身份，运营函数仍然只给管理员
    const editor = await account(db, 'editor');
    await addMember(db, editor, roles.editor);
    await as(db, editor, async () => {
      assert.equal((await value(db, 'SELECT public.media_console_identity()')).userId, editor);
      await assert.rejects(adjustCredits(db, editor), denied);
      await assert.rejects(db.query('SELECT public.media_console_audit()'), denied);
    });
  }));

test('是不是管理员只看有没有「管理」：自定义的一组带着它，后台角色、旧管理员表和运营函数都认', () =>
  withWorkbench(async (db, admin) => {
    const custom = [
      ['read', 'merge'],
      ['read', 'manage'],
      ['read', 'edit', 'review', 'merge', 'manage']
    ];
    for (const permissions of [...Object.values(roles), ...custom]) {
      const user = await account(db, permissions.join('-'));
      await addMember(db, user, roles.viewer);
      await as(db, admin, () => setPermissions(db, user, permissions));
      const manages = permissions.includes('manage');
      await as(db, user, async () => {
        const { role } = await value(db, 'SELECT public.media_console_account()');
        assert.equal(role === 'admin', manages, `${permissions}：${role}`);
        if (manages) await adjustCredits(db, user);
        else await assert.rejects(adjustCredits(db, user), denied);
      });
      assert.equal((await oldAdmin(db, user)) ?? false, manages, `${permissions}`);
    }
  }));

test('账号已经删掉、令牌还没过期：身份和角色都拒绝，不返回空值', () =>
  withWorkbench(async db => {
    const user = await account(db, 'gone');
    await db.query('DELETE FROM public.media_workspaces WHERE owner_id = $1', [user]);
    await db.query('DELETE FROM auth.users WHERE id = $1', [user]);
    for (const name of ['media_console_identity', 'media_console_account'])
      await assert.rejects(
        as(db, user, () => value(db, `SELECT public.${name}()`)),
        denied,
        name
      );
  }));

test('应急指定管理员：只有数据库属主能执行，两边都留下操作记录', () =>
  withWorkbench(async (db, admin) => {
    const viewer = await account(db, 'viewer');
    await addMember(db, viewer, roles.viewer);
    const newcomer = await account(db, 'newcomer');
    const appoint = user => db.query('SELECT media_private.workbench_appoint_admin($1)', [user]);
    await setDisabled(db, admin, true);

    for (const role of ['authenticated', 'service_role', 'admin_collaboration'])
      await as(db, admin, () => assert.rejects(appoint(newcomer), denied), role);
    await assert.rejects(appoint(admin), { code: '23514' });
    await assert.rejects(appoint(randomUUID()), { code: '23514' });

    for (const user of [newcomer, viewer]) {
      await appoint(user);
      assert.deepEqual((await memberOf(db, user)).permissions, roles.admin);
      assert.equal(await oldAdmin(db, user), true);
      await as(db, user, () => adjustCredits(db, user));
    }
    assert.deepEqual(await audit(db), [
      { actor: 'deploy:emergency', action: 'add_member', target: newcomer },
      { actor: 'deploy:emergency', action: 'add_member', target: viewer }
    ]);
    assert.deepEqual(
      await rows(
        db,
        `SELECT target_id, after_data->'enabled' AS enabled FROM public.media_admin_audit WHERE action = 'trusted-membership' ORDER BY id`
      ),
      [
        { target_id: newcomer, enabled: true },
        { target_id: viewer, enabled: true }
      ]
    );
    // 成员表里已经是管理员、只是旧管理员表被别处改掉的，也能救回来
    await db.query('UPDATE public.media_admin_memberships SET enabled = false WHERE user_id = $1', [viewer]);
    await appoint(viewer);
    assert.equal(await oldAdmin(db, viewer), true);
  }));

test('回退期间浏览器改不了成员；期间撤掉的管理员，重新启用后不会变回来', () =>
  withWorkbench(async (db, admin) => {
    const second = await account(db, 'second');
    const third = await account(db, 'third');
    await addMember(db, second, roles.admin);
    await rollback(db);
    await as(db, admin, () => assert.rejects(setPermissions(db, second, roles.viewer), denied));

    // 旧管理员表这时重新说了算：撤掉一个，新加一个
    await db.query('UPDATE public.media_admin_memberships SET enabled = false WHERE user_id = $1', [second]);
    await db.query('INSERT INTO public.media_admin_memberships (user_id) VALUES ($1)', [third]);
    await as(db, second, () => assert.rejects(adjustCredits(db, second), denied));
    await as(db, third, () => adjustCredits(db, third));

    await install(db);
    await initialize(db, admin);
    assert.deepEqual((await memberOf(db, second)).permissions, roles.merger);
    assert.deepEqual((await memberOf(db, third)).permissions, roles.admin);
    assert.deepEqual(
      [await oldAdmin(db, admin), await oldAdmin(db, second), await oldAdmin(db, third)],
      [true, false, true]
    );

    // 首名管理员也一样，主干上还没有内容时也算启用过；他停用了不挡别人重新启用
    await rollback(db);
    await db.query('UPDATE public.media_admin_memberships SET enabled = false WHERE user_id = $1', [admin]);
    await setDisabled(db, admin, true);
    await install(db);
    await initialize(db, admin);
    assert.deepEqual((await memberOf(db, admin)).permissions, roles.merger);
    assert.deepEqual([await oldAdmin(db, admin), await oldAdmin(db, third)], [false, true]);
  }));
