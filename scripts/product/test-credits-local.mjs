import { createClient } from '@supabase/supabase-js';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { handleAdmin } from '../../apps/api/src/admin-api.ts';
import { handleCredits } from '../../apps/api/src/credits-api.ts';
import { localEnvironment } from '../supabase/supabase-local.mjs';

const { env, url } = await localEnvironment();
const options = { auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false } };
const admin = createClient(url, env.SERVICE_ROLE_KEY, options);
const environment = {
  MEDIA_SUPABASE_URL: url,
  MEDIA_SUPABASE_ANON_KEY: env.ANON_KEY,
  MEDIA_SUPABASE_SERVICE_ROLE_KEY: env.SERVICE_ROLE_KEY
};
const users = [];
const ok = (result, label) => {
  assert.equal(result.error, null, label);
  return result.data;
};
try {
  for (let i = 0; i < 3; i++) {
    const email = `media-credits-${randomUUID()}@example.test`,
      password = randomBytes(24).toString('hex');
    const { user } = ok(await admin.auth.admin.createUser({ email, password, email_confirm: true }), 'Create fixture');
    const client = createClient(url, env.ANON_KEY, options);
    const { session } = ok(await client.auth.signInWithPassword({ email, password }), 'Login fixture');
    users.push({ ...user, client, token: session.access_token });
  }
  const [actor, owner, other] = users;
  ok(await admin.from('media_admin_memberships').insert({ user_id: actor.id }), 'Grant administrator');
  const request = (user, path, method = 'GET', payload) =>
    new Request(`http://127.0.0.1:4300/api/${path}`, {
      method,
      headers: {
        authorization: `Bearer ${user.token}`,
        origin: 'http://127.0.0.1:4300',
        'content-type': 'application/json'
      },
      ...(payload === undefined ? {} : { body: JSON.stringify(payload) })
    });
  const path = `admin/users/${owner.id}/credits`;
  const adjustment = { delta: 10, reason: '真实本地积分验收', requestId: randomUUID() };
  assert.equal((await handleAdmin(request(other, path, 'POST', adjustment), environment)).status, 403);
  const attempts = await Promise.all(
    Array.from({ length: 8 }, () => handleAdmin(request(actor, path, 'POST', adjustment), environment))
  );
  assert.ok(attempts.every(result => result.status === 200));
  const snapshot = await (await handleCredits(request(owner, 'credits'), environment)).json();
  assert.equal(snapshot.account.balance, 10);
  assert.equal(snapshot.entries.length, 1);
  assert.equal(snapshot.entries[0].reason, adjustment.reason);
  assert.deepEqual(ok(await other.client.from('media_credit_ledger').select(), 'Isolate other user'), []);
  assert.ok(
    (
      await owner.client.rpc('media_admin_adjust_credits', {
        p_actor: actor.id,
        p_target: owner.id,
        p_delta: 100,
        p_reason: '伪造',
        p_request_id: randomUUID()
      })
    ).error
  );
  assert.ok((await admin.from('media_credit_ledger').update({ delta: 100 }).eq('user_id', owner.id)).error);
  assert.ok((await admin.from('media_credit_ledger').delete().eq('user_id', owner.id)).error);
  const search = await handleAdmin(
    request(actor, `admin/users?search=${encodeURIComponent(owner.email)}`),
    environment
  );
  assert.equal((await search.json()).users[0].id, owner.id);
  console.log(
    'PASS real Auth, administrator grants, eight concurrent idempotent adjustments, own balance, ledger immutability and email search'
  );

  // 预占和放弃按现行 API 的调用方式；只有「Reserve failed task」那一处仍用旧版 API 的五个参数，两种都要能用
  const usage = { p_operation: 'text-to-image', p_model_id: 'fixture-model', p_model_label: '验收模型' };
  const taskIds = Array.from({ length: 8 }, () => randomUUID());
  const reserveAll = (tasks, user, cost) =>
    Promise.all(
      tasks.map(task =>
        admin.rpc('media_reserve_generation', {
          p_owner: user.id,
          p_task: task,
          p_cost: cost,
          p_fingerprint: 'a'.repeat(64),
          p_token_hash: 'b'.repeat(64),
          ...usage
        })
      )
    );
  const reservations = await reserveAll(taskIds, owner, 7);
  assert.equal(reservations.filter(result => !result.error).length, 1);
  assert.ok(reservations.filter(result => result.error).every(result => result.error.code === 'PT402'));
  const task = taskIds[reservations.findIndex(result => !result.error)];
  const settlements = await Promise.all(
    Array.from({ length: 8 }, () => admin.rpc('media_settle_credits', { p_task: task, p_received: true }))
  );
  settlements.forEach(result => ok(result, 'Idempotent concurrent settlement'));
  const charged = await (await handleCredits(request(owner, 'credits'), environment)).json();
  assert.deepEqual(charged.account, { balance: 3, reserved: 0, available: 3 });
  assert.equal(charged.entries.filter(entry => entry.source === 'generation').length, 1);
  const released = randomUUID();
  ok(
    await admin.rpc('media_reserve_credits', {
      p_owner: owner.id,
      p_task: released,
      p_cost: 3,
      p_fingerprint: 'c'.repeat(64),
      p_token_hash: 'd'.repeat(64)
    }),
    'Reserve failed task'
  );
  ok(await admin.rpc('media_settle_credits', { p_task: released, p_received: false }), 'Release failed task');
  assert.equal((await (await handleCredits(request(owner, 'credits'), environment)).json()).account.available, 3);
  console.log(
    'PASS real PostgreSQL concurrent reservations prevent double spending, eight settlements charge once, failed task releases its reservation'
  );

  const abandoned = {
    p_owner: owner.id,
    p_task: randomUUID(),
    p_cost: 3,
    p_fingerprint: 'e'.repeat(64),
    p_token_hash: 'f'.repeat(64),
    ...usage
  };
  ok(await admin.rpc('media_abort_task', abandoned), 'Seal before delayed reservation');
  const delayed = ok(await admin.rpc('media_reserve_generation', abandoned), 'Reject delayed reservation');
  assert.deepEqual(delayed, { state: 'released' });
  assert.equal((await (await handleCredits(request(owner, 'credits'), environment)).json()).account.available, 3);
  assert.ok((await owner.client.rpc('media_abort_task', abandoned)).error);
  console.log(
    'PASS abandoned task seals its identifier before delayed reservation and cannot be forged by an ordinary user'
  );

  // 只剩一个名额时，两台设备同时提交，只能进去一张：真的并发要有多个数据库连接，进程内的 PostgreSQL 验不了
  const funded = { delta: 100, reason: '验收并发上限', requestId: randomUUID() };
  assert.equal(
    (await handleAdmin(request(actor, `admin/users/${other.id}/credits`, 'POST', funded), environment)).status,
    200
  );
  const { limits } = await (await handleCredits(request(other, 'credits'), environment)).json();
  const accepted = [];
  const crowd = async places => {
    const tasks = Array.from({ length: limits.concurrentImages + 8 }, () => randomUUID());
    const results = await reserveAll(tasks, other, 1);
    const entered = tasks.filter((_, index) => !results[index].error);
    assert.equal(entered.length, places);
    assert.ok(results.filter(result => result.error).every(result => result.error.code === 'PT429'));
    accepted.push(...entered);
  };
  await crowd(limits.concurrentImages);
  ok(await admin.rpc('media_finish_generation', { p_task: accepted[0] }), 'Free one place');
  await crowd(1);
  assert.ok((await other.client.rpc('media_finish_generation', { p_task: accepted[1] })).error);
  const crowded = await (await handleCredits(request(other, 'credits'), environment)).json();
  assert.deepEqual(crowded.account, { balance: 100, reserved: accepted.length, available: 100 - accepted.length });
  assert.equal(
    ok(await admin.from('media_credit_reservations').select('task_id').eq('user_id', other.id), 'List holds').length,
    accepted.length
  );
  console.log(
    'PASS real PostgreSQL concurrent image requests never exceed the account limit and refused ones leave nothing behind'
  );

  ok(
    await admin.from('media_admin_memberships').update({ enabled: false }).eq('user_id', actor.id),
    'Revoke administrator'
  );
  assert.equal((await handleAdmin(request(actor, path), environment)).status, 403);
} finally {
  for (const user of users) {
    await user.client.auth.signOut({ scope: 'local' });
    ok(await admin.auth.admin.deleteUser(user.id), 'Delete disposable fixture');
  }
}
