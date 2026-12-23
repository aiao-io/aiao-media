import { CollaborationRepository, parseSchemaManifest } from '@rx-admin-template/collaboration/server';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import type pg from 'pg';
import { installFiles } from './install-files.ts';
import { activeWorkbench, findWorkbench, type ActiveWorkbench } from './owner.ts';
import { Refusal } from './refusal.ts';

type Log = (line: string) => void;

/** 实体和提示词模板都登记在这个应用名下，管理端也写死了它。 */
const appId = 'media';
const environments = ['local', 'test', 'production'];

/** 数据模式清单：默认用随安装文件带的那份，和这一版的实体一致。 */
export async function readSchema(path: string | undefined) {
  return parseSchemaManifest(JSON.parse(await readFile(path || (await installFiles()).schema, 'utf8')));
}
type Schema = Awaited<ReturnType<typeof readSchema>>;

export interface InitializeInput {
  readonly teamId: string;
  readonly name: string;
  /** `local`、`test` 或 `production`，决定以后能不能清空。 */
  readonly environment: string;
  readonly adminId: string;
  readonly schema: Schema;
}

/**
 * 建工作台并启用：点名的账号成为首名管理员，旧管理员表里已启用的都加为成员，主干保护是「无需审核」。
 * 参数相同时可以重复执行，已有的内容、成员和主干保护都不动。
 */
export async function initialize(db: pg.Pool, input: InitializeInput, log: Log): Promise<ActiveWorkbench> {
  const { teamId, name, environment, adminId, schema } = input;
  if (!environments.includes(environment))
    throw new Refusal(`MEDIA_WORKBENCH_ENVIRONMENT 要填 ${environments.join('、')} 之一`);
  const current = await findWorkbench(db);
  // 先挡住：不然会多建出一个用不上的团队
  if (current && (current.teamId !== teamId || current.environment !== environment))
    throw new Refusal(`已经启用了工作台 ${current.teamId}（${current.environment}），先回退或清空它`);

  const email = await usableEmail(db, adminId);
  await new CollaborationRepository(db).initialize({
    teamId,
    appId,
    name,
    bootstrapKey: await bootstrapKey(db, teamId),
    admin: { id: adminId, email, verified: true },
    schema,
    protection: 'none'
  });
  const { rows } = await db.query<{ first: boolean }>('SELECT media_private.workbench_activate($1, $2, $3) AS first', [
    teamId,
    appId,
    environment
  ]);
  log(rows[0]?.first ? `工作台 ${teamId} 已启用，管理员 ${email}` : `工作台 ${teamId} 早已启用，没有改动`);
  return { teamId, appId, environment };
}

/** 账号的邮箱。邮箱没验证或账号停用时拒绝：直接读账号表，不用账号服务的最高权限密钥。 */
async function usableEmail(db: pg.Pool, userId: string): Promise<string> {
  const { rows } = await db.query<{ email: string | null; verified: boolean; usable: boolean }>(
    `SELECT u.email, u.email_confirmed_at IS NOT NULL AS verified, media_private.member_account_usable(u.id::text) AS usable
     FROM auth.users u WHERE u.id = $1`,
    [userId]
  );
  const [account] = rows;
  if (!account) throw new Refusal(`没有这个账号：${userId}`);
  if (!account.email || !account.verified) throw new Refusal(`账号 ${userId} 的邮箱还没有验证，不能当管理员`);
  if (!account.usable) throw new Refusal(`账号 ${userId} 已停用，不能当管理员`);
  return account.email;
}

/**
 * 协作包靠这个键判断是不是同一次初始化。库里已有工作区时沿用它的，所以不用另外保管一个密钥；
 * 首名管理员和名称是否一致，协作包仍会核对。
 */
async function bootstrapKey(db: pg.Pool, teamId: string): Promise<string> {
  const { rows } = await db.query<{ key: string }>(
    'SELECT bootstrap_key AS key FROM admin_private.workspaces WHERE team_id = $1 AND app_id = $2',
    [teamId, appId]
  );
  return rows[0]?.key ?? randomUUID();
}

/**
 * 登记新的数据模式。`dryRun` 时照样核对主干上的每条记录，但不改任何数据。
 *
 * @throws {@link Refusal} 主干上有记录不满足新的数据模式
 */
export async function registerSchema(
  db: pg.Pool,
  { schema, releaseId, dryRun }: { schema: Schema; releaseId: string; dryRun: boolean },
  log: Log
): Promise<void> {
  const { teamId, environment } = await activeWorkbench(db);
  const report = await new CollaborationRepository(db).registerSchema({ teamId, appId, schema, releaseId, dryRun });
  const version = schema.schemaVersion;
  if (report.status === 'rejected')
    throw new Refusal(
      `主干上有 ${report.total} 处不满足数据模式 ${version}，没有登记${report.total > report.checks.length ? `（只列前 ${report.checks.length} 处）` : ''}：`,
      report.checks.map(({ recordId, field, message }) => `${recordId} ${field}：${message}`)
    );
  if (report.status === 'upgradable') return log(`可以登记数据模式 ${version}，这次只是演练，没有改数据`);
  if (dryRun) return log(`数据模式已经是 ${version}`);
  // 发布时用的是启用时记下的清单，要跟着换
  await db.query('SELECT media_private.workbench_activate($1, $2, $3)', [teamId, appId, environment]);
  log(report.status === 'current' ? `数据模式已经是 ${version}` : `已登记数据模式 ${version}`);
}

/** 重新指定管理员：最后一名管理员进不来时用。 */
export async function reappointAdmin(db: pg.Pool, userId: string, releaseId: string, log: Log): Promise<void> {
  await activeWorkbench(db);
  await db.query('SELECT media_private.workbench_appoint_admin($1, $2)', [userId, releaseId]);
  log(`${userId} 现在是管理员`);
}

/** 清空工作台：删掉协作数据和成员，公开目录和管理员保留。只有本地和测试环境能用。 */
export async function wipe(db: pg.Pool, teamId: string, log: Log): Promise<void> {
  await activeWorkbench(db);
  await db.query('SELECT media_private.workbench_wipe($1)', [teamId]);
  log(`工作台 ${teamId} 已清空。重建时换一个 ADMIN_TEAM_ID，浏览器里的旧副本才不会混进来`);
}
