/**
 * 联合部署的工作台在真的 PostgreSQL、PostgREST、Realtime 和命令服务上的验收（MEDIA-US-009、210、310 的联合部署部分）。
 *
 * SQL、部署命令和命令服务都来自打好的发布目录。平台是替身：它的表、权限函数和令牌里的声明都是
 * scripts/supabase/platform-standin.mjs 定的，令牌用这一套环境自己的密钥签。证明的是产品自己的判断；
 * 真的平台令牌、入口和私有网关由 deploy/self-sso-hosted/verify-database.mjs 和上线时的手工核对验收。
 *
 * 自己起一套环境，库是 0.0.33 建的，第一条升到最新；各条按先后执行，前面的建好数据，后面的接着用。
 * 要先启动 Docker。用法：pnpm nx run aiao-media-workbench:stack-test
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { packageSelfSsoHosted } from '../../../../deploy/self-sso-hosted/package.mjs';
import { historicalSql } from '../../../../scripts/supabase/historical-database.mjs';
import {
  foreignTokens,
  grant,
  joinTenant,
  mediaClaims,
  platform,
  platformSchema,
  revoke
} from '../../../../scripts/supabase/platform-standin.mjs';
import { accessOf, noAccess } from './access.mjs';
import {
  account,
  addMember,
  canSubscribe,
  check,
  current,
  databaseUrl,
  denied,
  directory,
  editor,
  executeSso,
  launch,
  owner,
  program,
  publicTemplates,
  request,
  roles,
  root,
  rows,
  rpc,
  run,
  serviceDatabase,
  servicePassword,
  supabase,
  teamId,
  useStack,
  value,
  withClaims,
  workbenchPath
} from './stack.mjs';
import { syncWork } from './sync.mjs';
import { template } from './template.mjs';

useStack(() => historicalSql(39));

const people = {};
/** 组织里的一个账号，从媒体登录。`actions` 是平台给他的媒体权限。 */
async function person(name, actions) {
  const created = await account(name);
  await joinTenant(owner, created.id);
  for (const action of actions) await grant(owner, created.id, action);
  return withClaims(created, mediaClaims({ user: created.id }));
}

/** 手册里的写法：连接串和口令各放一个 0600 的文件，环境变量里只有路径。 */
const files = {};
async function keepSecret(name, text) {
  files[name] = join(directory, name);
  await writeFile(files[name], text, { mode: 0o600 });
}
const deploy = (args, settings = {}) =>
  run(args, { ADMIN_OWNER_DATABASE_URL: undefined, ADMIN_OWNER_DATABASE_URL_FILE: files.owner, ...settings });
const initialize = () =>
  deploy('init', {
    ADMIN_TEAM_ID: teamId,
    ADMIN_INITIAL_USER_ID: people.owner.id,
    MEDIA_WORKBENCH_ENVIRONMENT: 'test',
    ADMIN_DATABASE_URL_FILE: files.service
  });
/** 换一个命令服务，设置和 compose.business.yaml 给的相同。 */
async function restart() {
  await current.service?.stop();
  current.service = await launch({ ADMIN_DATABASE_URL: undefined, ADMIN_DATABASE_URL_FILE: files.service });
  assert.equal(current.service.code, undefined, current.service.output());
}
let release;
const upgrade = async () =>
  executeSso(await readFile(join(release, 'database/upgrade.sql'), 'utf8'), platform.app, platform.tenant);

/** 库里记着的结构版本。 */
const schemaMark = () => value(`SELECT obj_description('media_private'::regnamespace, 'pg_namespace')`);

const summary = async caller => {
  const { role, workbench } = await rpc(caller, 'media_console_account');
  return [role, workbench];
};
/** 这个人的令牌读得到什么、做得了什么。改权限拿首名管理员试。 */
const access = async caller => {
  const [target] = await rows('SELECT user_id AS id, permissions, generation FROM rx_team.members WHERE user_id = $1', [
    people.owner.id
  ]);
  return accessOf({
    url: supabase.url,
    key: supabase.env.ANON_KEY,
    token: caller.token,
    commands: current.service.base,
    teamId,
    target,
    joins: () => canSubscribe(caller)
  });
};

const idsOf = list => list.map(({ id }) => id).sort();
/** 从最新的主干改几条记录再合并。`fields` 为 null 是删除。 */
async function merge(caller, title, items) {
  const own = editor(caller);
  const branch = own.client.branch(title, await own.latest());
  const records = new Map(branch.records);
  for (const { id, fields } of items) records.set(id, fields);
  await own.client.push(branch, records, title, new Map(items.map(({ id, entity }) => [id, entity])));
  await own.client.mergeBranch(branch, title);
}

