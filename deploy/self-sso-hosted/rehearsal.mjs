import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import pg from 'pg';

/** 验证加固不是数据迁移：原用户、工作区和原图记录不动，重复部署不会换绑定。 */
export async function rehearseBoundary({ env, db, app, tenant, user, objectName, workspaceId, task }) {
  const script = await readFile(new URL('media-sso.sql', import.meta.url), 'utf8');
  const snapshot = async connection =>
    (
      await connection.query(
        `SELECT
    (SELECT id FROM auth.users WHERE id=$1) AS user_id,
    (SELECT owner_id FROM public.media_workspaces WHERE id=$2) AS owner_id,
    (SELECT path FROM public.media_file_records WHERE path=$3) AS image,
    (SELECT balance FROM public.media_credit_accounts WHERE user_id=$1) AS balance,
    (SELECT state FROM public.media_credit_reservations WHERE task_id=$4) AS task_state`,
        [user, workspaceId, objectName, task]
      )
    ).rows[0];
  const before = await snapshot(db);
  await env.executeSso(script, app, tenant);
  assert.deepEqual(await snapshot(db), before);
  await assert.rejects(env.executeSso(script, app, randomUUID()));
  assert.deepEqual(await snapshot(db), before);
  const target = await env.restoreDrill();
  const restored = new pg.Pool({
    host: '127.0.0.1',
    port: Number(env.env.DB_PORT),
    user: 'supabase_admin',
    password: env.env.POSTGRES_PASSWORD,
    database: target
  });
  try {
    assert.deepEqual(await snapshot(restored), before);
  } finally {
    await restored.end();
  }
  await writeFile(
    join(env.directory, 'database-rehearsal.json'),
    JSON.stringify({
      preserved: ['user-uuid', 'workspace-uuid', 'original-object', 'credit-balance', 'settled-task'],
      isolated: true
    }),
    { mode: 0o600 }
  );
  console.log('隔离重放、拒绝错绑和 PostgreSQL 写后备份恢复：用户、工作区、原图路径、余额及结算状态一致');
}
