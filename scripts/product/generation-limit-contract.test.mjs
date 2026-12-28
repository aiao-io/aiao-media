import { PGlite } from '@electric-sql/pglite';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { after, before, beforeEach, test } from 'node:test';

const admin = '00000000-0000-4000-8000-000000000001';
const owner = '00000000-0000-4000-8000-000000000002';
const other = '00000000-0000-4000-8000-000000000003';
const peer = '00000000-0000-4000-8000-000000000004';
const operator = '00000000-0000-0000-0000-000000000000';
const image = ['text-to-image', 'image-a', '图片 A'];
const migration = name => readFile(new URL(`../../infra/supabase/migrations/${name}.sql`, import.meta.url), 'utf8');
let db;
const rows = async (sql, args = []) => (await db.query(sql, args)).rows;
const value = async (sql, args) => (await rows(`SELECT ${sql} AS value`, args))[0].value;

before(async () => {
  db = await PGlite.create();
  await db.exec(`
    CREATE ROLE anon;
    CREATE ROLE authenticated;
    CREATE ROLE service_role BYPASSRLS;
    CREATE SCHEMA auth;
    CREATE TABLE auth.users(id uuid PRIMARY KEY, email text);
    CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$
      SELECT nullif(current_setting('request.jwt.claim.sub', true), '')::uuid
    $$;
    INSERT INTO auth.users VALUES ('${admin}', 'admin@example.test'), ('${owner}', 'artist@example.test'),
      ('${other}', 'other@example.test'), ('${peer}', 'peer@example.test');
  `);
  for (const name of [
    '002-product-workspaces',
    '004-admin-foundation',
    '012-credits',
    '013-relay-credit-abandonment',
    '017-admin-direct-boundary',
    '022-admin-account-profile',
    '035-console-operations',
    '036-task-ledger',
    '038-generation-limit'
  ])
    await db.exec(await migration(name));
  await db.query('INSERT INTO public.media_admin_memberships(user_id) VALUES ($1), ($2)', [admin, peer]);
});
after(async () => db?.close());
beforeEach(async () => {
  await db.exec(`
    RESET ROLE;
    DELETE FROM public.media_credit_reservations;
    DELETE FROM public.media_admin_audit;
    INSERT INTO public.media_credit_accounts(user_id, balance, reserved) VALUES ('${owner}', 100, 0), ('${other}', 100, 0)
      ON CONFLICT (user_id) DO UPDATE SET balance = 100, reserved = 0;
    UPDATE media_private.generation_settings SET image_limit = 3, revision = 0, updated_at = NULL, updated_by = NULL;
  `);
});

const reserve = (task = crypto.randomUUID(), { usage = image, user = owner, cost = 2 } = {}) =>
  value('public.media_reserve_generation($1,$2,$3,$4,$5,$6,$7,$8)', [
    user,
    task,
    cost,
    'a'.repeat(64),
    'b'.repeat(64),
    ...usage
  ]).then(({ state }) => ({ task, state }));
const finish = task => value('public.media_finish_generation($1)', [task]);
const settle = (task, received) => value('public.media_settle_credits($1,$2)', [task, received]);
const fill = async count => {
  const tasks = [];
  for (let index = 0; index < count; index++) tasks.push((await reserve()).task);
  return tasks;
};
const limited = { code: 'PT429' };
const account = async (user = owner) =>
  (await rows('SELECT balance, reserved FROM public.media_credit_accounts WHERE user_id=$1', [user]))[0];
const held = task => rows('SELECT state FROM public.media_credit_reservations WHERE task_id=$1', [task]);

test('默认 3 张：第 4 张整笔回滚，不占积分也不留记录；有一张生成结束后，同一个标识能再提交', async () => {
  const [first] = await fill(3);
  const task = crypto.randomUUID();
  await assert.rejects(reserve(task), limited);
  assert.deepEqual(await held(task), []);
  assert.deepEqual(await account(), { balance: 100, reserved: 6 });
  assert.deepEqual(await finish(first), { state: 'reserved' });
  assert.deepEqual(await reserve(task), { task, state: 'reserved' });
  assert.deepEqual(await account(), { balance: 100, reserved: 8 });
  await assert.rejects(reserve(), limited);
});