let templates;
/** 升级之前就有的草稿。 */
const former = randomUUID();

/** 以旧库的样子写下一位用户的作品：一份改过的草稿，一份删掉的。返回升级以后拿来对照的查询。 */
async function writeFormerWork({ id: user }) {
  const [workspace, removed] = [randomUUID(), randomUUID()];
  const payload = JSON.stringify({
    version: 1,
    state: { document: { type: 'doc', content: [] }, fields: [], values: {} }
  });
  await owner.query('INSERT INTO public.media_workspaces (id, owner_id, request_id) VALUES ($1, $2, $1)', [
    workspace,
    user
  ]);
  for (const id of [former, removed])
    await owner.query(
      `INSERT INTO public.media_sync_records (id, "workspaceId", "sourceId", kind, payload, "createdBy", "updatedBy")
       VALUES ($1, $2, $3, 'draft', $4, $5, $5)`,
      [id, workspace, id, payload, user]
    );
  await owner.query('UPDATE public.media_sync_records SET "baseRevision" = 1, revision = 2 WHERE id = $1', [former]);
  await owner.query('DELETE FROM public.media_sync_records WHERE id = $1', [removed]);
  return {
    records: () => rows('SELECT to_jsonb(r) AS row FROM public.media_sync_records r ORDER BY id'),
    // 升级给日志加了 columnTimes 一列
    log: table => rows(`SELECT to_jsonb(c) - 'columnTimes' AS row FROM public.${table} c ORDER BY id`),
    rebuilt: [
      { id: former, type: 'INSERT', revision: 2 },
      { id: removed, type: 'DELETE', revision: null }
    ]
  };
}

check('009 AC19：发布包里的升级文件用 psql 一次升完；还没装工作台时平台管理员照常能用后台', async () => {
  const source = join(directory, 'browser');
  await mkdir(source);
  await writeFile(join(source, 'index.html'), '<script src="/app-config.js"></script>');
  await writeFile(join(source, 'app-config.js'), 'globalThis.__AIAO_SUPABASE_CONFIG__ = null;\n');
  release = await packageSelfSsoHosted({
    source,
    api: join(root, 'apps/api'),
    workbench: join(root, 'apps/workbench/dist'),
    parent: directory
  });
  program.commands = join(release, 'workbench-install/workbench.mjs');
  program.server = join(release, 'workbench/server.mjs');

  await owner.query(platformSchema);
  people.visitor = await person('visitor', ['use']);
  const work = await writeFormerWork(people.visitor);
  const [records, log] = [await work.records(), await work.log('rx_change')];
  assert.equal(log.length, 4);
  // 新装的库照样升得完，只是没有旧日志要重做：先认准这里升的是旧库
  assert.equal(await schemaMark(), 'aiao-media schema 39');
  await upgrade();
  assert.equal(await schemaMark(), 'aiao-media schema 41');
  // 0.1.0 照业务表把旧日志重做一次：作品没动，换下来的原样留底，新日志里每条记录只有现在的样子
  assert.deepEqual(await work.records(), records);
  assert.deepEqual(await work.log('rx_change_before_rebuild'), log);
  const rebuilt = await rows(
    `SELECT "entityId" AS id, type, (patch->>'revision')::int AS revision FROM public.rx_change
     WHERE "branchId" = 'main' ORDER BY "entityId" = $1 DESC`,
    [former]
  );
  assert.deepEqual(rebuilt, work.rebuilt);
  await executeSso(await readFile(join(release, 'database/seed-templates.sql'), 'utf8'), platform.app, platform.tenant);
  people.owner = await person('owner', ['use', 'admin']);
  people.peer = await person('peer', ['use', 'admin']);
  people.editor = await person('editor', ['use', 'admin']);
  people.manager = await person('manager', ['admin']);
  assert.deepEqual(await summary(people.peer), ['admin', false]);
  templates = await publicTemplates();
  assert.equal(Object.keys(templates).length, 11);
});

check('009 AC21：安装、初始化、启动命令服务都用文件给口令；灵感页的模板没有变', async () => {
  await keepSecret('owner', databaseUrl('supabase_admin', supabase.env.POSTGRES_PASSWORD));
  await keepSecret('service', serviceDatabase);
  await keepSecret('password', servicePassword);
  assert.match(await deploy('install'), /安装完成，核对全部通过/);
  await deploy('service-password', { ADMIN_SERVICE_PASSWORD_FILE: files.password });
  assert.match(await initialize(), new RegExp(`工作台 ${teamId} 已启用`));
  await restart();
  assert.equal((await fetch(`${current.service.base}/health`)).status, 200);
  assert.deepEqual(await publicTemplates(), templates);
  assert.equal((await editor(people.owner).latest()).records.size, 11);
  assert.deepEqual(await summary(people.owner), ['admin', true]);
});

