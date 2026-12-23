import { collaborationRuntime, nodeEntry, TokenRejection } from '@rx-admin-template/collaboration/server';
import { randomBytes } from 'node:crypto';
import type pg from 'pg';
import { EditorClient } from './editor-client.ts';
import type { ActiveWorkbench } from './owner.ts';
import { Refusal } from './refusal.ts';
import { assertInstalled, engine } from './service.ts';
import { secret, type Environment } from './settings.ts';

/**
 * 以一名管理员的身份执行协作命令，走和页面相同的规则和检查，留下相同的审计。
 *
 * 命令入口在本进程里运行，不监听端口。令牌是当场生成的随机数，只有这一次的入口认它，
 * 所以不用管理员登录，也不用签名密钥；能这样做的前提是手上有数据库属主的连接。
 *
 * @param db - 属主的连接，用来找出由谁执行：首名管理员优先，他不再是管理员时换另一名
 */
export async function asAdministrator<T>(
  env: Environment,
  db: pg.Pool,
  { teamId, appId }: ActiveWorkbench,
  work: (client: EditorClient) => Promise<T>
): Promise<T> {
  const userId = await administrator(db, teamId);
  const token = randomBytes(32).toString('base64url');
  const { handler, pool } = collaborationRuntime(
    {
      ADMIN_DATABASE_URL: await secret(env, 'ADMIN_DATABASE_URL'),
      // 装配时必填，进程内的命令用不到：不访问 Supabase，也没有浏览器来源
      SUPABASE_URL: 'http://127.0.0.1',
      SUPABASE_ANON_KEY: 'sb_publishable_unused',
      ADMIN_ALLOWED_ORIGINS: 'http://127.0.0.1'
    },
    nodeEntry,
    {
      catalog: false,
      engine,
      verifier: {
        async verify(given) {
          if (given !== token) throw new TokenRejection('invalid');
          return { sub: userId };
        }
      }
    }
  );
  try {
    await assertInstalled(pool);
    return await work(
      new EditorClient({
        commands: 'http://127.0.0.1',
        teamId,
        appId,
        userId,
        token,
        fetch: (input, init) => handler(new Request(input, init))
      })
    );
  } finally {
    await pool.end();
  }
}

async function administrator(db: pg.Pool, teamId: string): Promise<string> {
  const { rows } = await db.query<{ id: string }>(
    `SELECT m.user_id AS id FROM rx_team.members m CROSS JOIN media_private.workbench w
     WHERE m.team_id = $1 AND m.can_read AND m.permissions @> ARRAY['edit', 'merge', 'manage']
       AND media_private.member_account_usable(m.user_id)
     ORDER BY (m.user_id = w.initial_admin_id::text) DESC, m.user_id LIMIT 1`,
    [teamId]
  );
  if (!rows[0]) throw new Refusal('工作台没有能登录的管理员，先运行 reappoint-admin');
  return rows[0].id;
}
