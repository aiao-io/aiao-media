/**
 * 联合部署里的普通用户（MEDIA-US-213 的数据库部分）：不属于任何组织，令牌用数据库角色 platform_customer。
 *
 * 平台的角色、权限函数和令牌都是替身：证明的是媒体自己的授权和规则，不是平台的行为。
 */
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import test, { after, before } from 'node:test';
import {
  customerClaims,
  foreignCustomerTokens,
  grant,
  joinTenant,
  mediaSso,
  openToCustomers,
  platform,
  registerCustomer,
  revoke,
  useClaims
} from './platform-standin.mjs';
import { accessOf, executable, policiesOf, tablePrivileges, withdrawPublicExecution } from './public-user-access.mjs';
import {
  account,
  as,
  initialize,
  installedProject,
  jointProject,
  roles,
  rows,
  setDisabled,
  value
} from './workbench-fixture.mjs';

const denied = { code: '42501' };
const customer = 'platform_customer';
const pending = 'platform_consent_pending';

/** 只有账号，还没打开过媒体的普通用户。 */
async function publicUser(db, name) {
  const user = randomUUID();
  await db.query('INSERT INTO auth.users (id, email, email_confirmed_at) VALUES ($1, $2, now())', [
    user,
    `${name}@example.test`
  ]);
  await registerCustomer(db, user);
  return user;
}
/** 组织里的员工。 */
async function employee(db, name, actions = ['use']) {
  const user = await account(db, name);
  await joinTenant(db, user);
  for (const action of actions) await grant(db, user, action);
  return user;
}
/** 以普通用户的身份执行，令牌默认是从媒体登录的。 */
async function asPublic(db, user, work, { role = customer, ...token } = {}) {
  await db.query("SELECT set_config('request.jwt.claims', $1, false)", [
    JSON.stringify({ ...customerClaims({ user, ...token }), role })
  ]);
  try {
    return await as(db, user, work, role);
  } finally {
    await useClaims(db);
  }
}

/** 管理员给一个人加减积分。 */
const adjust = (user, delta, reason = '测试') =>
  as(
    db,
    admin,
    () =>
      value(db, 'SELECT public.media_admin_adjust_credits($1, $2, $3, $4, gen_random_uuid())', [
        admin,
        user,
        delta,
        reason
      ]),
    'service_role'
  );

/** 装好工作台的联合部署，媒体已经对外开放。 */
let db;
/** 两个普通用户。 */
let ada;
let ben;
let admin;
before(async () => {
  db = await jointProject();
  await withdrawPublicExecution(db);
  admin = await employee(db, 'admin', ['use', 'admin']);
  await initialize(db, admin);
  await openToCustomers(db, ['use']);
  [ada, ben] = [await publicUser(db, 'ada'), await publicUser(db, 'ben')];
});
after(() => db.close());

// ---- 授权和规则 ----

/** 登录限制的规则名：媒体自己的表都叫一个名字，存储和实时频道的表是共用的，各有一条。 */
const signInPolicy = name =>
  ({ 'storage.objects': 'media_sso_objects', 'realtime.messages': 'media_sso_realtime' })[name] ?? 'media_sso_session';
/** 平台自己给普通用户、没给员工的那一个函数。 */
const platformOnly = new Set(['platform_has_customer_permission(text,text)']);

/**
 * 员工有、普通用户不用带的限制。配置变更只有 media_config_changes 一条规则放行，没给普通用户，他们本来就读不到；
 * 这条限制调用的是后台的函数，带上它反而要把后台的函数授给普通用户。
 */
const staffOnlyRestrictions = new Set(['rx_change 的 media_config_changes_scope']);

/** 普通用户比员工多的权限，和少了的限制，逐条写明。 */
async function deviations() {
  const found = [];
  const [granted, staff] = [await tablePrivileges(db, customer), await tablePrivileges(db, 'authenticated')];
  for (const item of granted) if (!staff.has(item)) found.push(`比员工多：${item}`);
  const staffFunctions = await executable(db, 'authenticated');
  for (const name of await executable(db, customer))
    if (!staffFunctions.has(name) && !platformOnly.has(name)) found.push(`比员工多：执行 ${name}`);

  const [own, shared] = [await policiesOf(db, customer), await policiesOf(db, 'authenticated')];
  const has = (list, { name, policy }) => list.some(item => item.name === name && item.policy === policy);
  const reached = new Set([...granted].map(item => item.replace(/^\w+ /, '').replace(/ \(.*$/, '')));
  for (const policy of own) {
    if (policy.permissive && !has(shared, policy)) found.push(`比员工多：${policy.name} 的规则 ${policy.policy}`);
    if (!reached.has(policy.name)) found.push(`有规则但没有授权：${policy.name} 的 ${policy.policy}`);
  }
  for (const policy of shared)
    if (
      !policy.permissive &&
      reached.has(policy.name) &&
      !has(own, policy) &&
      !staffOnlyRestrictions.has(`${policy.name} 的 ${policy.policy}`)
    )
      found.push(`少了限制：${policy.name} 的 ${policy.policy}`);
  for (const name of reached) {
    if (!(await value(db, 'SELECT relrowsecurity FROM pg_class WHERE oid = $1::regclass', [name])))
      found.push(`没有开行级安全：${name}`);
    // 频道只用来收通知，限制也只写在读上；别的表读写都要限制
    const command = name === 'realtime.messages' ? 'r' : '*';
    if (
      !own.some(
        item => !item.permissive && item.name === name && item.policy === signInPolicy(name) && item.command === command
      )
    )
      found.push(`少了限制：${name} 的 ${signInPolicy(name)}`);
  }
  return [...new Set(found)].sort();
}

test('普通用户的授权和规则没有一项比员工多，碰得到的每张表都带登录限制', async () => {
  assert.ok((await tablePrivileges(db, customer)).size > 0, '普通用户还没有任何授权');
  assert.deepEqual(await deviations(), []);
});

test('清单写全了普通用户碰得到的每一项，没有多也没有少', async () => {
  const listed = JSON.parse(
    await readFile(new URL('../../deploy/self-sso-hosted/public-user-access.json', import.meta.url), 'utf8')
  );
  assert.deepEqual(Object.keys(listed).sort(), await accessOf(db, customer));
  for (const [item, reason] of Object.entries(listed)) assert.ok(reason.length >= 4, `${item} 没写为什么给`);
});

// ---- 用户端的全部数据库操作 ----

const sha256 = text => createHash('sha256').update(text).digest('hex');
const draft = text =>
  JSON.stringify({
    version: 1,
    state: {
      document: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] },
      fields: [],
      values: {}
    }
  });
const call = (name, ...args) => value(db, `SELECT public.${name}(${args.map((_, n) => `$${n + 1}`).join(', ')})`, args);
const json = content => JSON.stringify(content);

