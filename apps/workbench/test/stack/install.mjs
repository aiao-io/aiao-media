/** 安装、初始化、启动命令服务。后面的检查都用这里建好的工作台。 */
import { starterTemplates } from '@aiao-media/api-contracts/starter-templates';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { access, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  account,
  adjustCredits,
  anonymous,
  check,
  freePort,
  isAdministrator,
  launch,
  owner,
  publicTemplates,
  refusedRun,
  request,
  restart,
  roles,
  root,
  rows,
  rpc,
  run,
  serviceDatabase,
  servicePassword,
  setDisabled,
  setPermissions,
  teamId,
  value,
  workbenchPath
} from './stack.mjs';
import { syncWork } from './sync.mjs';

/** 后面的检查要用的账号。 */
export const people = {};
export const initSettings = (admin, settings = {}) => ({
  ADMIN_TEAM_ID: teamId,
  ADMIN_INITIAL_USER_ID: admin.id,
  MEDIA_WORKBENCH_ENVIRONMENT: 'test',
  ADMIN_DATABASE_URL: serviceDatabase,
  ...settings
});

/** 工作台之前就在线上的一条模板，由旧页面发布。 */
const existing = { ...starterTemplates[0], id: 'before-workbench', title: '工作台之前的模板' };

check('009 AC3、309 AC9：安装、再安装、回退、再安装都成功，已有的公开目录和模型配置不变', async () => {
  people.legacy = await account('legacy');
  await owner.query('INSERT INTO public.media_admin_memberships (user_id) VALUES ($1)', [people.legacy.id]);
  const old = (action, revision, payload) =>
    rpc(people.legacy, 'media_admin_content_self', {
      p_kind: 'template',
      p_key: existing.id,
      p_action: action,
      p_revision: revision,
      p_request_id: randomUUID(),
      ...(payload && { p_payload: payload })
    });
  await old('save', 0, existing);
  await old('publish', 1);
  const state = async () => [
    await rows('SELECT * FROM public.media_public_content ORDER BY kind, key'),
    await rows('SELECT * FROM public.media_platform_configuration')
  ];
  const before = await state();
  assert.deepEqual(Object.keys(await publicTemplates()), [existing.id]);

  for (const step of ['install', 'install', 'rollback', 'install']) {
    const output = await run(step);
    if (step === 'install') assert.match(output, /安装完成，核对全部通过/);
    assert.deepEqual(await state(), before, step);
  }
  assert.match(await run('verify'), /核对全部通过/);
});

check('009 AC4：权限函数被换回默认，或者角色多了一项权限，核对指出原因，命令服务不启动', async () => {
  await run('service-password', { ADMIN_SERVICE_PASSWORD: servicePassword });
  const refusesToStart = async reason => {
    assert.match(await refusedRun('verify'), reason);
    const service = await launch();
    assert.equal(service.code, 1);
    assert.match(service.output(), reason);
    assert.ok(!service.output().includes(servicePassword));
  };
  const platform = await readFile(join(root, 'docker/sql/04-rx-utils-functions.sql'), 'utf8');
  await owner.query(/CREATE OR REPLACE FUNCTION public\.rx_caller_grants\(\)[\s\S]*?\$\$;/.exec(platform)[0]);
  await refusesToStart(/rx_caller_grants\(\) 不是协作包的版本/);
  await run('install');

  await owner.query('GRANT SELECT ON auth.users TO admin_collaboration');
  await refusesToStart(/admin_collaboration 多了一项权限：auth\.users SELECT/);
  await owner.query('REVOKE SELECT ON auth.users FROM admin_collaboration');
  await run('verify');
});

check('210 AC1：邮箱没验证的账号不能当首名管理员，已验证的可以；命令没有拿到服务角色密钥', async () => {
  people.unverified = await account('unverified', { confirmed: false });
  assert.match(await refusedRun('init', initSettings(people.unverified)), /邮箱|验证/);
  assert.deepEqual(await rows('SELECT * FROM media_private.workbench'), []);

  people.admin = await account('admin');
  // run() 只传列出来的环境变量，里面没有服务角色密钥
  const settings = initSettings(people.admin);
  assert.deepEqual(
    Object.keys(settings).filter(name => /SERVICE_ROLE|JWT/.test(name)),
    []
  );
  assert.match(await run('init', settings), new RegExp(`工作台 ${teamId} 已启用，管理员 ${people.admin.email}`));
  assert.equal(await isAdministrator(people.admin), true);
  const again = await run('init', settings);
  assert.match(again, /早已启用，没有改动/);
  assert.match(again, /模板都已经导入过/);
});

