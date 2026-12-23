/** 本地迁移、回退演练、清空和登记数据模式。都会换掉或停掉命令服务，所以排在最后。 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { cp, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { initSettings, people } from './install.mjs';
import {
  check,
  command,
  current,
  editor,
  freePort,
  isAdministrator,
  publicTemplates,
  refusedRun,
  restart,
  root,
  rows,
  rpc,
  run,
  supabase,
  teamId,
  value,
  without
} from './stack.mjs';
import { syncWork } from './sync.mjs';
import { template } from './template.mjs';
import { publish } from './templates.mjs';

/** 用本地迁移脚本的副本迁移这一套数据库：配置只写在临时目录，不碰开发环境的 `.env`。 */
async function migrate(directory) {
  const infra = join(directory, 'infra/supabase');
  await mkdir(infra, { recursive: true });
  await mkdir(join(directory, 'scripts/supabase'), { recursive: true });
  await mkdir(join(directory, 'apps/workbench'), { recursive: true });
  await cp(join(root, 'scripts/supabase/supabase-local.mjs'), join(directory, 'scripts/supabase/supabase-local.mjs'));
  for (const path of [
    'docker',
    'infra/supabase/migrations',
    'infra/supabase/docker-compose.yml',
    'apps/workbench/dist'
  ])
    await symlink(join(root, path), join(directory, path));
  const { COMPOSE_PROJECT_NAME: project, API_PORT, DB_PORT, MAIL_PORT, ...secrets } = supabase.env;
  const file = values =>
    Object.entries(values)
      .map(([name, text]) => `${name}=${text}\n`)
      .join('');
  await writeFile(join(infra, '.env'), file({ ...secrets, PG_META_CRYPTO_KEY: randomBytes(32).toString('hex') }), {
    mode: 0o600
  });
  await writeFile(join(infra, 'ports.env'), file({ API_PORT, DB_PORT, MAIL_PORT, STUDIO_PORT: await freePort() }));
  const child = spawn(process.execPath, [join(directory, 'scripts/supabase/supabase-local.mjs'), 'migrate'], {
    env: { ...process.env, COMPOSE_PROJECT_NAME: project },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let output = '';
  for (const stream of [child.stdout, child.stderr]) stream.setEncoding('utf8').on('data', text => (output += text));
  const [code] = await once(child, 'close');
  assert.equal(code, 0, output.slice(-4000));
  return output;
}

check('009 AC5：库里已有工作台时再跑本地迁移，不重放全库授权，最后重装工作台，权限函数还是媒体版本', async () => {
  const functions = () =>
    rows(`SELECT p.oid::regprocedure::text AS name, md5(p.prosrc) AS body FROM pg_proc p
      WHERE p.pronamespace IN ('admin_private'::regnamespace, 'media_private'::regnamespace)
        OR p.proname ~ '^(rx_|media_)' AND p.pronamespace = 'public'::regnamespace ORDER BY 1`);
  const grants = () =>
    rows(`SELECT c.relname AS name, c.relacl::text AS acl FROM pg_class c
      WHERE c.relnamespace = 'public'::regnamespace AND c.relname ~ '^(admin_|rx_team_|media_)' AND c.relkind IN ('r', 'v')
      ORDER BY 1`);
  // 编号迁移重写的函数和安装后的相同，所以整份对比；新装的库没有本地专用的那张表，不在名单里
  const before = [await functions(), await grants(), await publicTemplates()];
  // macOS 的临时目录是符号链接，脚本要按真实路径启动才认得出自己是入口
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'aiao-media-migrate-')));
  try {
    const output = await migrate(directory);
    assert.match(output, /安装完成，核对全部通过\s*$/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
  assert.deepEqual([await functions(), await grants(), await publicTemplates()], before);
  await run('verify');
  // 命令服务能照常重启，成员和普通账号都不受影响
  await restart();
  await publish('迁移之后', { 'role-one': { name: '迁移之后' } });
  await syncWork(people.visitor);
});

check(
  '009 AC12（数据库部分）、309 AC12：停服务、回退后旧页面能撤下工作台的模板，内部的不会重新公开，云同步照常',
  async () => {
    const { admin, visitor } = people;
    await publish('改成内部', { 'format-zero': { visibility: 'internal' } });
    const stored = () =>
      rows(`SELECT (SELECT count(*)::int FROM rx_team.commits) AS commits,
      (SELECT count(*)::int FROM rx_team.records) AS records, (SELECT count(*)::int FROM rx_team.members) AS members`);
    const [before, collaboration] = [await publicTemplates(), await stored()];
    assert.equal(await current.service.stop(), 0);
    assert.match(await run('rollback'), /旧页面恢复可写/);

    await rpc(admin, 'media_admin_content_self', {
      p_kind: 'template',
      p_key: 'role-one',
      p_action: 'withdraw',
      p_revision: before['role-one'].revision,
      p_request_id: randomUUID()
    });
    // 旧页面整批提交时，把库里有草稿的都当成要公开的
    const drafts = await rows(`SELECT key, revision::int FROM public.media_content_drafts WHERE kind = 'template'`);
    assert.ok(!drafts.some(({ key }) => ['format-zero', 'idea'].includes(key)));
    for (const { key, revision } of drafts.filter(({ key }) => key !== 'role-one'))
      await rpc(admin, 'media_admin_content_self', {
        p_kind: 'template',
        p_key: key,
        p_action: 'publish',
        p_revision: revision,
        p_request_id: randomUUID()
      });
    assert.deepEqual(await publicTemplates(), without(before, 'role-one'));
    assert.deepEqual(await stored(), collaboration);
    await syncWork(visitor);

    // 重新启用：公开目录回到主干上的内容
    await run('install');
    await run('init', initSettings(admin));
    assert.deepEqual(Object.keys(await publicTemplates()), Object.keys(before));
    await restart();
  }
);

check('009 AC10：测试环境能清空，公开目录和管理员保留；其他环境拒绝清空，数据不变', async () => {
  const { admin } = people;
  const before = await publicTemplates();
  await current.service.stop();
  await run('wipe', { ADMIN_TEAM_ID: teamId });
  assert.deepEqual(await rows('SELECT 1 FROM rx_team.teams'), []);
  assert.deepEqual(await publicTemplates(), before);
  assert.equal(await isAdministrator(admin), true);

  await run('init', initSettings(admin, { ADMIN_TEAM_ID: next, MEDIA_WORKBENCH_ENVIRONMENT: 'production' }));
  const stored = () => rows('SELECT entity_id, fields FROM rx_team.records ORDER BY 1');
  const records = await stored();
  assert.ok(records.length > 10);
  assert.match(await refusedRun('wipe', { ADMIN_TEAM_ID: next }), /只有本地和测试环境能清空/);
  assert.deepEqual(await stored(), records);
  await restart();
});
/** 清空之后换一个团队标识重建。 */
const next = 'aiao-media-next';

/** 给模板加一个字段的下一版数据模式。 */
async function withNextSchema(work) {
  const schema = JSON.parse(await readFile(join(root, 'schema/collaboration-schema.json'), 'utf8'));
  const [entity] = schema.entities;
  const { fields } = entity;
  const note = fields.find(({ field }) => field === 'note');
  const file = join(await mkdtemp(join(tmpdir(), 'aiao-media-schema-')), 'schema.json');
  try {
    await writeFile(
      file,
      JSON.stringify({
        ...schema,
        schemaVersion: schema.schemaVersion + 1,
        entities: [{ ...entity, fields: [...fields, { ...note, field: 'mood', displayName: '氛围' }] }]
      })
    );
    await work({ ADMIN_SCHEMA_FILE: file, ADMIN_RELEASE_ID: 'stack-test' }, schema.schemaVersion);
  } finally {
    await rm(join(file, '..'), { recursive: true, force: true });
  }
}
const registeredVersion = () => value('SELECT schema_version FROM rx_team.workbenches WHERE team_id = $1', [next]);

test('009 AC9：主干上有内容时也能登记新的数据模式', { todo: '等协作包修好：它把创建和更新信息当成不认识的字段' }, () =>
  withNextSchema(async settings => {
    const { code, output } = await command('register-schema --dry-run', settings);
    assert.equal(code, 0, output.slice(0, 400));
  })
);

check('009 AC9（主干没有内容时）：登记前新字段合不进去，演练不改数据，登记后可以', () =>
  withNextSchema(async (settings, version) => {
    const own = editor(people.admin, next);
    const all = [...(await own.latest()).records.values()].map(({ key }) => [key, null]);
    await own.client.mergeBranch(await own.edit('清空主干', Object.fromEntries(all)), '清空主干');
    const attempt = async title =>
      own.client.mergeBranch(await own.edit(title, { mood: template('mood', { mood: '安静' }) }), title);
    const refused = { name: 'CommandRefused' };
    await assert.rejects(attempt('登记之前'), refused);

    assert.match(await run('register-schema --dry-run', settings), /只是演练，没有改数据/);
    assert.equal(await registeredVersion(), version);
    await assert.rejects(attempt('只演练过'), refused);

    assert.match(await run('register-schema', settings), new RegExp(`已登记数据模式 ${version + 1}`));
    assert.equal(await registeredVersion(), version + 1);
    await attempt('登记之后');
    assert.deepEqual(Object.keys(await publicTemplates()), ['mood']);
    await run('verify');
  })
);