/** 连接、推送和拉取：函数、参数和表与同步适配器发出的一样。返回记录标识。 */
async function synchronize(user, workspace, others) {
  assert.ok(await call('rx_server_protocol'));
  const backend = await call('rx_backend_id');
  assert.deepEqual(await call('rx_caller_buckets'), ['public', `user:${user}`]);
  const [table] = await call('rx_check_rls', json([{ schema: 'public', table: 'media_sync_records' }]));
  assert.equal(table.rlsEnabled, true);
  const registered = await call('rx_entity_sync_info', 'public', 'MediaSyncRecord');
  assert.equal(registered.tableName, 'media_sync_records');
  // 频道都加入以后重算待拉数，登记信息一次问齐
  const entities = [{ namespace: 'public', entity: 'MediaSyncRecord' }];
  assert.deepEqual(await call('rx_entity_sync_infos', json(entities)), [registered]);

  const target = { schema: 'public', table: 'media_sync_records' };
  /** 每台设备一个编号，它的每条源变更再按先后编号：答复没收到时重推的是同样的编号，服务端靠它认出来。 */
  const device = randomUUID();
  let last = 0;
  const change = (type, { id, ...patch }) => {
    const at = new Date().toISOString();
    return {
      ...target,
      namespace: 'public',
      entity: 'MediaSyncRecord',
      entityId: id,
      type,
      branchId: 'main',
      patch,
      inversePatch: null,
      clientId: device,
      localId: ++last,
      transactionId: null,
      createdAt: at,
      updatedAt: at
    };
  };
  /** 推一批：新建的整行、改过的几列，和对应的源变更。返回每条记录的结果。 */
  const push = async ({ upserts = [], updates = [], changes }) => {
    const group = items =>
      items.length ? [{ ...target, data: items.map(item => ({ ...item, updatedBy: user })) }] : [];
    const receipt = await call(
      'rx_mutations',
      json(group(upserts.map(item => ({ ...item, createdBy: user })))),
      '[]',
      json(changes),
      true,
      json(group(updates)),
      true,
      '[]',
      backend
    );
    return receipt.entity_results.map(({ status, code }) => (code ? `${status} ${code}` : status));
  };
  const create = (...items) => push({ upserts: items, changes: items.map(item => change('INSERT', item)) });
  const revise = (...items) => push({ updates: items, changes: items.map(item => change('UPDATE', item)) });
  const id = randomUUID();
  const now = new Date().toISOString();
  const blank = {
    workspaceId: workspace,
    kind: 'draft',
    payload: draft('第一稿'),
    deleted: false,
    revision: 1,
    baseRevision: 0,
    createdAt: now,
    updatedAt: now
  };
  const row = { ...blank, id, sourceId: randomUUID() };
  // 同一批里写进别人工作区的那条被拒绝，不影响自己的
  const elsewhere = { ...blank, id: randomUUID(), sourceId: randomUUID(), workspaceId: others.workspace };
  assert.deepEqual(await create(row, elsewhere), ['applied', 'rejected 42501']);
  assert.deepEqual(await revise({ id, payload: draft('第二稿'), baseRevision: 1, revision: 2 }), ['applied']);

  // 没收到答复的设备再推一次：收过的不重复写；这中间又改了的，只写没收过的那几列
  const resent = { ...blank, id: randomUUID(), sourceId: randomUUID() };
  const first = change('INSERT', resent);
  const edit = { payload: draft('没收到答复又改了'), baseRevision: 1, revision: 2 };
  for (let n = 0; n < 2; n++)
    assert.deepEqual(await push({ upserts: [resent], changes: [first] }), ['applied'], `第 ${n + 1} 次`);
  assert.deepEqual(
    await push({ upserts: [{ ...resent, ...edit }], changes: [first, change('UPDATE', { id: resent.id, ...edit })] }),
    ['applied']
  );

  // 一个作品只有一条记录：换一个标识再建一次，整批退回，并说明撞上了哪一条规则
  const twin = { ...blank, id: randomUUID(), sourceId: row.sourceId };
  await assert.rejects(create({ ...blank, id: randomUUID(), sourceId: randomUUID() }, twin), { code: '23505' });

  assert.deepEqual(await revise({ id, deleted: true, baseRevision: 2, revision: 3 }), ['applied']);
  const gone = { id: randomUUID(), deleted: true, baseRevision: 1, revision: 2 };
  assert.deepEqual(await revise(gone, { ...gone, id: others.record }), ['rejected RX001', 'rejected 42501']);
  const probe = { namespace: 'public', entity: 'MediaSyncRecord', bucket: null, afterId: 0, excludeIds: [] };
  assert.deepEqual(await call('rx_pending_change_counts', json([probe]), ['main']), [5]);
  const changes = await rows(
    db,
    `SELECT type, "entityId" = $1 AS first FROM public.rx_change WHERE id > 0 AND bucket IS NULL AND namespace = 'public'
       AND entity = 'MediaSyncRecord' AND "branchId" = 'main' ORDER BY id LIMIT 1000`,
    [id]
  );
  assert.deepEqual(
    changes.map(({ type, first }) => `${type} ${first ? '第一条' : '第二条'}`),
    ['INSERT 第一条', 'UPDATE 第一条', 'INSERT 第二条', 'UPDATE 第二条', 'UPDATE 第一条']
  );
  return id;
}

/** 一张图片从登记、上传到删除、重新上传。返回前后两行登记、最后的路径和来源。 */
async function exchangeImage(user, workspace) {
  const source = randomUUID();
  const digest = sha256(source);
  const shape = { mimeType: 'image/png', width: 1, height: 1, bytes: 10, sha256: digest };
  const work = { version: 1, jobId: source, prompt: '海报', modelId: 'fixture', providerInstanceId: randomUUID() };
  await db.query(
    `INSERT INTO public.media_sync_records ("workspaceId", "sourceId", kind, payload) VALUES ($1, $2, 'work', $3)`,
    [workspace, source, json({ ...work, ...shape, createdAt: new Date().toISOString() })]
  );
  const upload = path =>
    rows(
      db,
      `INSERT INTO storage.objects (bucket_id, name, owner, owner_id) VALUES ('aiao-media-images', $1, $2::uuid, $2::uuid::text) RETURNING id`,
      [path, user]
    );
  const stored = () => rows(db, 'SELECT name FROM storage.objects ORDER BY name');
  const uploaded = file =>
    value(
      db,
      `UPDATE public.media_file_records SET status = 'uploaded', "baseRevision" = revision, revision = revision + 1
       WHERE id = $1 RETURNING revision`,
      [file]
    );

  assert.equal(await call('media_image_upload_allowed', workspace, source, digest), true);
  const path = `${user}/${workspace}/${source}/${digest}.png`;
  const file = await value(
    db,
    `INSERT INTO public.media_file_records
       ("workspaceId", "sourceId", version, path, "mimeType", width, height, bytes, sha256, status)
     VALUES ($1, $2, $3, $4, 'image/png', 1, 1, 10, $3, 'pending') RETURNING id`,
    [workspace, source, digest, path]
  );
  await upload(path);
  // 没传完再传一次，存储服务会改同一行
  await db.query(`UPDATE storage.objects SET metadata = '{}' WHERE name = $1`, [path]);
  await uploaded(file);
  assert.ok((await stored()).some(object => object.name === path));

  const conflict = randomUUID();
  await call('media_retain_image_conflict', workspace, conflict, source, [digest]);
  await call('media_release_image_conflict', workspace, conflict, source, 1);
  const request = randomUUID();
  assert.equal((await call('media_preview_image_delete', file)).allowed, true);
  assert.equal((await call('media_begin_image_delete', file, 2, 1, request)).state, 'pending');
  await db.query('DELETE FROM storage.objects WHERE name = $1', [path]);
  assert.equal((await call('media_complete_image_delete', request)).state, 'complete');
  assert.ok(await call('media_preview_image_reupload', workspace, source, digest));
  const next = await call('media_prepare_image_reupload', file, 3, 1, randomUUID());
  await upload(next.path);
  await uploaded(next.id);
  return { previous: file, file: next.id, path: next.path, source };
}

const report = (workspace, status) => ({
  id: randomUUID(),
  taskId: randomUUID(),
  workspaceId: workspace,
  model: 'fixture',
  providerId: randomUUID(),
  channel: 'proxy',
  status,
  startedAt: new Date().toISOString(),
  source: 'application',
  requestCount: null,
  providerUnits: null,
  verifiedCost: null,
  currency: null
});

