import assert from 'node:assert/strict';
import { chmod, mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mock, test } from 'node:test';
import { parseEnv } from 'node:util';
import {
  account,
  initialize,
  install,
  installedProject,
  merge,
  rollback,
  team,
  value
} from '../supabase/workbench-fixture.mjs';
import { devPorts } from './check-ports.mjs';
import {
  addDevelopmentMembers,
  capabilityStep,
  findWorkbench,
  serviceSettings,
  writeServiceSettings
} from './prepare-workbench.mjs';
import proxy from './proxy.conf.mjs';

const local = {
  url: 'http://127.0.0.1:54321',
  env: {
    ANON_KEY: 'public-key',
    SERVICE_ROLE_KEY: 'private-key',
    JWT_SECRET: 'signing-key',
    POSTGRES_PASSWORD: 'owner'
  }
};

test('the command service listens on the checked port and never gets a signing key or the service role key', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'aiao-media-workbench-'));
  const file = join(directory, 'tmp/local-dev.env');
  try {
    const settings = serviceSettings(local, 'postgresql://admin_collaboration:secret@127.0.0.1:54322/postgres');
    await writeServiceSettings(file, settings);
    // 上次留下的文件权限更宽时也要收紧
    await chmod(file, 0o644);
    await writeServiceSettings(file, settings);
    assert.equal((await stat(file)).mode & 0o777, 0o600);
    const text = await readFile(file, 'utf8');
    assert.deepEqual({ ...parseEnv(text) }, settings);
    for (const name of ['SERVICE_ROLE_KEY', 'JWT_SECRET', 'POSTGRES_PASSWORD'])
      assert.ok(!text.includes(local.env[name]));

    const port = Number(settings.ADMIN_API_PORT);
    assert.deepEqual(
      devPorts.filter(([, used]) => used === port).map(([name]) => name),
      ['Workbench']
    );
    assert.equal(proxy['/collaboration-api/**'].target, `http://127.0.0.1:${port}`);
    const admin = devPorts.find(([name]) => name === 'Admin');
    assert.equal(settings.ADMIN_ALLOWED_ORIGINS, `http://localhost:${admin[1]}`);
    // 8088 是后台模板默认用的，两边常常同时开着
    assert.ok(devPorts.every(([, used]) => used !== 8088));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('only accounts that are not members yet are added, so roles changed by hand stay', async () => {
  const replies = { media_console_account: { role: 'admin' }, rx_team_members: [{ user_id: 'editor-id' }] };
  const rpc = mock.fn(async name => ({ data: replies[name] ?? {}, error: null }));
  const accounts = [
    { id: 'editor-id', role: 'editor' },
    { id: 'reviewer-id', role: 'reviewer' }
  ];
  assert.equal(await addDevelopmentMembers({ client: { rpc } }, 'team', accounts), true);
  assert.deepEqual(
    rpc.mock.calls.map(({ arguments: args }) => args),
    [
      ['media_console_account', undefined],
      ['rx_team_members', { p_team_id: 'team' }],
      ['media_console_add_member', { p_target: 'reviewer-id', p_permissions: ['read', 'comment', 'review'] }]
    ]
  );
  // 预置的管理员在界面上被降级或移出以后，启动照常往下走，不再要求他有权限
  replies.media_console_account = { role: 'member' };
  assert.equal(await addDevelopmentMembers({ client: { rpc } }, 'team', accounts), false);
  assert.equal(rpc.mock.callCount(), 4);
  rpc.mock.mockImplementation(async () => ({ data: null, error: new Error('refused') }));
  await assert.rejects(addDevelopmentMembers({ client: { rpc } }, 'team', accounts), /refused/);
});

test('review protection is still pending when an earlier start stopped before setting it, and never touched afterwards', async () => {
  const db = await installedProject();
  try {
    const fresh = await findWorkbench(db);
    assert.match(fresh.teamId, /^local-[0-9a-f]{8}$/);
    assert.deepEqual([fresh.active, fresh.policyUntouched], [false, true]);

    // 上一次在初始化之后、改主干保护之前停下
    const admin = await account(db, 'admin');
    await initialize(db, admin);
    assert.deepEqual(await findWorkbench(db), { teamId: team, active: true, policyUntouched: true });
    // 命令和界面改主干保护都记这一条，改成什么都算
    await db.query(
      `INSERT INTO public.admin_audit (team_id, app_id, id, actor_id, action, details, created_at)
       SELECT team_id, app_id, gen_random_uuid(), actor_id, 'policy', details, now() FROM public.admin_audit LIMIT 1`
    );
    assert.deepEqual(await findWorkbench(db), { teamId: team, active: true, policyUntouched: false });
    await rollback(db);
    await install(db);
    assert.deepEqual(await findWorkbench(db), { teamId: team, active: false, policyUntouched: false });
  } finally {
    await db.close();
  }
});

test('capabilities are enabled by themselves on a fresh database only; models set up on the old page are left alone', async () => {
  const db = await installedProject();
  try {
    const admin = await account(db, 'admin');
    await initialize(db, admin);
    assert.equal(await capabilityStep(db, { fresh: true }), 'enable');

    // 旧页面已经配过：启用会把它们撤下，只提示命令
    await db.exec(
      `INSERT INTO public.media_platform_configuration (id, revision, models) VALUES ('default', 1, '[{"id":"old"}]')`
    );
    assert.equal(await capabilityStep(db, { fresh: true }), 'ask');
    await db.exec('DELETE FROM public.media_platform_configuration');

    // 主干上有发布不了的：自动启用会失败，本机就启动不了
    const model = {
      name: '甲',
      key: 'a',
      connectionId: 'missing',
      upstreamModel: 'image-upstream',
      protocol: 'openai',
      credits: 3,
      visibility: 'public'
    };
    await merge(db, admin, [{ entity: 'ImageModel', id: 'a', fields: model }]);
    assert.equal(await capabilityStep(db, { fresh: true }), 'ask');
    await merge(db, admin, [{ entity: 'ImageModel', id: 'a', fields: null }]);
    assert.equal(await capabilityStep(db, { fresh: true }), 'enable');

    await value(db, 'SELECT media_private.workbench_enable_capabilities()');
    assert.equal(await capabilityStep(db, { fresh: true }), 'done');
    // 停用过、主干上还有内容的：下次启动不能自己又打开
    const connection = { name: '甲', key: 'main' };
    await merge(db, admin, [
      { entity: 'ProviderConnection', id: 'main', fields: connection },
      { entity: 'ImageModel', id: 'a', fields: { ...model, connectionId: 'main' } }
    ]);
    await value(db, 'SELECT media_private.workbench_disable_capabilities()');
    assert.equal(await capabilityStep(db, { fresh: true }), 'ask');
    // 主干上什么都没有也一样：不是第一次启动，没启用就是有人停用过
    await merge(db, admin, [
      { entity: 'ImageModel', id: 'a', fields: null },
      { entity: 'ProviderConnection', id: 'main', fields: null }
    ]);
    assert.equal(await capabilityStep(db, { fresh: false }), 'ask');
  } finally {
    await db.close();
  }
});