check('009 AC21：启用工作台以后，用户从媒体登录的两台设备照常同步作品，升级之前的也拉得到', () =>
  syncWork(people.visitor, [former])
);

check('009 AC21：启用以后按手册再升级一次，停服务、升级、安装、启动，成员和模板都不变', async () => {
  await addMember(people.owner, people.editor, roles.editor);
  await current.service.stop();
  await upgrade();
  // 装好之前先不认成员，谁也不会多出权限
  assert.equal((await rpc(people.editor, 'media_console_account')).role, null);
  assert.match(await deploy('install'), /安装完成，核对全部通过/);
  await restart();
  assert.deepEqual(await summary(people.editor), ['editor', true]);
  assert.deepEqual(await publicTemplates(), templates);
});

check('210 AC19：中央登录、别的应用、别的组织、已撤权的令牌，读不到也做不了任何事；还没加为成员的也一样', async () => {
  const { owner: admin, peer } = people;
  // 先要有一条分支，不然谁都读不到分支
  await editor(admin).edit('对照用的分支', { ceramic: { name: '还没合并' } });
  const usable = async () => {
    const { tasks, records, ...rest } = await access(admin);
    assert.ok(tasks > 0 && records > 0);
    assert.deepEqual(rest, { account: 'admin', members: 2, channel: true, service: 200, permissions: null });
  };
  await usable();
  for (const [name, token] of Object.entries(foreignTokens))
    assert.deepEqual(await access(withClaims(admin, mediaClaims({ user: admin.id, ...token }))), noAccess, name);
  await revoke(owner, admin.id, 'admin');
  assert.deepEqual(await access(admin), noAccess);
  await grant(owner, admin.id, 'admin');
  await usable();

  // 令牌和平台权限都对，只是不是工作台的成员：知道自己是谁，别的都没有
  assert.deepEqual(await access(peer), { ...noAccess, account: null });
});

check('009 AC21：只有平台管理权限、不能用媒体的管理员，也能改模板、合并和看运营页', async () => {
  const { owner: admin, manager } = people;
  await addMember(admin, manager, roles.admin);
  const own = editor(manager);
  await own.client.mergeBranch(await own.edit('管理员改名', { ceramic: { name: '管理员改的名字' } }), '改名');
  assert.equal((await publicTemplates()).ceramic.title, '管理员改的名字');
  assert.deepEqual(idsOf((await rpc(manager, 'media_console_users')).users), idsOf(Object.values(people)));
  await assert.rejects(rpc(manager, 'media_ensure_workspace', { p_request_id: randomUUID() }), denied);
});