/** 打开媒体、启用同步、同步、传图、上报任务、看积分，最后导出。全部以这个人自己的身份执行。 */
async function useProduct(user, others) {
  assert.equal(await call('media_sso_member_authorized'), true);
  assert.equal((await call('media_sync_capabilities')).rls, true);
  assert.equal((await call('media_file_capabilities')).privateBucket, 'aiao-media-images');
  const request = randomUUID();
  const workspace = await call('media_ensure_workspace', request);
  assert.equal((await call('media_ensure_workspace', request)).id, workspace.id);
  assert.deepEqual(await rows(db, 'SELECT id, owner_id FROM public.media_workspaces'), [
    { id: workspace.id, owner_id: user }
  ]);
  const record = await synchronize(user, workspace.id, others);
  const image = await exchangeImage(user, workspace.id);
  const task = report(workspace.id, 'processing');
  await call('media_submit_task_reports', json([task]));
  assert.deepEqual(await call('media_submit_task_reports', json([{ ...task, status: 'completed' }])), [task.id]);
  assert.deepEqual(await rows(db, 'SELECT balance, reserved FROM public.media_credit_accounts'), []);
  assert.deepEqual(await rows(db, 'SELECT * FROM public.media_credit_ledger'), []);
  const exported = await call('media_export_sync');
  assert.equal(exported.records.length, Number((await call('media_sync_status')).records));
  return { workspace: workspace.id, record, image, task: task.id };
}
const used = {};
test('普通用户能用用户端的全部数据库操作，和员工走同一套', async () => {
  const staff = await publicUser(db, 'staff');
  await db.query('DELETE FROM platform_registry.customers WHERE user_id = $1', [staff]);
  await joinTenant(db, staff);
  await grant(db, staff, 'use');
  const workspace = await value(db, 'SELECT id FROM public.media_workspaces WHERE owner_id = $1', [admin]);
  const record = await value(
    db,
    `INSERT INTO public.media_sync_records ("workspaceId", "sourceId", kind, payload, "createdBy", "updatedBy")
     VALUES ($1, $2, 'draft', $3, $4, $4) RETURNING id`,
    [workspace, randomUUID(), draft('管理员的'), admin]
  );
  used.staff = { user: staff, ...(await as(db, staff, () => useProduct(staff, { workspace, record }))) };
  used.ada = { user: ada, ...(await asPublic(db, ada, () => useProduct(ada, used.staff))) };
  used.ben = { user: ben, ...(await asPublic(db, ben, () => useProduct(ben, used.ada))) };
  await asPublic(db, ben, async () => {
    const before = await call('media_sync_status');
    assert.equal((await call('media_delete_remote_metadata', randomUUID())).affected, Number(before.active));
    assert.equal(Number((await call('media_sync_status')).active), 0);
  });
});

test('同步用的函数一个都不多给：收回清单里的任何一个，同步就走不完', async () => {
  const functions = [...(await executable(db, customer))].filter(name => name.startsWith('rx_'));
  assert.ok(functions.length > 20);
  /** 一个新来的人从头同步一遍。 */
  const newcomer = async name => {
    const user = await publicUser(db, name);
    const workspace = await asPublic(db, user, () => call('media_ensure_workspace', randomUUID()));
    return () => asPublic(db, user, () => synchronize(user, workspace.id, used.ada));
  };
  await (
    await newcomer('with-all')
  )();
  for (const name of functions) {
    const run = await newcomer(`without-${name.replace(/\W.*$/, '')}`);
    await db.exec(`REVOKE EXECUTE ON FUNCTION public.${name} FROM platform_customer`);
    try {
      await assert.rejects(run(), undefined, `${name} 没有用到`);
    } finally {
      await db.exec(`GRANT EXECUTE ON FUNCTION public.${name} TO platform_customer`);
    }
  }
});

/** 这个人读得到的全部数据。表名、哪一列是本人写在这里，少一张表用例会报出来。 */
const ownerOf = {
  media_workspaces: ['owner_id'],
  media_sync_records: ['createdBy', 'updatedBy'],
  media_file_records: ['createdBy', 'updatedBy'],
  media_task_reports: ['owner_id'],
  media_credit_accounts: ['user_id'],
  media_credit_ledger: ['user_id'],
  rx_change: [],
  'storage.objects': ['owner_id'],
  'realtime.messages': []
};
test('两个普通用户之间、普通用户和员工之间都读不到对方的数据', async () => {
  const readable = [...(await tablePrivileges(db, customer))].filter(
    item => item.startsWith('SELECT ') && !item.endsWith(')')
  );
  assert.deepEqual(readable.map(item => item.slice(7)).sort(), Object.keys(ownerOf).sort());
  for (const [n, name] of ['staff', 'ada', 'ben'].entries()) await adjust(used[name].user, 10 + n);
  const everyone = Object.values(used);
  for (const viewer of everyone) {
    const work = async () => {
      const seen = {};
      for (const table of Object.keys(ownerOf)) seen[table] = await rows(db, `SELECT * FROM ${table}`);
      return seen;
    };
    const seen = viewer === used.staff ? await as(db, viewer.user, work) : await asPublic(db, viewer.user, work);
    for (const [table, columns] of Object.entries(ownerOf)) {
      if (table !== 'realtime.messages') assert.ok(seen[table].length > 0, `${table} 里应当有本人的数据`);
      for (const row of seen[table])
        for (const column of columns) assert.equal(row[column], viewer.user, `${table}.${column}`);
    }
    // 变更日志没有归属列，里面带着工作区；整份数据里也不应当出现别人的标识
    const text = json(seen);
    for (const other of everyone.filter(item => item !== viewer))
      for (const id of [other.user, other.workspace, other.record, other.image.file, other.task])
        assert.equal(text.includes(id), false, '读到了别人的数据');
  }
});

test('普通用户改不了也删不掉别人的数据，写进别人的工作区被拒绝', async () => {
  for (const other of [used.staff, used.ben])
    await asPublic(db, ada, async () => {
      const affected = async (sql, ...args) => (await db.query(sql, args)).affectedRows;
      assert.equal(
        await affected('UPDATE public.media_file_records SET status = status WHERE id = $1', other.image.file),
        0
      );
      assert.equal(
        await affected('UPDATE public.media_sync_records SET payload = payload WHERE id = $1', other.record),
        0
      );
      assert.equal(await affected('UPDATE storage.objects SET metadata = NULL WHERE name = $1', other.image.path), 0);
      assert.equal(await affected('DELETE FROM storage.objects WHERE name = $1', other.image.path), 0);
      const refused = [
        ['INSERT INTO public.media_workspaces (owner_id, request_id) VALUES ($1, gen_random_uuid())', other.user],
        ['INSERT INTO public.media_accounts (user_id) VALUES ($1)', other.user],
        [
          `INSERT INTO public.media_sync_records ("workspaceId", "sourceId", kind, payload) VALUES ($1, gen_random_uuid(), 'draft', '${draft('')}')`,
          other.workspace
        ],
        [`INSERT INTO storage.objects (bucket_id, name) VALUES ('aiao-media-images', $1)`, `${other.image.path}.png`],
        ['SELECT public.media_image_upload_allowed($1, gen_random_uuid()::text, $2)', other.workspace, sha256('')],
        ['SELECT public.media_preview_image_delete($1)', other.image.file],
        ['SELECT public.media_begin_image_delete($1, 2, 1, gen_random_uuid())', other.image.file],
        ['SELECT public.media_prepare_image_reupload($1, 2, 1, gen_random_uuid())', other.image.file],
        [
          'SELECT public.media_retain_image_conflict($1, gen_random_uuid(), $2, $3)',
          other.workspace,
          other.image.source,
          [sha256('')]
        ],
        ['SELECT public.media_submit_task_reports($1)', json([report(other.workspace, 'processing')])]
      ];
      for (const [sql, ...args] of refused) await assert.rejects(db.query(sql, args), denied, sql);
    });
});

test('实时频道只收得到本人的和公共的通知，不能往频道里发', async () => {
  const mine = ['rx:changes', 'rx:changes:bucket:public', `rx:changes:bucket:user:${ada}`];
  const others = [`rx:changes:bucket:user:${ben}`, 'rx:changes:bucket:system', 'rx:team:system', 'other-app'];
  for (const topic of [...mine, ...others])
    await db.query("INSERT INTO realtime.messages VALUES ('broadcast', $1)", [topic]);
  const received = () => rows(db, 'SELECT topic FROM realtime.messages ORDER BY topic');
  assert.deepEqual(
    (await asPublic(db, ada, received)).map(row => row.topic),
    mine
  );
  assert.deepEqual(await asPublic(db, ada, received, foreignCustomerTokens.别的应用), []);
  await assert.rejects(
    asPublic(db, ada, () => db.query("INSERT INTO realtime.messages VALUES ('broadcast', $1)", [mine[2]])),
    denied
  );
});

// ---- 变更日志 ----

/** 直接调推送函数，不按用户端的规矩来：日志写什么由调用者填，`writes` 是同一次的业务写入。 */
const pushRaw = (logs, { upserts = [], deletes = [], updates = [] } = {}) =>
  call(
    'rx_mutations',
    json(upserts),
    json(deletes),
    json(
      logs.map((log, n) => ({
        schema: 'public',
        namespace: 'public',
        inversePatch: null,
        clientId: randomUUID(),
        localId: n + 1,
        branchId: 'main',
        ...log
      }))
    ),
    true,
    json(updates)
  );
/** 只写日志的推送：换一个分支，就不用改业务表。 */
const pushElsewhere = log =>
  pushRaw([{ branchId: randomUUID(), entity: 'Any', entityId: randomUUID(), type: 'UPDATE', patch: { a: 1 }, ...log }]);
