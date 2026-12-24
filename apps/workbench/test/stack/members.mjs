/** 成员和角色：添加、撤权、停用、每种角色能做什么。 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { people } from './install.mjs';
import {
  account,
  addMember,
  adjustCredits,
  canSubscribe,
  check,
  denied,
  editor,
  isAdministrator,
  owner,
  refusedRun,
  request,
  roles,
  rows,
  rpc,
  run,
  send,
  serviceDatabase,
  serviceRole,
  setDisabled,
  setPermissions,
  signIn,
  teamId,
  value,
  workbenchPath
} from './stack.mjs';
import { template } from './template.mjs';

const memberRole = ({ id }) =>
  value('SELECT permissions FROM rx_team.members WHERE team_id = $1 AND user_id = $2 AND active', [teamId, id]);

check('210 AC3：从没加过的账号能添加、移出、再添加；邮箱没验证和已停用的被拒', async () => {
  const { admin, unverified, disabled } = people;
  people.editor = await account('editor');
  const added = await addMember(admin, people.editor, roles.editor);
  assert.deepEqual([added.role, added.email], ['editor', people.editor.email]);
  assert.equal((await request(workbenchPath, people.editor.token)).status, 200);
  await setPermissions(admin, people.editor, []);
  assert.equal(await memberRole(people.editor), undefined);
  assert.equal((await addMember(admin, people.editor, roles.editor)).role, 'editor');
  await assert.rejects(addMember(admin, people.editor, roles.editor), { code: 'PT409', status: 409 });

  await assert.rejects(addMember(admin, unverified, roles.editor), { code: '23514', details: 'email_unverified' });
  await assert.rejects(addMember(admin, disabled, roles.editor), { code: '23514', details: 'account_disabled' });

  for (const role of ['reviewer', 'merger', 'viewer']) {
    people[role] = await account(role);
    await addMember(admin, people[role], roles[role]);
  }
});

check('210 AC4：非管理员添加成员、改权限、邀请都被拒，浏览器写不了邀请表，管理员也不能邀请', async () => {
  const { admin, merger, visitor } = people;
  const invite = caller =>
    rpc(caller, 'rx_team_invite', {
      p_team_id: teamId,
      p_invitation_id: randomUUID(),
      p_email: 'new@example.test',
      p_permissions: ['read'],
      p_expires_at: Date.now() + 86_400_000
    });
  for (const caller of [people.editor, merger, visitor]) {
    await assert.rejects(addMember(caller, visitor, roles.editor), denied);
    await assert.rejects(setPermissions(caller, caller, roles.admin), denied);
    await assert.rejects(invite(caller), denied);
  }
  await assert.rejects(invite(admin), denied);
  for (const { client } of [people.editor, admin]) {
    // 接口只开放 public，团队的表根本不在里面
    const written = await client.schema('rx_team').from('invitations').insert({ team_id: teamId });
    assert.equal(written.status, 406);
    assert.ok((await client.from('rx_team_invitations').insert({ team_id: teamId })).error);
  }
  assert.deepEqual(await rows('SELECT * FROM rx_team.invitations'), []);
});

check('210 AC5：其他管理员的账号都停用时，不能撤掉或降级最后一名管理员', async () => {
  const { admin, legacy } = people;
  await setPermissions(admin, legacy, roles.admin);
  await setDisabled(legacy, true);
  for (const permissions of [[], roles.editor])
    await assert.rejects(setPermissions(admin, admin, permissions), { code: '22023', message: 'state' });
  await assert.rejects(rpc(admin, 'rx_team_leave', { p_team_id: teamId }), { code: '22023', message: 'state' });
  assert.deepEqual(await memberRole(admin), roles.admin);
  assert.equal(await isAdministrator(admin), true);
  await setDisabled(legacy, false);
});

check('210 AC6：撤权之后，读工作台、订阅团队频道、发命令、直接调团队函数和调积分都被拒', async () => {
  const { admin } = people;
  const helper = await account('helper');
  await addMember(admin, helper, roles.admin);
  const visible = async () => (await helper.client.from('admin_workspaces').select()).data.length;
  assert.equal(await visible(), 1);
  assert.equal(await canSubscribe(helper), true);
  assert.equal((await request(workbenchPath, helper.token)).status, 200);
  await adjustCredits(helper);
  // 两半命令接口各发一条，撤权之前都成功
  const desk = editor(helper);
  const branch = await desk.edit('撤权之前推送的', { 'left-behind': template('left-behind') });
  const rename = expectedRevision =>
    send(helper, 'rename_task', { taskId: branch.id, name: '撤权之前改名的', expectedRevision });
  assert.equal((await rename(0)).status, 200);

  await setPermissions(admin, helper, []);
  // 令牌还是原来那一个，没有重新登录
  assert.equal(await visible(), 0);
  assert.equal(await canSubscribe(helper), false);
  assert.equal((await request(workbenchPath, helper.token)).status, 403);
  await assert.rejects(desk.client.submit(branch, '撤权之后送审'), {
    name: 'CommandRefused',
    status: 403,
    code: 'forbidden'
  });
  const renamed = await rename(1);
  assert.deepEqual([renamed.status, renamed.error], [403, 'forbidden']);
  await assert.rejects(setPermissions(helper, helper, roles.admin), denied);
  await assert.rejects(addMember(helper, helper, roles.admin), denied);
  await assert.rejects(adjustCredits(helper), denied);
});

check('210 AC7：停用的成员进不了后台，四项都被拒；账号服务照常登录', async () => {
  const { legacy } = people;
  await setDisabled(legacy, true);
  await assert.rejects(rpc(legacy, 'media_console_identity'), denied);
  assert.deepEqual((await legacy.client.from('admin_workspaces').select()).data, []);
  assert.equal((await request(workbenchPath, legacy.token)).status, 403);
  await assert.rejects(adjustCredits(legacy), denied);
  const token = await signIn(legacy);
  assert.equal((await request(workbenchPath, token)).status, 403);

  await setDisabled(legacy, false);
  assert.equal((await rpc(legacy, 'media_console_identity')).userId, legacy.id);
  assert.equal((await request(workbenchPath, token)).status, 200);
});

check('210 AC8：编辑者和审核者认得出自己的身份，要求管理员的函数被拒', async () => {
  for (const person of [people.editor, people.reviewer]) {
    assert.deepEqual(await rpc(person, 'media_console_identity'), {
      userId: person.id,
      email: person.email,
      emailVerified: true
    });
    for (const [name, args] of [
      ['media_console_users', { p_query: '', p_page: 1, p_limit: 25 }],
      ['media_console_credit_read', { p_target: person.id }],
      ['media_console_audit', {}]
    ])
      await assert.rejects(rpc(person, name, args), denied, name);
    await assert.rejects(adjustCredits(person), denied);
  }
});

check('210 AC8（账号函数）：编辑者和审核者从 media_console_account 读到自己的角色', async () => {
  for (const [person, role] of [
    [people.admin, 'admin'],
    [people.editor, 'editor'],
    [people.reviewer, 'reviewer']
  ]) {
    const { userId, role: found, workbench } = await rpc(person, 'media_console_account');
    assert.deepEqual([userId, found, workbench], [person.id, role, true]);
  }
});

check('210 AC9（独立部署）：只有数据库属主能重新指定管理员', async () => {
  const { visitor } = people;
  const rescue = await account('rescue');
  const settings = { ADMIN_MEMBER_USER_ID: rescue.id, ADMIN_RELEASE_ID: 'stack-test' };
  await refusedRun('reappoint-admin', { ...settings, ADMIN_OWNER_DATABASE_URL: serviceDatabase });
  const call = `SELECT media_private.workbench_appoint_admin('${rescue.id}')`;
  const service = new pg.Client({ connectionString: serviceDatabase });
  await service.connect();
  await assert.rejects(service.query(call), { code: '42501' });
  await service.end();
  for (const role of ['authenticated', 'service_role']) {
    const client = await owner.connect();
    try {
      await client.query(`BEGIN; SET LOCAL ROLE ${role}`);
      await assert.rejects(client.query(call), { code: '42501' }, role);
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
  }
  await assert.rejects(rpc(visitor, 'workbench_appoint_admin', { p_target: rescue.id }), { status: 404 });
  // 旧的授权入口带着服务角色密钥也不行：它不经过成员表
  const membership = { p_target: rescue.id, p_enabled: true, p_revision: 0, p_request_id: randomUUID() };
  await assert.rejects(rpc({ client: serviceRole }, 'media_trusted_membership', membership), denied);
  const { error } = await serviceRole.from('media_admin_memberships').insert({ user_id: rescue.id });
  assert.equal(error?.code, '42501');
  assert.equal(await isAdministrator(rescue), undefined);

  await run('reappoint-admin', settings);
  assert.equal(await isAdministrator(rescue), true);
  await adjustCredits(rescue);
  await setPermissions(people.admin, rescue, []);
});

check('210 AC13：合并者能改、审、合；审核者能审和评论，不能改和合；只读只能看，不能评论', async () => {
  const { admin, merger, reviewer, viewer } = people;
  await editor(admin).client.setPolicy('review');
  const refused = work => assert.rejects(work, { name: 'CommandRefused', code: 'forbidden' });
  const propose = async (person, key) => {
    const own = editor(person);
    const branch = await own.edit(`新建 ${key}`, { [key]: template(key) });
    return own.client.submit(branch, `新建 ${key}`);
  };
  const first = await propose(people.editor, 'role-one');
  await refused(propose(reviewer, 'role-two'));
  await refused(propose(viewer, 'role-three'));
  assert.ok((await editor(viewer).trunk()).length > 1);
  assert.equal((await editor(viewer).client.pull(first.pullId)).state, 'open');
  await refused(editor(viewer).client.approve(first.pullId));
  const comment = (person, body) =>
    send(person, 'thread', {
      id: randomUUID(),
      prId: first.pullId,
      candidateId: null,
      recordId: null,
      field: null,
      body,
      required: false,
      mentions: []
    });
  assert.equal((await comment(reviewer, '标题再短一点')).status, 200);
  const silent = await comment(viewer, '只读的也想说一句');
  assert.deepEqual([silent.status, silent.error], [403, 'forbidden']);
  const { data: comments } = await viewer.client.from('admin_comments').select('author_id, body');
  assert.deepEqual(comments, [{ author_id: reviewer.id, body: '标题再短一点' }]);

  await editor(reviewer).client.approve(first.pullId);
  await refused(editor(reviewer).client.merge(first.pullId));
  await refused(editor(viewer).client.merge(first.pullId));
  await editor(merger).client.merge(first.pullId);

  const second = await propose(merger, 'role-four');
  await editor(reviewer).client.approve(second.pullId);
  await editor(merger).client.merge(second.pullId);
  const third = await propose(people.editor, 'role-five');
  await editor(merger).client.approve(third.pullId);
  await editor(merger).client.merge(third.pullId);
  for (const person of [merger, reviewer, viewer]) await refused(editor(person).client.setPolicy('none'));
});

check('210 AC14：需要审核时，管理员不能批准自己提交的变更请求，另一名审核者可以', async () => {
  const { admin, reviewer } = people;
  const own = editor(admin);
  const branch = await own.edit('管理员自己改的', { 'self-review': template('self-review') });
  const pull = await own.client.submit(branch, '管理员自己改的');
  await assert.rejects(own.client.approve(pull.pullId), { name: 'CommandRefused', code: 'forbidden' });
  await assert.rejects(own.client.merge(pull.pullId), { name: 'CommandRefused' });
  await editor(reviewer).client.approve(pull.pullId);
  await own.client.merge(pull.pullId);
});