check('310 AC19：在密钥页设好密钥，合并一个模型，媒体后台读到的配置里就有它；编辑者打不开密钥页和任务页', async () => {
  const { owner: admin, editor: writer } = people;
  const ids = { connection: randomUUID(), model: randomUUID() };
  /** 媒体后台读模型的方法，用它自己的角色。 */
  const runtimeModels = async () => {
    const client = await owner.connect();
    try {
      await client.query('BEGIN; SET LOCAL ROLE media_sso_runtime');
      const { rows: found } = await client.query('SELECT media_private.sso_runtime_configuration() AS config');
      return found[0].config?.models ?? [];
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
  };
  await merge(admin, '新供应商', [
    { entity: 'ProviderConnection', id: ids.connection, fields: { name: '主连接', key: 'main' } }
  ]);
  await rpc(admin, 'media_console_set_credential', {
    p_connection: ids.connection,
    p_base_url: 'https://supplier.example.test/v1',
    p_api_key: 'sk-joint-stack',
    p_request_id: randomUUID()
  });
  assert.match(await deploy('enable-capabilities --allow-empty'), /启用/);
  assert.deepEqual(await runtimeModels(), []);
  await merge(admin, '新模型', [
    {
      entity: 'ImageModel',
      id: ids.model,
      fields: {
        name: '标准',
        key: 'standard',
        connectionId: ids.connection,
        upstreamModel: 'upstream-standard',
        protocol: 'openai',
        credits: 3,
        visibility: 'public'
      }
    }
  ]);
  assert.deepEqual(
    (await runtimeModels()).map(({ id, baseUrl, apiKey }) => ({ id, baseUrl, apiKey })),
    [{ id: 'standard', baseUrl: 'https://supplier.example.test/v1', apiKey: 'sk-joint-stack' }]
  );
  assert.equal((await rpc(admin, 'media_console_credentials')).connections[0].configured, true);
  assert.deepEqual((await rpc(admin, 'media_console_tasks')).tasks, []);
  for (const name of ['media_console_credentials', 'media_console_tasks'])
    await assert.rejects(rpc(writer, name), denied, name);
});

check('210 AC22：只量时间，还没有达到 200 毫秒的要求——平台函数每次 0.2 毫秒，成员读 1000 行协作审计', async context => {
  const { owner: admin } = people;
  await owner.query(
    `INSERT INTO public.admin_audit (team_id, app_id, id, actor_id, action, details, created_at)
     SELECT $1, 'media', gen_random_uuid()::text, $2, 'comment', '{}', now() FROM generate_series(1, 1000)`,
    [teamId, admin.id]
  );
  const read = async () => {
    const started = performance.now();
    const { data, error } = await admin.client.from('admin_audit_events').select('id').limit(1000);
    assert.ifError(error);
    assert.equal(data.length, 1000);
    return Math.round(performance.now() - started);
  };
  /** 读几次取最快的一次，少受别的程序影响。 */
  const fastest = async () => {
    const times = [];
    for (let count = 0; count < 5; count++) times.push(await read());
    return Math.min(...times);
  };
  const cheap = await fastest();
  const signature = 'platform_has_shared_app_permission(text, uuid, text)';
  const definition = await value(`SELECT pg_get_functiondef('public.${signature}'::regprocedure)`);
  await owner.query(definition.replace('platform_has_shared_app_permission', 'platform_quick_permission'));
  await owner.query(`CREATE OR REPLACE FUNCTION public.platform_has_shared_app_permission(p_app text, p_tenant uuid, p_code text)
    RETURNS boolean LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
    DECLARE until timestamptz := clock_timestamp() + interval '0.2 milliseconds';
    BEGIN
      WHILE clock_timestamp() < until LOOP END LOOP;
      RETURN public.platform_quick_permission(p_app, p_tenant, p_code);
    END $$`);
  const slow = await fastest();
  await owner.query(`${definition}; DROP FUNCTION public.platform_quick_permission(text, uuid, text)`);
  context.diagnostic(`1000 行：替身函数几乎不花时间时 ${cheap} 毫秒，每次 0.2 毫秒时 ${slow} 毫秒`);
});

/** 回退之前公开的模板。 */
let published;

check(
  '009 AC22：停服务、回退后管理员又只看平台权限，协作数据还在，上一版页面用的函数能用，收了权的进不来',
  async () => {
    const { owner: admin, peer, editor: writer, manager, visitor } = people;
    const stored = () =>
      rows(`SELECT (SELECT count(*)::int FROM rx_team.commits) AS commits,
      (SELECT count(*)::int FROM rx_team.records) AS records, (SELECT count(*)::int FROM rx_team.members) AS members`);
    published = await publicTemplates();
    const collaboration = await stored();
    assert.equal(await current.service.stop(), 0);
    // 手册的顺序：先在平台上收回非管理员的管理权限，否则回退会让他变成管理员
    await revoke(owner, writer.id, 'admin');
    assert.match(await deploy('rollback'), /旧页面恢复可写/);

    for (const caller of [admin, peer, manager]) assert.deepEqual(await summary(caller), ['admin', false], caller.name);
    await assert.rejects(rpc(writer, 'media_console_account'), denied);
    assert.equal((await rpc(admin, 'media_sso_admin_account')).userId, admin.id);
    // 上一版页面只列能用媒体的人
    assert.deepEqual(idsOf((await rpc(admin, 'media_sso_admin_users')).users), idsOf([admin, peer, writer, visitor]));
    await rpc(peer, 'media_admin_content_self', {
      p_kind: 'template',
      p_key: 'ceramic',
      p_action: 'withdraw',
      p_revision: published.ceramic.revision,
      p_request_id: randomUUID()
    });
    assert.equal((await publicTemplates()).ceramic, undefined);
    assert.deepEqual(await stored(), collaboration);
  }
);

check('009 AC22：回退以后用户的两台设备照常同步作品', () => syncWork(people.visitor));

check('009 AC22：回退以后还能再启用，原来的管理员里已经在平台上收了权的不挡路，也进不来', async () => {
  const { owner: admin, peer, manager } = people;
  await revoke(owner, manager.id, 'admin');
  await deploy('install');
  assert.match(await initialize(), /重新启用/);
  await restart();
  assert.deepEqual(Object.keys(await publicTemplates()), Object.keys(published));
  assert.equal((await request(workbenchPath, admin.token)).status, 200);
  for (const caller of [manager, peer]) assert.equal((await request(workbenchPath, caller.token)).status, 403);
  await merge(admin, '启用以后', [{ entity: 'PromptTemplate', id: randomUUID(), fields: template('after') }]);
  assert.ok('after' in (await publicTemplates()));
});