/** 日志和分支登记的行数：被拒绝的推送一行都不能留下。 */
const logged = async () =>
  json(
    await rows(
      db,
      `SELECT (SELECT count(*) FROM public.rx_change) AS changes, (SELECT count(*) FROM public.rx_change_history) AS history,
         (SELECT count(*) FROM public.rx_branch_owner) AS branches`
    )
  );

test('用户端只推主分支：谁都不能把日志写进别的分支，也占不了分支的名字', async () => {
  const before = await logged();
  await assert.rejects(asPublic(db, ada, pushElsewhere), denied);
  for (const staff of [used.staff.user, admin]) await assert.rejects(as(db, staff, pushElsewhere), denied);
  // 日志的标识已经用过时不会再写一行，名字也不能占
  const [{ clientId, localId }] = await rows(
    db,
    'SELECT "clientId", "localId" FROM public.rx_change WHERE "clientId" IS NOT NULL LIMIT 1'
  );
  await assert.rejects(
    asPublic(db, ada, () => pushElsewhere({ clientId, localId })),
    denied
  );
  assert.equal(await logged(), before);
});

test('日志写的是哪个实体，改的就得是哪一行：不能拿自己的数据冒充别人的记录、模板和没登记的实体', async () => {
  const workspace = await value(db, 'SELECT id FROM public.media_workspaces WHERE owner_id = $1', [admin]);
  const now = new Date().toISOString();
  /** 登记一张自己的图片，`id` 由写的人定，日志里说它是别的。 */
  const disguise = (user, own, id, log) => {
    const source = randomUUID();
    const digest = sha256(source);
    const file = {
      id,
      workspaceId: own.workspace,
      sourceId: source,
      version: digest,
      path: `${user}/${own.workspace}/${source}/${digest}.png`,
      mimeType: 'image/png',
      width: 1,
      height: 1,
      bytes: 10,
      sha256: digest,
      status: 'pending',
      deleted: false,
      revision: 1,
      baseRevision: 0,
      createdBy: user,
      updatedBy: user,
      createdAt: now,
      updatedAt: now
    };
    const table = 'media_file_records';
    return pushRaw([{ table, entityId: id, type: 'INSERT', ...log }], {
      upserts: [{ schema: 'public', table, data: [file] }]
    });
  };
  const forged = { workspaceId: used.ada.workspace, kind: 'draft', payload: '假的' };
  const attempts = [
    [used.ada.record, { entity: 'MediaSyncRecord', patch: forged }],
    [used.ada.record, { entity: 'MediaSyncRecord', type: 'UPDATE', patch: { deleted: true } }],
    [randomUUID(), { entity: 'MediaSyncRecord', patch: forged }],
    [randomUUID(), { entity: 'MediaPromptTemplate', patch: { workspaceId: workspace, title: '假模板' } }],
    [randomUUID(), { entity: 'MediaFileRecord', patch: {} }],
    [randomUUID(), { entity: 'MediaSyncRecord', namespace: 'other', patch: {} }]
  ];
  // 推送先看表登记成了哪个实体，对不上的整批退回，什么都没写
  const mismatched = { code: 'RX002' };
  const before = await logged();
  for (const [id, log] of attempts) {
    await assert.rejects(
      asPublic(db, ben, () => disguise(ben, used.ben, id, log)),
      mismatched,
      json(log)
    );
    await assert.rejects(
      as(db, used.staff.user, () => disguise(used.staff.user, used.staff, id, log)),
      mismatched,
      json(log)
    );
  }
  assert.equal(await logged(), before);
});

const table = 'media_sync_records';
const entity = 'MediaSyncRecord';
const at = () => new Date().toISOString();
/** 自己的一份新草稿。 */
const freshDraft = (user, workspace, patch = {}) => ({
  id: randomUUID(),
  workspaceId: workspace,
  sourceId: randomUUID(),
  kind: 'draft',
  payload: draft('新的'),
  deleted: false,
  revision: 1,
  baseRevision: 0,
  createdBy: user,
  updatedBy: user,
  createdAt: at(),
  updatedAt: at(),
  ...patch
});
const logsOf = ids =>
  rows(
    db,
    `SELECT type, entity, "branchId", "entityId", "afterData", patch FROM public.rx_change WHERE "entityId" = ANY ($1) ORDER BY id`,
    [ids]
  );

test('日志照真正落库的行写：载荷里另外说的内容不算，换个实体名整批退回，别人的记录改不了也留不下日志', async () => {
  const everyone = { ben: work => asPublic(db, ben, work), staff: work => as(db, used.staff.user, work) };
  for (const [name, run] of Object.entries(everyone)) {
    const own = used[name];
    const row = freshDraft(own.user, own.workspace);
    const push = log =>
      run(() =>
        pushRaw([{ table, entity, entityId: row.id, type: 'INSERT', ...log }], { upserts: [{ table, data: [row] }] })
      );
    for (const log of [{ entity: 'MediaPromptTemplate' }, { entity: 'Any' }, { namespace: 'other' }])
      await assert.rejects(push(log), { code: 'RX002' }, json(log));
    assert.deepEqual(await logsOf([row.id]), []);

    await push({ patch: { ...row, workspaceId: used.ada.workspace, payload: '假的' } });
    const [log, ...rest] = await logsOf([row.id]);
    assert.deepEqual(rest, []);
    for (const written of [log.afterData, log.patch])
      assert.deepEqual([written.workspaceId, written.payload], [own.workspace, row.payload], name);

    const before = await logged();
    const theirs = { id: used.ada.record, deleted: true, baseRevision: 3, revision: 4, updatedBy: own.user };
    const result = await run(() =>
      call(
        'rx_mutations',
        '[]',
        '[]',
        json([{ table, entity, namespace: 'public', entityId: theirs.id, type: 'UPDATE', patch: theirs, localId: 1 }]),
        true,
        json([{ table, data: [theirs] }]),
        true
      )
    );
    assert.deepEqual(
      result.entity_results.map(item => `${item.status} ${item.code}`),
      ['rejected 42501']
    );
    assert.equal(await logged(), before, name);
  }
});

test('表上的规则少了一条时，日志这一层仍然拒绝，整批退回', async () => {
  const workspace = await value(db, 'SELECT id FROM public.media_workspaces WHERE owner_id = $1', [admin]);
  const before = [await logged(), (await rows(db, 'SELECT id FROM public.media_prompt_templates')).length];
  const refusal = { ...denied, message: 'The change does not belong to the caller' };
  await db.exec(`ALTER TABLE public.media_prompt_templates DISABLE ROW LEVEL SECURITY;
    GRANT SELECT, INSERT, UPDATE ON public.media_prompt_templates TO platform_customer`);
  try {
    const everyone = [
      [ben, work => asPublic(db, ben, work)],
      [used.staff.user, work => as(db, used.staff.user, work)]
    ];
    for (const [user, run] of everyone) {
      const id = randomUUID();
      const data = {
        id,
        workspaceId: workspace,
        key: id,
        title: '模板',
        prompt: '画',
        tags: [],
        enabled: true,
        revision: 1,
        createdBy: user,
        updatedBy: user,
        createdAt: at(),
        updatedAt: at()
      };
      const log = { table: 'media_prompt_templates', entity: 'MediaPromptTemplate', entityId: id, type: 'INSERT' };
      const upserts = [{ table: 'media_prompt_templates', data: [data] }];
      await assert.rejects(
        run(() => pushRaw([{ ...log, patch: data }], { upserts })),
        refusal
      );
    }
  } finally {
    await db.exec(`REVOKE ALL ON public.media_prompt_templates FROM platform_customer;
      ALTER TABLE public.media_prompt_templates ENABLE ROW LEVEL SECURITY`);
  }
  assert.deepEqual([await logged(), (await rows(db, 'SELECT id FROM public.media_prompt_templates')).length], before);
});