test('生成结束、扣费、退回和放弃都让出名额，只有还在生成的占着；结束可以重复报', async () => {
  const [done, charged, released] = await fill(3);
  await finish(done);
  await finish(done);
  assert.equal((await settle(done, true)).state, 'charged');
  assert.deepEqual(await finish(done), { state: 'charged' });
  await settle(charged, true);
  await settle(released, false);
  const next = await fill(3);
  await assert.rejects(reserve(), limited);
  await value('public.media_abort_task($1,$2,$3,$4,$5,$6,$7,$8)', [
    owner,
    next[0],
    2,
    'a'.repeat(64),
    'b'.repeat(64),
    ...image
  ]);
  await reserve();
  await assert.rejects(finish(crypto.randomUUID()), { code: 'PT404' });
  await assert.rejects(finish(null), { code: '22023' });
});

test('同一个任务重新提交返回原任务，把上限改小以后也一样；参数变了仍算冲突', async () => {
  const [task] = await fill(3);
  await value('media_private.set_image_limit(1)');
  assert.deepEqual(await reserve(task), { task, state: 'reserved' });
  assert.deepEqual(await account(), { balance: 100, reserved: 6 });
  await assert.rejects(reserve(task, { cost: 3 }), { code: 'PT409' });
  await assert.rejects(reserve(), limited);
});

test('积分和名额都不够时先说积分不足', async () => {
  await fill(3);
  await assert.rejects(reserve(undefined, { cost: 95 }), { code: 'PT402' });
});

test('配音、音乐和视频不占图片名额，也不受限制；参考图算图片；各账号分开算', async () => {
  await reserve(undefined, { usage: ['reference-image', 'image-a', '图片 A'] });
  await fill(2);
  for (const operation of ['text-to-speech', 'speech-to-text', 'text-to-music', 'text-to-video'])
    for (let index = 0; index < 4; index++) await reserve(undefined, { usage: [operation, 'media-a', '音视频 A'] });
  await assert.rejects(reserve(), limited);
  assert.equal((await reserve(undefined, { user: other })).state, 'reserved');
});

test('旧版 API 接的单不占名额，它自己也不受限制', async () => {
  for (let index = 0; index < 5; index++)
    await value('public.media_reserve_task($1,$2,$3,$4,$5,$6,$7,$8)', [
      owner,
      crypto.randomUUID(),
      2,
      'a'.repeat(64),
      'b'.repeat(64),
      ...image
    ]);
  await fill(3);
  await assert.rejects(reserve(), limited);
});

test('只剩数据库里的预占、没有任务的，超过 24 小时不再占名额', async () => {
  const [lost] = await fill(3);
  await db.query(
    "UPDATE public.media_credit_reservations SET created_at = now() - interval '24 hours 1 minute' WHERE task_id=$1",
    [lost]
  );
  await reserve();
  await assert.rejects(reserve(), limited);
});

test('设置那一行没了就一张也不接，不会变成不限制', async () => {
  await db.exec('BEGIN; DELETE FROM media_private.generation_settings;');
  try {
    await assert.rejects(reserve(), limited);
  } finally {
    await db.exec('ROLLBACK');
  }
});

const as = async (user, run) => {
  await db.exec(`SET request.jwt.claim.sub='${user}'; SET ROLE authenticated;`);
  try {
    return await run();
  } finally {
    await db.exec('RESET ROLE; RESET request.jwt.claim.sub;');
  }
};
const read = (user = admin) => as(user, () => value('public.media_console_generation_settings()'));
const save = (imageLimit, revision, { user = admin, request = crypto.randomUUID() } = {}) =>
  as(user, () => value('public.media_console_set_image_limit($1,$2,$3)', [imageLimit, revision, request]));
const records = () =>
  rows('SELECT actor_id, action, target_id, before_data, after_data FROM public.media_admin_audit ORDER BY id');

test('把上限改小以后，正在生成的照常结束和扣费；都让出来才接新的', async () => {
  const [first, second, third] = await fill(3);
  await save(1, 0);
  await finish(first);
  assert.equal((await settle(first, true)).state, 'charged');
  await settle(second, true);
  await assert.rejects(reserve(), limited);
  await finish(third);
  assert.deepEqual(await account(), { balance: 96, reserved: 2 });
  assert.equal((await reserve()).state, 'reserved');
  await settle(third, true);
  assert.deepEqual(await account(), { balance: 94, reserved: 2 });
});

