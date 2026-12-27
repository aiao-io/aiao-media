import { PGlite } from '@electric-sql/pglite';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { after, before, test } from 'node:test';
import { ProductApiError } from './product-http.ts';
import { BackendRelayCredits } from './relay-credits.ts';
import { assertLedgerReady, ssoService } from './sso-runtime.ts';
import type { WorkerEnv } from './worker-env.ts';

const owner = '00000000-0000-4000-8000-000000000002';
const usage = { operation: 'text-to-speech', modelId: 'voice-a', modelLabel: '配音 A' } as const;
const migrations = [
  '002-product-workspaces',
  '004-admin-foundation',
  '012-credits',
  '013-relay-credit-abandonment',
  '017-admin-direct-boundary',
  '022-admin-account-profile',
  '035-console-operations',
  '036-task-ledger'
];
const grants = `GRANT EXECUTE ON FUNCTION public.media_settle_credits(uuid,boolean),
  public.media_reserve_task(uuid,uuid,integer,text,text,text,text,text),
  public.media_abort_task(uuid,uuid,integer,text,text,text,text,text) TO media_sso_runtime`;

/** 联合部署的 API 用的那个数据库账号：没有表权限，只能调授权过的函数。 */
async function database(names: string[]) {
  const db = await PGlite.create();
  await db.exec(`
    CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role; CREATE ROLE media_sso_runtime;
    CREATE SCHEMA auth;
    CREATE TABLE auth.users(id uuid PRIMARY KEY, email text);
    CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$ SELECT NULL::uuid $$;
    INSERT INTO auth.users VALUES ('${owner}', 'artist@example.test');
  `);
  for (const name of names)
    await db.exec(await readFile(new URL(`../../../infra/supabase/migrations/${name}.sql`, import.meta.url), 'utf8'));
  await db.query('INSERT INTO public.media_credit_accounts(user_id, balance) VALUES ($1, 5)', [owner]);
  return db;
}

let db: PGlite;
before(async () => {
  db = await database(migrations);
});
after(() => db.close());

const credits = (target: PGlite) =>
  new BackendRelayCredits({
    MEDIA_PLATFORM_SSO: {} as WorkerEnv['MEDIA_PLATFORM_SSO'],
    MEDIA_SSO_SERVICE: ssoService(target)
  });
const input = (cost = 2) => ({
  taskId: crypto.randomUUID(),
  ownerId: owner,
  cost,
  fingerprint: 'a'.repeat(64),
  tokenHash: 'b'.repeat(64),
  usage
});
const refused = (status: number, message: RegExp, reason?: string) => (error: unknown) =>
  error instanceof ProductApiError && error.status === status && message.test(error.message) && error.reason === reason;

test('还没重跑 media-sso.sql 时启动就停下并说明原因，授权之后放行', async () => {
  await db.exec('SET ROLE media_sso_runtime');
  try {
    await assert.rejects(assertLedgerReady(db), /schema 37.*media-sso\.sql/);
    await db.exec(`RESET ROLE; ${grants}; SET ROLE media_sso_runtime`);
    await assertLedgerReady(db);
  } finally {
    await db.exec('RESET ROLE');
  }
});

test('联合部署的预占、放弃和结算走同一批新函数，台账记下能力和模型', async () => {
  await db.exec('SET ROLE media_sso_runtime');
  const ledger = credits(db);
  const [charged, released] = [input(), input()];
  try {
    assert.equal(await ledger.reserve(charged), 'reserved');
    assert.equal(await ledger.reserve(charged), 'reserved');
    assert.equal(await ledger.complete(charged.taskId), 'charged');
    assert.equal(await ledger.release({ ...released, usage: null }), 'released');
    await assert.rejects(ledger.reserve(input(100)), refused(402, /积分不足/, 'insufficient_credits'));
    await assert.rejects(ledger.reserve({ ...charged, cost: 1 }), refused(409, /已变化/));
  } finally {
    await db.exec('RESET ROLE');
  }
  const rows = await db.query(
    'SELECT task_id, state, operation, model_id, model_label FROM public.media_credit_reservations ORDER BY state'
  );
  assert.deepEqual(rows.rows, [
    {
      task_id: charged.taskId,
      state: 'charged',
      operation: 'text-to-speech',
      model_id: 'voice-a',
      model_label: '配音 A'
    },
    { task_id: released.taskId, state: 'released', operation: null, model_id: null, model_label: null }
  ]);
});

test('数据库还没有 036 时启动停下，运行中遇到也明确说明', async () => {
  const old = await database(migrations.slice(0, -1));
  try {
    await assert.rejects(assertLedgerReady(old), /schema 37/);
    await assert.rejects(credits(old).reserve(input()), refused(503, /先升级数据库/));
    await assert.rejects(credits(old).release(input()), refused(503, /先升级数据库/));
  } finally {
    await old.close();
  }
});