test('一次推一批、直接写表，普通用户和员工都照常记日志，只有本人读得到', async () => {
  const people = [
    [await publicUser(db, 'batch'), work => asPublic(db, people[0][0], work)],
    [await employee(db, 'batch-staff'), work => as(db, people[1][0], work)]
  ];
  for (const [user, run] of people) {
    const { id: workspace } = await run(() => call('media_ensure_workspace', randomUUID()));
    const items = Array.from({ length: 30 }, () => freshDraft(user, workspace));
    const ids = items.map(item => item.id);
    const logs = (type, list) => list.map(item => ({ table, entity, entityId: item.id, type, patch: item }));
    const edits = (revision, patch) =>
      ids.map(id => ({ id, baseRevision: revision - 1, revision, updatedBy: user, ...patch }));
    await run(async () => {
      await pushRaw(logs('INSERT', items), { upserts: [{ table, data: items }] });
      for (const list of [edits(2, { payload: draft('改过') }), edits(3, { deleted: true })])
        await pushRaw(logs('UPDATE', list), { updates: [{ table, data: list }] });
      // 不经过推送函数，按接口直接改一行
      await db.query(
        `UPDATE public.media_sync_records SET deleted = false, "baseRevision" = 3, revision = 4 WHERE id = $1`,
        [ids[0]]
      );
    });
    const written = await logsOf(ids);
    assert.deepEqual(
      ['INSERT', 'UPDATE'].map(type => written.filter(log => log.type === type).length),
      [30, 61]
    );
    assert.ok(written.every(log => log.entity === entity && log.branchId === 'main'));
    const count = () => value(db, 'SELECT count(*)::int FROM public.rx_change WHERE "entityId" = ANY ($1)', [ids]);
    assert.equal(await run(count), 91);
    assert.equal(await asPublic(db, ben, count), 0);
    assert.equal(await as(db, used.staff.user, count), 0);
  }
});

test('管理员的配置照常推送：新增、修改、删除，同一批里新增又删除', async () => {
  const workspace = await value(db, 'SELECT id FROM public.media_workspaces WHERE owner_id = $1', [admin]);
  const [table, entity] = ['media_prompt_templates', 'MediaPromptTemplate'];
  const [kept, brief] = [randomUUID(), randomUUID()];
  const now = new Date().toISOString();
  const shape = {
    workspaceId: workspace,
    title: '模板',
    prompt: '画一张{主题}',
    tags: [],
    enabled: true,
    revision: 1,
    createdBy: admin,
    updatedBy: admin,
    createdAt: now,
    updatedAt: now
  };
  const template = id => ({ ...shape, id, key: id });
  const log = (type, entityId, patch = null) => ({ table, entity, entityId, type, patch });
  await as(db, admin, async () => {
    await pushRaw([log('INSERT', kept, template(kept))], {
      upserts: [{ schema: 'public', table, data: [template(kept)] }]
    });
    await pushRaw([log('UPDATE', kept, { title: '改过' })], {
      updates: [{ schema: 'public', table, data: [{ id: kept, title: '改过', updatedBy: admin }] }]
    });
    await pushRaw([log('DELETE', kept), log('INSERT', brief, template(brief)), log('DELETE', brief)], {
      deletes: [{ schema: 'public', table, ids: [kept, brief] }]
    });
  });
  const changes = await rows(
    db,
    `SELECT type, "entityId" = $1 AS kept FROM public.rx_change WHERE "entityId" IN ($1, $2) ORDER BY id`,
    [kept, brief]
  );
  assert.deepEqual(
    changes.map(change => `${change.type} ${change.kept ? '留过的' : '没留的'}`),
    ['INSERT 留过的', 'UPDATE 留过的', 'DELETE 留过的'],
    '同一批里新增又删除的，库里什么都没变，不记日志'
  );
});

// ---- 停用和撤权 ----

/** 这个令牌在媒体里什么都做不了：核对不通过，已有的数据读不到，也写不进去。 */
async function shutOut(user, token) {
  const before = await logged();
  await asPublic(
    db,
    user,
    async () => {
      assert.equal(await call('media_sso_member_authorized'), false);
      for (const table of Object.keys(ownerOf).filter(name => name !== 'realtime.messages'))
        assert.deepEqual(await rows(db, `SELECT * FROM ${table}`), [], table);
      for (const name of ['media_sync_capabilities', 'media_file_capabilities', 'media_export_sync'])
        await assert.rejects(call(name), denied, name);
      assert.equal(Number((await call('media_sync_status')).records), 0);
      await assert.rejects(call('media_ensure_workspace', randomUUID()), denied);
      await assert.rejects(call('media_submit_task_reports', '[]'), denied);
      await assert.rejects(
        db.query(`INSERT INTO storage.objects (bucket_id, name) VALUES ('aiao-media-images', $1)`, [
          used.ada.image.path
        ]),
        denied
      );
      // 推送：别的分支和主分支都不收
      await assert.rejects(pushElsewhere(), denied);
      const { workspace } = used.ada;
      const row = { id: randomUUID(), workspaceId: workspace, kind: 'draft', payload: draft('写不进') };
      const own = { ...row, sourceId: randomUUID(), createdBy: user, updatedBy: user };
      const table = 'media_sync_records';
      await assert.rejects(
        pushRaw([{ table, entity: 'MediaSyncRecord', entityId: row.id, type: 'INSERT', patch: row }], {
          upserts: [{ schema: 'public', table, data: [own] }]
        }),
        denied
      );
    },
    token
  );
  assert.equal(await logged(), before);
}
test('没有权限、改成内部应用、被停用、拿别处的令牌，普通用户都进不来，恢复以后马上能用', async () => {
  const welcome = () => asPublic(db, ada, async () => assert.equal(await call('media_sso_member_authorized'), true));
  for (const token of Object.values(foreignCustomerTokens)) await shutOut(ada, token);
  await welcome();

  await openToCustomers(db);
  await shutOut(ada);
  await openToCustomers(db, ['admin']);
  await shutOut(ada);
  await openToCustomers(db, ['use']);
  await welcome();

  await setDisabled(db, ada, true);
  await shutOut(ada);
  await setDisabled(db, ada, false);
  await welcome();

  const nobody = randomUUID();
  await db.query('INSERT INTO auth.users (id, email, email_confirmed_at) VALUES ($1, $2, now())', [
    nobody,
    'nobody@example.test'
  ]);
  await shutOut(nobody);
});

test('被拒绝时问得到原因：应用没开放、没有使用权限、在媒体停用，能用的没有原因', async () => {
  const user = await publicUser(db, 'refused');
  const reason = (token = {}) => asPublic(db, user, () => call('media_sso_refusal'), token);
  assert.equal(await reason(), null);
  for (const token of Object.values(foreignCustomerTokens)) assert.equal(await reason(token), 'no_permission');
  await openToCustomers(db, ['admin']);
  assert.equal(await reason(), 'no_permission');
  await openToCustomers(db);
  assert.equal(await reason(), 'app_closed');
  await openToCustomers(db, ['use']);
  await setDisabled(db, user, true);
  assert.equal(await reason(), 'disabled');
  await setDisabled(db, user, false);
  assert.equal(await reason(), null);

  const colleague = await employee(db, 'refused-staff');
  const ask = () => as(db, colleague, () => call('media_sso_refusal'));
  assert.equal(await ask(), null);
  await revoke(db, colleague, 'use');
  assert.equal(await ask(), 'no_permission');

  // 账号已经删了，令牌还没到期：平台不认这个会话，页面要请他重新登录
  await db.query('DELETE FROM platform_registry.customers WHERE user_id = $1', [user]);
  await db.query('DELETE FROM auth.users WHERE id = $1', [user]);
  await assert.rejects(reason(), denied);
  await assert.rejects(reason({ role: 'anon' }), denied);
});

test('还没同意协议的令牌在媒体里没有任何授权', async () => {
  assert.deepEqual([...(await tablePrivileges(db, pending))], []);
  const own = [...(await executable(db, pending))].filter(name => !name.startsWith('platform_'));
  assert.deepEqual(own, []);
  await assert.rejects(
    asPublic(db, ada, () => call('media_sso_member_authorized'), { role: pending }),
    denied
  );
});

