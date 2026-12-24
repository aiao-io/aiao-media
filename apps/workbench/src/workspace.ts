import {
  CollaborationRepository,
  confirmedAccount,
  parseSchemaManifest
} from '@rx-admin-template/collaboration/server';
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
  /** `local`、`test` 或 `production`，决定以后能不能清空，第一次启用以后不能改。 */
  readonly environment: string;
  /** 首名管理员，只在新建时用。 */
  readonly adminId: string;
  readonly schema: Schema;
  /** 重新启用时要登记新的数据模式，用它记进操作记录。 */
  readonly releaseId: string;
}

/**
 * 建工作台并启用：点名的账号成为首名管理员，旧管理员表里已启用的都加为成员，主干保护是「无需审核」。
 *
 * 可以重复执行。工作台已经建好时，名称、内容、成员和主干保护都不动，回退过的重新启用，并登记这一版的数据模式：
 * 回退期间升过级的，不登记的话新的管理端只能浏览。
 * 这时不看点名的是谁：当初的首名管理员可能已经停用或删掉，管理员以现有成员为准。
 *
 * @throws {@link Refusal} 重新启用时主干上有记录不满足新的数据模式。这时工作台已经启用，停在原来的编号
 */
export async function initialize(db: pg.Pool, input: InitializeInput, log: Log): Promise<ActiveWorkbench> {
  const { teamId, name, environment, adminId, schema, releaseId } = input;
  if (!environments.includes(environment))
    throw new Refusal(`MEDIA_WORKBENCH_ENVIRONMENT 要填 ${environments.join('、')} 之一`);
  const current = await findWorkbench(db);
  // 先挡住：不然会多建出一个用不上的团队
  if (current && current.teamId !== teamId)
    throw new Refusal(`已经启用了工作台 ${current.teamId}（${current.environment}），先回退或清空它`);

  const existing = await findWorkspace(db, teamId);
  const workspace = existing ?? {
    name,
    bootstrapKey: randomUUID() as string,
    admin: await firstAdministrator(db, adminId)
  };
  await new CollaborationRepository(db).initialize({ teamId, appId, schema, protection: 'none', ...workspace });
  const skipped = await skippedAdministrators(db, teamId);
  const { rows } = await db.query<{ activated: boolean }>(
    'SELECT media_private.workbench_activate($1, $2, $3) AS activated',
    [teamId, appId, environment]
  );
  if (skipped.length > 0) log(`这些旧管理员在平台上没有媒体的管理权限，没有加为成员：${skipped.join('、')}`);
  if (!rows[0]?.activated) log(`工作台 ${teamId} 早已启用，没有改动`);
  else if (existing) {
    log(`工作台 ${teamId} 重新启用，内容、成员和名称都是原来的`);
    await registerSchema(db, { schema, releaseId, dryRun: false }, log);
  } else log(`工作台 ${teamId} 已启用，管理员 ${workspace.admin.email}`);
  if (workspace.admin.id !== adminId)
    log('ADMIN_INITIAL_USER_ID 只在新建工作台时有用，这次没有用上。管理员都进不来时运行 reappoint-admin');
  return { teamId, appId, environment };
}

/** 新工作台的首名管理员。旧管理员里有加不了的也在这里拒绝：等到启用时才发现，工作区已经按这名管理员建好了。 */
async function firstAdministrator(db: pg.Pool, userId: string) {
  const account = await usableAccount(db, userId);
  await db.query('SELECT media_private.workbench_check_administrators()');
  return account;
}

/** 启用时不会加为成员的旧管理员，只在联合部署里有。已经是成员的不算：平台权限恢复以后他照常能用。 */
async function skippedAdministrators(db: pg.Pool, teamId: string): Promise<string[]> {
  const { rows } = await db.query<{ id: string }>(
    `SELECT o.user_id AS id FROM public.media_admin_memberships o
     WHERE o.enabled AND NOT media_private.console_admits(o.user_id) AND NOT EXISTS (
       SELECT 1 FROM rx_team.members m WHERE m.team_id = $1 AND m.user_id = o.user_id::text AND m.active
     ) ORDER BY 1`,
    [teamId]
  );
  return rows.map(row => row.id);
}

/** 邮箱已验证、没有停用、部署也认的账号。直接读账号表，不用账号服务的最高权限密钥。 */
async function usableAccount(db: pg.Pool, userId: string) {
  const account = await confirmedAccount(db, userId);
  const { rows } = await db.query<{ usable: boolean }>('SELECT media_private.member_account_usable($1) AS usable', [
    account.id
  ]);
  if (!rows[0]?.usable) throw new Refusal(`账号 ${userId} 已停用，或在平台上没有媒体的管理权限，不能当管理员`);
  return account;
}

/**
 * 已经建好的工作区；没有时返回 undefined。协作包按键、名称和首名管理员的标识判断是不是同一次初始化，
 * 沿用库里的，所以不用另外保管一个密钥。账号可能已经删掉，邮箱这时为空，协作包不看它。
 */
async function findWorkspace(db: pg.Pool, teamId: string) {
  const { rows } = await db.query<{ name: string; bootstrapKey: string; id: string; email: string; verified: boolean }>(
    `SELECT w.name, w.bootstrap_key AS "bootstrapKey", w.initial_admin_id AS id, coalesce(u.email, '') AS email,
       u.email_confirmed_at IS NOT NULL AS verified
     FROM admin_private.workspaces w LEFT JOIN auth.users u ON u.id::text = w.initial_admin_id
     WHERE w.team_id = $1 AND w.app_id = $2`,
    [teamId, appId]
  );
  const [row] = rows;
  if (!row) return undefined;
  const { name, bootstrapKey, ...admin } = row;
  return { name, bootstrapKey, admin };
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
