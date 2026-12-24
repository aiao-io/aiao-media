import pg from 'pg';
import { Refusal } from './refusal.ts';
import { secret, type Environment } from './settings.ts';

/**
 * 用数据库属主的连接做一件事，做完就断开。只有命令行用它，命令服务从不持有。
 *
 * 只有一条连接，并且占住一把锁：两次发版撞在一起时，后来的直接退出，不会交叉执行 SQL。
 */
export async function asOwner<T>(env: Environment, work: (db: pg.Pool) => Promise<T>): Promise<T> {
  const db = new pg.Pool({
    connectionString: await secret(env, 'ADMIN_OWNER_DATABASE_URL'),
    max: 1,
    // 锁跟着连接走，中途不能因为空闲被回收
    idleTimeoutMillis: 0,
    connectionTimeoutMillis: 10_000
  });
  db.on('error', () => undefined);
  try {
    const { rows } = await db.query<{ locked: boolean }>(
      "SELECT pg_try_advisory_lock(hashtextextended('aiao-media-workbench', 0)) AS locked"
    );
    if (!rows[0]?.locked) throw new Refusal('另一个工作台命令正在执行，等它结束再试');
    return await work(db);
  } finally {
    await db.end();
  }
}

/** 工作台装上了才能接着做。 */
export async function demandInstalled(db: pg.Pool): Promise<void> {
  const { rows } = await db.query<{ installed: boolean }>(
    "SELECT to_regprocedure('media_private.workbench_problems()') IS NOT NULL AS installed"
  );
  if (!rows[0]?.installed) throw new Refusal('数据库里没有工作台，先运行 install');
}

/** 正在使用的工作台。 */
export interface ActiveWorkbench {
  readonly teamId: string;
  readonly appId: string;
  readonly environment: string;
}

/** 正在使用的工作台；没有时返回 null。 */
export async function findWorkbench(db: pg.Pool): Promise<ActiveWorkbench | null> {
  await demandInstalled(db);
  const { rows } = await db.query<ActiveWorkbench>(
    'SELECT team_id AS "teamId", app_id AS "appId", environment FROM media_private.workbench'
  );
  return rows[0] ?? null;
}

export async function activeWorkbench(db: pg.Pool): Promise<ActiveWorkbench> {
  const workbench = await findWorkbench(db);
  if (!workbench) throw new Refusal('还没有启用工作台，先运行 init');
  return workbench;
}