test('普通用户打不开后台：管理、工作台和成员函数都拒绝，给了管理权限代码也不行', async () => {
  const management = [...(await executable(db, 'authenticated'))].filter(name => /admin|console|rx_team/.test(name));
  assert.ok(management.length > 50);
  const granted = await executable(db, customer);
  assert.deepEqual(
    management.filter(name => granted.has(name)),
    []
  );
  await openToCustomers(db, ['use', 'admin']);
  try {
    for (const sql of [
      'SELECT public.media_admin_authorized()',
      'SELECT public.media_console_identity()',
      'SELECT public.media_console_account()',
      'SELECT public.media_console_users()',
      "SELECT public.media_sso_admin_users('', 1, 25)",
      'SELECT public.media_sso_admin_account()',
      `SELECT public.media_sso_admin_credit_adjust('${ada}', 1, '自己加', gen_random_uuid())`,
      'SELECT * FROM public.media_admin_memberships',
      'SELECT * FROM public.media_platform_configuration',
      'SELECT * FROM public.media_prompt_templates',
      'SELECT * FROM rx_team.members'
    ])
      await assert.rejects(
        asPublic(db, ada, () => db.query(sql)),
        denied,
        sql
      );
    await db.query("SELECT set_config('request.jwt.claims', $1, false)", [json(customerClaims({ user: ada }))]);
    await db.query("SELECT set_config('request.jwt.claim.sub', $1, false)", [ada]);
    assert.equal(await value(db, "SELECT media_private.sso_permission('use')"), true);
    assert.equal(await value(db, "SELECT media_private.sso_permission('admin')"), false);
    assert.equal(await value(db, 'SELECT public.media_admin_authorized()'), false);
    // 旧的管理入口先核对令牌，再用服务端密钥问这个人是不是管理员
    const asked = () => value(db, 'SELECT public.media_admin_authorized($1)', [ada]);
    for (const caller of [ada, null]) assert.equal(await as(db, caller, asked, 'service_role'), false);
  } finally {
    await openToCustomers(db, ['use']);
  }
});

test('没有组织也能记账：没有积分时说明积分不足，管理员发了以后才能生成，不自动送', async () => {
  const user = await publicUser(db, 'newcomer');
  await asPublic(db, user, async () => {
    assert.equal(await call('media_sso_member_authorized'), true);
    assert.deepEqual(await rows(db, 'SELECT * FROM public.media_credit_accounts'), []);
  });
  const task = randomUUID();
  const usage = [sha256('task'), sha256('token'), 'text-to-image', 'fixture', '测试模型'];
  const reserve = () =>
    as(db, null, () => call('media_reserve_generation', user, task, 2, ...usage), 'media_sso_runtime');
  await assert.rejects(reserve(), { code: 'PT402' });
  await adjust(user, 5);
  assert.equal((await reserve()).state, 'reserved');
  await as(db, null, () => call('media_settle_credits', task, true), 'media_sso_runtime');
  await asPublic(db, user, async () => {
    assert.deepEqual(await rows(db, 'SELECT balance, reserved FROM public.media_credit_accounts'), [
      { balance: 3, reserved: 0 }
    ]);
    assert.deepEqual(
      (await rows(db, 'SELECT delta, source FROM public.media_credit_ledger ORDER BY id')).map(json),
      [
        { delta: 5, source: 'admin' },
        { delta: -2, source: 'generation' }
      ].map(json)
    );
  });
  await setDisabled(db, user, true);
  await assert.rejects(
    as(db, null, () => call('media_reserve_generation', user, randomUUID(), 1, ...usage), 'media_sso_runtime'),
    denied
  );
});

test('多授一项、少一条限制，上面的比对都报得出来', async () => {
  const changes = {
    'GRANT SELECT ON public.media_provider_policies TO platform_customer': [
      '少了限制：media_provider_policies 的 media_sso_session'
    ],
    'GRANT DELETE ON public.media_sync_records TO platform_customer': ['比员工多：DELETE media_sync_records'],
    'GRANT EXECUTE ON FUNCTION public.media_settle_credits(uuid, boolean) TO platform_customer': [
      '比员工多：执行 media_settle_credits(uuid,boolean)'
    ],
    'CREATE POLICY everyone ON public.media_sync_records FOR SELECT TO platform_customer USING (true)': [
      '比员工多：media_sync_records 的规则 everyone'
    ],
    'DROP POLICY media_sso_session ON public.media_credit_ledger': [
      '少了限制：media_credit_ledger 的 media_sso_session'
    ],
    'ALTER POLICY media_sync_record_scope ON public.rx_change TO authenticated': [
      '少了限制：rx_change 的 media_sync_record_scope'
    ],
    'ALTER TABLE public.media_workspaces DISABLE ROW LEVEL SECURITY': ['没有开行级安全：media_workspaces']
  };
  for (const [sql, expected] of Object.entries(changes)) {
    await db.exec('BEGIN');
    try {
      await db.exec(sql);
      assert.deepEqual(await deviations(), expected, sql);
    } finally {
      await db.exec('ROLLBACK');
    }
  }
  assert.deepEqual(await deviations(), []);
});

// ---- 后台 ----

/** 管理员在后台做的事：现在的页面用 media_console_*，上一版页面用 media_sso_admin_*。 */
const manage = (name, ...args) => as(db, admin, () => call(name, ...args));
const listed = async (query, name = 'media_console_users') => (await manage(name, query)).users;
const missing = { code: 'PT404' };

test('后台看不到没用过媒体的普通用户，按完整邮箱也搜不到，操作时和不存在的账号回答相同', async () => {
  const user = await publicUser(db, 'visitor');
  for (const name of ['media_console_users', 'media_sso_admin_users']) {
    assert.deepEqual(await listed('visitor@example.test', name), [], name);
    assert.equal(
      (await listed('', name)).some(item => item.id === user),
      false,
      name
    );
  }
  for (const target of [user, randomUUID()]) {
    await assert.rejects(manage('media_console_set_account', target, 0, true, randomUUID(), '试试'), missing);
    await assert.rejects(manage('media_console_credit_adjust', target, 1, '试试', randomUUID()), missing);
    await assert.rejects(manage('media_console_credit_read', target), missing);
    await assert.rejects(manage('media_sso_admin_set_account', target, 0, true, randomUUID(), '试试'), denied);
    await assert.rejects(manage('media_sso_admin_credit_adjust', target, 1, '试试', randomUUID()), denied);
  }
  assert.deepEqual(await rows(db, 'SELECT * FROM public.media_accounts WHERE user_id = $1', [user]), []);
  assert.deepEqual(await rows(db, 'SELECT * FROM public.media_credit_accounts WHERE user_id = $1', [user]), []);
});

test('后台找得到用过媒体的普通用户，能停用、恢复、调整积分和查流水，马上生效', async () => {
  const user = await publicUser(db, 'painter');
  const enter = () => asPublic(db, user, () => call('media_sso_member_authorized'));
  assert.equal(await enter(), true);
  for (const name of ['media_console_users', 'media_sso_admin_users']) {
    const [found, ...rest] = await listed('painter@', name);
    assert.deepEqual(rest, [], name);
    assert.deepEqual(
      { id: found.id, email: found.email, admin: found.admin, disabled: found.disabled, balance: found.balance },
      { id: user, email: 'painter@example.test', admin: false, disabled: false, balance: 0 },
      name
    );
  }

  const [{ revision }] = await listed('painter@');
  const { account: stopped } = await manage('media_console_set_account', user, revision, true, randomUUID(), '违规');
  assert.equal(await enter(), false);
  assert.equal((await listed('painter@'))[0].disabled, true);
  await manage('media_console_set_account', user, stopped.revision, false, randomUUID());
  assert.equal(await enter(), true);

  await manage('media_console_credit_adjust', user, 8, '活动赠送', randomUUID());
  await manage('media_sso_admin_credit_adjust', user, -3, '更正', randomUUID());
  const ledger = await manage('media_console_credit_read', user, null, 1);
  assert.equal(ledger.account.balance, 5);
  assert.deepEqual(
    ledger.entries.map(entry => entry.reason),
    ['更正', '活动赠送']
  );
  assert.equal(ledger.people[user].email, 'painter@example.test');
  const task = randomUUID();
  const usage = [sha256('task'), sha256('token'), 'text-to-image', 'fixture', '测试模型'];
  await as(db, null, () => call('media_reserve_generation', user, task, 2, ...usage), 'media_sso_runtime');
  const { tasks } = await as(db, admin, () =>
    value(db, 'SELECT public.media_console_tasks(p_query => $1)', ['painter@'])
  );
  assert.deepEqual(
    tasks.map(item => [item.id, item.email]),
    [[task, 'painter@example.test']]
  );
  const audit = await as(db, admin, () =>
    value(db, 'SELECT public.media_console_audit(p_page => 1, p_query => $1)', ['painter@'])
  );
  assert.equal(audit.total, 4);
});

