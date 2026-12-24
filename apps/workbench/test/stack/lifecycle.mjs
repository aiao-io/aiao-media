/** 本地迁移、回退演练、清空和登记数据模式。都会换掉或停掉命令服务，所以排在最后。 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { cp, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { people } from './install.mjs';
import {
  check,
  current,
  editor,
  freePort,
  initSettings,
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
  without
} from './stack.mjs';
import { syncWork } from './sync.mjs';
import { template } from './template.mjs';
import { publish } from './templates.mjs';

/** 清空之后换一个团队标识重建。 */
const next = 'aiao-media-next';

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
  // 命令服务能照常重启，成员不受影响
  await restart();
  await publish('迁移之后', { 'role-one': { name: '迁移之后' } });
});

check('009 AC5：再跑本地迁移以后，普通账号的两台设备照常同步作品', () => syncWork(people.visitor));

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
    assert.match(
      await refusedRun('init', initSettings(admin, { MEDIA_WORKBENCH_ENVIRONMENT: 'production' })),
      /第一次启用时的环境是 test/
    );
    assert.match(await run('init', initSettings(admin)), /重新启用/);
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
check('009 AC9：登记前不能按新的数据模式编辑，演练不改数据，主干上有内容也能登记，登记后可以编辑', async () => {
  const own = editor(people.admin, next);
  const attempt = async key =>
    own.client.mergeBranch(await own.edit(key, { [key]: template(key, { visibility: null }) }), key);
  const refused = error => {
    assert.deepEqual(
      error.details.findings.map(({ problem, field }) => [problem, field]),
      [['required', 'visibility']]
    );
    return true;
  };
  const versions = () =>
    rows(
      `SELECT b.schema_version AS registered, w.schema_version AS published
       FROM rx_team.workbenches b JOIN media_private.workbench w USING (team_id) WHERE team_id = $1`,
      [next]
    );

  // 下一版：可见范围不再必填。已有实体加字段不是支持的升级，旧浏览器补不上新列
  const schema = JSON.parse(await readFile(join(root, 'schema/collaboration-schema.json'), 'utf8'));
  const { schemaVersion: version } = schema;
  schema.schemaVersion++;
  Object.assign(
    schema.entities[0].fields.find(({ field }) => field === 'visibility'),
    { required: false, nullable: true }
  );
  const directory = await mkdtemp(join(tmpdir(), 'aiao-media-schema-'));
  const settings = { ADMIN_SCHEMA_FILE: join(directory, 'schema.json'), ADMIN_RELEASE_ID: 'stack-test' };
  try {
    await writeFile(settings.ADMIN_SCHEMA_FILE, JSON.stringify(schema));
    assert.ok((await own.latest()).records.size > 10);
    await assert.rejects(attempt('before-registration'), refused);

    assert.match(await run('register-schema --dry-run', settings), /只是演练，没有改数据/);
    assert.deepEqual(await versions(), [{ registered: version, published: version }]);
    await assert.rejects(attempt('after-dry-run'), refused);

    assert.match(await run('register-schema', settings), new RegExp(`已登记数据模式 ${version + 1}`));
    assert.deepEqual(await versions(), [{ registered: version + 1, published: version + 1 }]);
    const before = await publicTemplates();
    await attempt('after-registration');
    // 可见范围缺失时按内部处理
    assert.deepEqual(await publicTemplates(), before);
    await run('verify');
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