test('没有改过时是 3、修订号 0、没有操作者；改完马上按新值判断，记下操作者和改之前、改之后', async () => {
  assert.deepEqual(await read(), { imageLimit: 3, revision: 0, updatedAt: null, updatedBy: null, people: {} });
  await fill(3);
  const saved = await save(5, 0);
  assert.partialDeepStrictEqual(saved, { imageLimit: 5, revision: 1, updatedBy: admin });
  assert.equal(saved.people[admin].email, 'admin@example.test');
  assert.ok(!Number.isNaN(Date.parse(saved.updatedAt)));
  assert.deepEqual(await read(peer), saved);
  await fill(2);
  await assert.rejects(reserve(), limited);
  assert.equal((await save(1, 1, { user: peer })).updatedBy, peer);
  await assert.rejects(reserve(), limited);
  assert.deepEqual(await records(), [
    {
      actor_id: admin,
      action: 'generation-settings',
      target_id: 'default',
      before_data: { imageLimit: 3, revision: 0 },
      after_data: { imageLimit: 5, revision: 1 }
    },
    {
      actor_id: peer,
      action: 'generation-settings',
      target_id: 'default',
      before_data: { imageLimit: 5, revision: 1 },
      after_data: { imageLimit: 1, revision: 2 }
    }
  ]);
});

test('不合范围的不保存；后保存的人得到冲突，不会盖掉前一个人的；都不写操作记录', async () => {
  for (const imageLimit of [0, 11, -1, null])
    await assert.rejects(save(imageLimit, 0), { code: '22023', detail: 'image_limit_invalid' }, String(imageLimit));
  await assert.rejects(save('1.5', 0), { code: '22P02' });
  await assert.rejects(save(4, null), { code: '22023', detail: 'request_invalid' });
  await assert.rejects(save(4, 0, { request: null }), { code: '22023', detail: 'request_invalid' });
  assert.deepEqual(await records(), []);
  await save(4, 0);
  await assert.rejects(save(6, 0, { user: peer }), { code: 'PT409', detail: 'revision_conflict' });
  assert.equal((await read()).imageLimit, 4);
  assert.equal((await records()).length, 1);
});

test('同一个请求重试只算一次，别人在中间改过也不报错；换了内容就是冲突', async () => {
  const request = crypto.randomUUID();
  await save(5, 0, { request });
  await save(2, 1, { user: peer });
  assert.partialDeepStrictEqual(await save(5, 0, { request }), { imageLimit: 2, revision: 2 });
  assert.equal((await records()).length, 2);
  await assert.rejects(save(6, 0, { request }), { code: 'PT409', detail: 'request_reused' });
  await assert.rejects(save(5, 2, { request }), { code: 'PT409', detail: 'request_reused' });
});

test('普通账号和匿名看不了也改不了设置，碰不到预占；服务端能读上限，不能改', async () => {
  const denied = { code: '42501' };
  await assert.rejects(read(owner), denied);
  await assert.rejects(save(9, 0, { user: owner }), denied);
  for (const role of ['anon', 'authenticated']) {
    await db.exec(`SET ROLE ${role}`);
    await assert.rejects(reserve(), denied, role);
    await assert.rejects(finish(crypto.randomUUID()), denied, role);
    await assert.rejects(value('public.media_generation_limits()'), denied, role);
    await assert.rejects(value('media_private.set_image_limit(9)'), denied, role);
    await assert.rejects(rows('SELECT * FROM media_private.generation_settings'), denied, role);
    await db.exec('RESET ROLE');
  }
  await db.exec('SET ROLE anon');
  await assert.rejects(value('public.media_console_generation_settings()'), denied);
  await db.exec('RESET ROLE; SET ROLE service_role');
  assert.deepEqual(await value('public.media_generation_limits()'), { imageLimit: 3 });
  const { task } = await reserve();
  assert.deepEqual(await finish(task), { state: 'reserved' });
  await assert.rejects(value('media_private.set_image_limit(9)'), denied);
  await assert.rejects(rows('SELECT * FROM media_private.generation_settings'), denied);
  await db.exec('RESET ROLE');
  assert.deepEqual(await records(), []);
});

test('没有管理端的部署由数据库属主用一条 SQL 改，操作者记成全零标识；重跑迁移不动改过的值', async () => {
  assert.partialDeepStrictEqual(await value('media_private.set_image_limit(2)'), {
    imageLimit: 2,
    revision: 1,
    updatedBy: operator
  });
  await assert.rejects(value('media_private.set_image_limit(11)'), { code: '22023' });
  assert.deepEqual(await records(), [
    {
      actor_id: operator,
      action: 'generation-settings',
      target_id: 'default',
      before_data: { imageLimit: 3, revision: 0 },
      after_data: { imageLimit: 2, revision: 1 }
    }
  ]);
  await db.exec(await migration('038-generation-limit'));
  assert.partialDeepStrictEqual(await read(), { imageLimit: 2, revision: 1, updatedBy: operator });
});