test('没经过登记、直接建了工作区的普通用户，后台也找得到；应用改成内部以后看不到', async () => {
  const user = await publicUser(db, 'bypass');
  await asPublic(db, user, () =>
    db.query('INSERT INTO public.media_workspaces (owner_id, request_id) VALUES ($1, gen_random_uuid())', [user])
  );
  assert.equal((await listed('bypass@')).length, 1);
  await openToCustomers(db);
  assert.deepEqual(await listed('bypass@'), []);
  await openToCustomers(db, ['use']);
  assert.equal((await listed('bypass@')).length, 1);
});

test('后台的用户列表标明是员工还是普通用户，分不清两种的独立部署不标', async () => {
  const user = await publicUser(db, 'labelled');
  const colleague = await employee(db, 'labelled-staff');
  const kinds = async () => Object.fromEntries((await listed('labelled')).map(item => [item.id, item.accountKind]));
  assert.deepEqual(await kinds(), { [colleague]: 'staff' });
  await asPublic(db, user, () => call('media_sso_member_authorized'));
  assert.deepEqual(await kinds(), { [colleague]: 'staff', [user]: 'customer' });
  const [manager] = await listed('admin@');
  assert.deepEqual([manager.admin, manager.accountKind], [true, 'staff']);

  const standalone = await installedProject();
  try {
    const owner = await account(standalone, 'owner', { admin: true });
    const [found] = await as(
      standalone,
      owner,
      async () => (await value(standalone, 'SELECT public.media_console_users()')).users
    );
    assert.deepEqual([found.id, 'accountKind' in found], [owner, false]);
  } finally {
    await standalone.close();
  }
});

test('普通用户不在成员候选里，也加不进工作台', async () => {
  const candidates = await as(db, admin, () =>
    value(db, 'SELECT public.media_console_users(p_candidates => true, p_limit => 100)')
  );
  assert.deepEqual(
    candidates.users.map(user => user.id),
    [admin]
  );
  await openToCustomers(db, ['use', 'admin']);
  try {
    for (const permissions of Object.values(roles))
      await assert.rejects(manage('media_console_add_member', ada, permissions), {
        code: '23514',
        detail: 'platform_permission_missing'
      });
  } finally {
    await openToCustomers(db, ['use']);
  }
});

test('员工的名单不变：有使用权限的都在，没用过的也在，离开组织以后不在', async () => {
  const colleague = await employee(db, 'colleague');
  assert.equal((await listed('colleague@')).length, 1);
  assert.equal((await listed('colleague@', 'media_sso_admin_users')).length, 1);
  // 员工按权限列出来，打开媒体时不写账号行
  assert.equal(await as(db, colleague, () => call('media_sso_member_authorized')), true);
  assert.deepEqual(await rows(db, 'SELECT * FROM public.media_accounts WHERE user_id = $1', [colleague]), []);
  await setDisabled(db, colleague, false);
  assert.equal((await listed('colleague@')).length, 1, '有账号行的员工也只列一次');
  await revoke(db, colleague, 'use');
  assert.deepEqual(await listed('colleague@'), []);
});

// ---- 注销 ----

/** 平台以属主身份执行清理函数，没有登录会话。 */
const erase = user => db.query('SELECT media_private.erase_account($1)', [user]);
const objectsOf = async user =>
  (await rows(db, 'SELECT name FROM media_private.account_objects($1) AS name ORDER BY name', [user])).map(
    row => row.name
  );
/** 存储接口删原图，连同文件一起删，不经过 SQL；这里只有元数据，直接删行。 */
const deleteObjects = user => db.query("DELETE FROM storage.objects WHERE split_part(name, '/', 1) = $1", [user]);

/** 除了平台和账号自己的表，数据库里的每一行。 */
async function everything() {
  const tables = await rows(
    db,
    `SELECT c.oid::regclass::text AS name FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE c.relkind = 'r' AND n.nspname NOT IN ('pg_catalog', 'information_schema', 'auth', 'platform_registry')`
  );
  const found = new Set();
  for (const { name } of tables)
    for (const { row } of await rows(db, `SELECT to_jsonb(t)::text AS row FROM ${name} t`)) found.add(`${name} ${row}`);
  return found;
}
/**
 * 只可能是以前留下的日志，现在写不进去：自己分支上的，和主分支上实体名写错的。
 * 实体名写错的没有记录可以对，只有变更历史写着是谁推的。
 */
async function leaveOldLogs(user, name, made) {
  await db.query('INSERT INTO public.rx_branch_owner ("branchId", "ownerId") VALUES ($1, $2)', [
    `${name}-branch`,
    user
  ]);
  const log = (entity, entityId, branchId) =>
    value(
      db,
      `INSERT INTO public.rx_change (namespace, entity, "entityId", type, patch, "branchId", "afterData")
       VALUES ('public', $1, $2, 'UPDATE', $3, $4, $3) RETURNING id`,
      [entity, entityId, json({ title: `${name}的草稿` }), branchId]
    );
  await log('MediaSyncRecord', made.record, `${name}-branch`);
  const misnamed = await log('Renamed', randomUUID(), 'main');
  await db.query(
    `INSERT INTO public.rx_change_history ("changeId", namespace, entity, "entityId", type, "afterData", actor, source)
     SELECT id, namespace, entity, "entityId", type, "afterData", $2, 'push' FROM public.rx_change WHERE id = $1`,
    [misnamed, user]
  );
}
/** 用过媒体的普通用户：有记录、原图、任务、积分流水、被停用过，也删过数据。 */
async function customerWithHistory(name) {
  const user = await publicUser(db, name);
  const data = await asPublic(db, user, async () => {
    const made = await useProduct(user, used.staff);
    await call('media_delete_remote_metadata', randomUUID());
    return made;
  });
  await leaveOldLogs(user, name, data);
  await manage('media_console_credit_adjust', user, 9, `给${name}的补偿`, randomUUID());
  const usage = [sha256('task'), sha256('token'), 'text-to-image', 'fixture', '测试模型'];
  for (const received of [true, false]) {
    const task = randomUUID();
    await as(db, null, () => call('media_reserve_generation', user, task, 2, ...usage), 'media_sso_runtime');
    await as(db, null, () => call('media_settle_credits', task, received), 'media_sso_runtime');
  }
  const [{ revision }] = await listed(`${name}@`);
  const { account: stopped } = await manage(
    'media_console_set_account',
    user,
    revision,
    true,
    randomUUID(),
    `${name}违规`
  );
  await manage('media_console_set_account', user, stopped.revision, false, randomUUID());
  return { user, ...data };
}

test('注销清理登记在平台上，引用账号的表一张不漏，接口的任何角色都调不动', async () => {
  const [registered] = await rows(db, 'SELECT app_id, cleanup FROM platform_registry.cleanups');
  assert.deepEqual(registered, { app_id: platform.app, cleanup: 'media_private.erase_account(uuid)' });
  assert.deepEqual(await rows(db, 'SELECT * FROM platform_registry.unregistered_references()'), []);
  for (const role of ['anon', 'authenticated', 'service_role', 'media_sso_runtime', customer, pending])
    for (const name of ['erase_account', 'account_objects'])
      assert.equal(
        await value(db, 'SELECT has_function_privilege($1, $2, $3)', [role, `media_private.${name}(uuid)`, 'EXECUTE']),
        false,
        `${role} ${name}`
      );
});