check('210 AC2：旧管理员初始化时都加为成员；撤掉管理权限后旧管理员表随之停用', async () => {
  const { admin, legacy } = people;
  assert.deepEqual(
    await value('SELECT permissions FROM rx_team.members WHERE team_id = $1 AND user_id = $2', [teamId, legacy.id]),
    roles.admin
  );
  await adjustCredits(legacy);
  await setPermissions(admin, legacy, roles.viewer);
  assert.equal(await isAdministrator(legacy), false);
  await assert.rejects(adjustCredits(legacy), { code: '42501' });
  // 旧页面和安装向导看的是同一张旧管理员表
  assert.equal(await rpc(legacy, 'media_admin_authorized'), false);
  assert.equal(await rpc(admin, 'media_admin_authorized'), true);
});

check('309 AC14：经推送和合并导入 11 条打包模板，内容原样，封面都在产物里，没有 coffee', async () => {
  const { [existing.id]: kept, ...imported } = await publicTemplates();
  assert.equal(kept.title, existing.title);
  assert.equal(starterTemplates.length, 11);
  assert.deepEqual(Object.keys(imported).sort(), starterTemplates.map(({ id }) => id).sort());
  assert.ok(!('coffee' in imported));
  for (const starter of starterTemplates) {
    const template = imported[starter.id];
    for (const field of ['id', 'title', 'prompt', 'author', 'source', 'rights', 'image', 'alt'])
      assert.deepEqual(template[field], starter[field], `${starter.id} ${field}`);
    await access(join(root, 'apps/web/public', template.image));
  }
  // 走的是推送和合并，主干上只有这一个版本
  assert.equal(
    await value('SELECT count(*)::int FROM rx_team.trunk_commits WHERE team_id = $1 AND mainline_seq IS NOT NULL', [
      teamId
    ]),
    1
  );
});

check('009 AC8（进程部分）：命令服务只靠公开 key 和自己的数据库账号就能启动，停止时正常退出', async () => {
  // launch() 只给五个变量：网关地址、公开 key、受限角色的连接串、来源和端口
  const service = await launch();
  assert.equal(service.code, undefined, service.output());
  assert.equal(await service.stop(), 0, service.output());
  await restart();
});

check('009 AC7：令牌无效 401，没有后台资格 403，PostgREST 断开 503', async () => {
  const { admin } = people;
  assert.equal((await request(workbenchPath, admin.token)).status, 200);
  const [header, payload, signature] = admin.token.split('.');
  const forged = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(payload, 'base64url')), sub: randomUUID() }));
  for (const token of [undefined, 'not-a-token', [header, forged.toString('base64url'), signature].join('.')])
    assert.equal((await request(workbenchPath, token)).status, 401, token);

  people.disabled = await account('disabled');
  await setDisabled(people.disabled, true);
  assert.equal((await request(workbenchPath, people.disabled.token)).status, 403);

  const cut = await launch({ SUPABASE_URL: `http://127.0.0.1:${await freePort()}` });
  try {
    assert.equal(cut.code, undefined, cut.output());
    assert.equal((await request(workbenchPath, admin.token, cut.base)).status, 503);
  } finally {
    await cut.stop();
  }
});

check('009 AC6：普通账号读不到工作台、调不了团队函数，自己的作品照常同步到另一台设备', async () => {
  people.visitor = await account('visitor');
  const { visitor } = people;
  const views = await rows(
    `SELECT relname AS name FROM pg_class WHERE relnamespace = 'public'::regnamespace AND relkind IN ('r', 'v')
     AND relname ~ '^(admin_|rx_team_)' ORDER BY 1`
  );
  assert.ok(views.length > 10);
  for (const { name } of views) {
    const { data, error } = await visitor.client.from(name).select().limit(1);
    assert.deepEqual([error, data], [null, []], name);
    assert.equal((await anonymous.from(name).select().limit(1)).error?.code, '42501', name);
  }
  assert.deepEqual(await rpc(visitor, 'rx_team_members', { p_team_id: teamId }), []);
  await assert.rejects(setPermissions(visitor, visitor, roles.admin), { code: '42501', status: 403 });
  await assert.rejects(rpc(visitor, 'rx_team_leave', { p_team_id: teamId }), { code: '42501', status: 403 });
  assert.equal((await request(workbenchPath, visitor.token)).status, 403);
  await syncWork(visitor);
});