test('原图没删完就拒绝，什么都没动；删完以后只清这个人的，账务去掉身份后保留，可以重跑', async () => {
  const leaver = await customerWithHistory('leaver');
  const before = await everything();
  assert.deepEqual(await objectsOf(leaver.user), [leaver.image.path]);
  await assert.rejects(erase(leaver.user), { code: 'PT409', message: /originals/ });
  assert.deepEqual(await everything(), before);

  await deleteObjects(leaver.user);
  assert.deepEqual(await objectsOf(leaver.user), []);
  await erase(leaver.user);
  const after = await everything();
  const { user, workspace, record, image, task } = leaver;
  const traces = [user, workspace, record, image.previous, image.file, image.source, task, 'leaver'];
  for (const row of after) for (const trace of traces) assert.equal(row.includes(trace), false, row);
  // 少掉的每一行都是他的；多出来的只有去掉身份的账务和操作记录
  const identified = row => traces.some(trace => row.includes(trace));
  for (const row of before) if (!after.has(row)) assert.ok(identified(row), `不该动：${row}`);
  const kept = [...after].filter(row => !before.has(row)).map(row => row.split(' ')[0]);
  const count = name => kept.filter(table => table === name).length;
  assert.deepEqual([...new Set(kept)].sort(), [
    'media_admin_audit',
    'media_credit_ledger',
    'media_credit_reservations'
  ]);
  assert.deepEqual(
    [count('media_admin_audit'), count('media_credit_ledger'), count('media_credit_reservations')],
    [3, 2, 2]
  );

  await erase(leaver.user);
  assert.deepEqual(await everything(), after);
  assert.equal((await db.query('DELETE FROM auth.users WHERE id = $1', [leaver.user])).affectedRows, 1);
  assert.deepEqual(await everything(), after);
});

test('注销以后，留下的账务金额和时间不变，后台的任务、用量和操作记录照常能看', async () => {
  const leaver = await customerWithHistory('accountant');
  const ledger = () =>
    rows(
      db,
      'SELECT id, delta, balance_after, source, request_id, created_at FROM public.media_credit_ledger ORDER BY id'
    );
  const tasks = () =>
    rows(
      db,
      'SELECT task_id, cost, state, operation, model_id, created_at, ended_at FROM public.media_credit_reservations ORDER BY task_id'
    );
  const before = [await ledger(), await tasks()];
  await deleteObjects(leaver.user);
  await erase(leaver.user);
  assert.deepEqual([await ledger(), await tasks()], before);
  const last = await rows(
    db,
    'SELECT user_id, actor_id, source, reason FROM public.media_credit_ledger ORDER BY id DESC LIMIT 2'
  );
  assert.deepEqual(last, [
    { user_id: null, actor_id: null, source: 'generation', reason: '图片生成' },
    { user_id: null, actor_id: admin, source: 'admin', reason: '账号已注销' }
  ]);
  const page = await manage('media_console_tasks');
  assert.ok(page.tasks.some(task => task.userId === null && task.email === null && task.credits === 2));
  const audit = await as(db, admin, () =>
    value(db, 'SELECT public.media_console_audit(p_page => 1, p_query => $1)', ['已注销账号'])
  );
  assert.ok(audit.total >= 3);
  // 同一个任务标识再来预占，不会认成别人的
  const task = before[1].find(item => item.state === 'charged').task_id;
  const usage = [sha256('task'), sha256('token'), 'text-to-image', 'fixture', '测试模型'];
  await assert.rejects(
    as(db, null, () => call('media_reserve_generation', ada, task, 2, ...usage), 'media_sso_runtime'),
    { code: 'PT409' }
  );
});

test('注销以后旧令牌还没到期，也什么都写不进来', async () => {
  const leaver = await customerWithHistory('lingering');
  await deleteObjects(leaver.user);
  await erase(leaver.user);
  // 平台接着删掉账号
  await db.query('DELETE FROM platform_registry.customers WHERE user_id = $1', [leaver.user]);
  await db.query('DELETE FROM auth.users WHERE id = $1', [leaver.user]);
  const before = await everything();
  await shutOut(leaver.user);
  assert.deepEqual(await everything(), before);
});

test('还有生成中的任务时先不清；超过一天没有结果的按退回处理', async () => {
  const user = await publicUser(db, 'busy');
  await asPublic(db, user, () => call('media_sso_member_authorized'));
  await adjust(user, 5);
  const task = randomUUID();
  const usage = [sha256('task'), sha256('token'), 'text-to-image', 'fixture', '测试模型'];
  await as(db, null, () => call('media_reserve_generation', user, task, 2, ...usage), 'media_sso_runtime');
  await assert.rejects(erase(user), { code: 'PT409', message: /running/ });
  await db.query(
    "UPDATE public.media_credit_reservations SET created_at = now() - interval '25 hours' WHERE task_id = $1",
    [task]
  );
  await erase(user);
  assert.equal(
    await value(db, 'SELECT state FROM public.media_credit_reservations WHERE task_id = $1', [task]),
    'released'
  );
});

test('不是工作台成员、但在媒体里留下过管理痕迹的，每一种都单独拒绝，什么都没动', async () => {
  const shared = `id, "workspaceId", "createdBy", "updatedBy"`;
  const owned = `gen_random_uuid(), (SELECT id FROM public.media_workspaces WHERE owner_id = $1::uuid), $1::text, $1::text`;
  const traces = {
    管理员名单: 'INSERT INTO public.media_admin_memberships (user_id, enabled) VALUES ($1::uuid, false)',
    操作记录: `INSERT INTO public.media_admin_audit (actor_id, action, target_id, request_id)
      VALUES ($1::uuid, 'account-enable', 'someone', gen_random_uuid())`,
    配置提交: `INSERT INTO public.media_config_commits (id, workspace_id, branch_id, author_id, message, operation_id, content_fingerprint)
      SELECT gen_random_uuid(), w.id, 'main', $1::uuid, '改模型', gen_random_uuid(), repeat('a', 64)
      FROM public.media_workspaces w WHERE w.owner_id = $1::uuid`,
    模板: `INSERT INTO public.media_prompt_templates (${shared}, key, title, prompt) VALUES (${owned}, 'k', '模板', '画')`,
    策略: `INSERT INTO public.media_provider_policies (${shared}, key) VALUES (${owned}, 'k')`,
    模型: `INSERT INTO public.media_platform_models (${shared}, "providerId", "modelId", "displayName") VALUES (${owned}, 'p', 'm', '模型')`
  };
  for (const [n, [name, sql]] of Object.entries(traces).entries()) {
    const manager = await employee(db, `manager-${n}`);
    await as(db, manager, () => call('media_ensure_workspace', randomUUID()));
    await db.query(sql, [manager]);
    const before = await everything();
    await assert.rejects(erase(manager), { code: '23514', message: /managed/ }, name);
    assert.deepEqual(await everything(), before, name);
  }
});

test('员工也能清；当过管理员或工作台成员的明确拒绝，没用过媒体的什么都不做', async () => {
  const colleague = await employee(db, 'former');
  await as(db, colleague, () => call('media_ensure_workspace', randomUUID()));
  await erase(colleague);
  assert.deepEqual(await rows(db, 'SELECT * FROM public.media_workspaces WHERE owner_id = $1', [colleague]), []);

  const writer = await employee(db, 'writer', ['use', 'admin']);
  await manage('media_console_add_member', writer, roles.editor);
  const before = await everything();
  for (const user of [admin, writer]) await assert.rejects(erase(user), { code: '23514', message: /managed/ });
  await erase(randomUUID());
  assert.deepEqual(await everything(), before);
  await assert.rejects(erase(null), { code: '22023' });
});

test('登录文件重跑不改变授权；平台还没有普通用户时报清楚的错误，什么都不改', async () => {
  const before = await accessOf(db, customer);
  await db.exec(await mediaSso());
  assert.deepEqual(await accessOf(db, customer), before);
  for (const name of [
    'public.platform_has_customer_permission(text, text)',
    'public.platform_can_enter_app(text)',
    'platform_registry.customer_has_permission(uuid, text, text)',
    'platform_registry.register_app_erasure(text, regprocedure, regclass[])'
  ]) {
    await db.exec(`ALTER FUNCTION ${name} RENAME TO renamed`);
    await assert.rejects(db.exec(await mediaSso()), /upgrade the platform first/, name);
    await db.exec('ROLLBACK');
    const [, schema, original, parameters] = name.match(/^(\w+)\.(\w+)(\(.*\))$/);
    await db.exec(`ALTER FUNCTION ${schema}.renamed${parameters} RENAME TO ${original}`);
    assert.deepEqual(await accessOf(db, customer), before);
  }
});

test('升级重放迁移以后、登录文件还没跑的时候，普通用户只会少权限，不会多', async () => {
  for (const file of ['034-workbench-foundation.sql', '035-console-operations.sql', '040-public-users.sql'])
    await db.exec(await readFile(new URL(`../../infra/supabase/migrations/${file}`, import.meta.url), 'utf8'));
  assert.deepEqual(await deviations(), []);
  await db.exec(await mediaSso());
  assert.deepEqual(await deviations(), []);
});
