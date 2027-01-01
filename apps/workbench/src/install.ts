import {
  installAdmin,
  readInstallBaseline,
  servicePasswordStatement,
  verifyInstallSet
} from '@aiao/rx-collaboration/server';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type pg from 'pg';
import { reportRestoredAddresses } from './capabilities.ts';
import { installFiles } from './install-files.ts';
import { demandInstalled } from './owner.ts';
import { describe, Refusal } from './refusal.ts';

type Log = (line: string) => void;

/** 安装或升级工作台，可以重复执行：协作包的部分，媒体的 SQL，最后是两边的核对。有一条不对就失败。 */
export async function install(db: pg.Pool, log: Log): Promise<void> {
  const files = await installFiles();
  const client = await db.connect();
  try {
    // 媒体的表和平台 SQL 缺一样都要停在改动之前：别的 AiaoRX 项目的库也有平台 SQL。协作包只认 0.1.0 的平台 SQL，
    // 它由产品的编号迁移装；升级重做日志时建 rx_change_before_rebuild，退回旧版时改名
    const { rows } = await client.query<{ ready: boolean }>(
      `SELECT to_regclass('media_private.provider_credentials') IS NOT NULL
          AND to_regclass('public.rx_change_before_rebuild') IS NOT NULL AS ready`
    );
    if (!rows[0]?.ready) throw new Refusal('产品的数据库还没升级到 schema 41，先执行编号迁移');

    // 协作包一装就覆盖同名的东西，别的应用在用时要在这之前停下
    await runScript(client, files.workbench, 'name-guard.sql');

    const { migrations, team } = files;
    const baseline = await readInstallBaseline(files.baseline);
    await installAdmin(client, { mode: 'host', migrations, team, baseline, log });
    // 先确认地基没问题，再往上装媒体的
    const deviations = await packageDeviations(client);
    if (deviations.length > 0) throw new Refusal('协作包没有装好：', deviations);

    for (const name of await numbered(files.workbench)) {
      await runScript(client, files.workbench, name);
      log(`工作台 SQL：${name}`);
    }
  } finally {
    client.release();
  }
  log('安装完成，核对全部通过');
}
const numbered = async (directory: string) =>
  (await readdir(directory)).filter(name => /^\d\d-.*\.sql$/.test(name)).sort();

/** 每个文件自带事务；失败时退掉它，后面的不再执行。 */
async function runScript(client: pg.PoolClient, directory: string, name: string): Promise<void> {
  const sql = await readFile(join(directory, name), 'utf8');
  try {
    await client.query(sql);
  } catch (error) {
    await client.query('ROLLBACK');
    throw new Refusal(`${name}：${describe(error)}`, [], { cause: error });
  }
}

/**
 * 全部核对：协作包的安装清单，加上媒体自己的。命令服务自己查不了的那几条也在里面：换成别的账号试读试写，
 * 公开目录和主干是否一致。
 */
export async function verify(db: pg.Pool, log: Log): Promise<void> {
  await demandInstalled(db);
  const client = await db.connect();
  try {
    const { rows } = await client.query<{ problem: string }>(
      'SELECT p AS problem FROM media_private.workbench_problems() AS p'
    );
    const problems = [...rows.map(row => row.problem), ...(await packageDeviations(client))];
    if (problems.length > 0) throw new Refusal('工作台没有通过核对，不要启动命令服务：', problems);
  } finally {
    client.release();
  }
  log('核对全部通过');
}
async function packageDeviations(client: pg.PoolClient): Promise<string[]> {
  const { baseline } = await installFiles();
  return verifyInstallSet(client, { mode: 'host', baseline: await readInstallBaseline(baseline) });
}

/** 停用工作台，旧页面恢复可写；协作数据和成员保留。 */
export async function rollback(db: pg.Pool, log: Log): Promise<void> {
  await demandInstalled(db);
  const { workbench } = await installFiles();
  const client = await db.connect();
  let capabilities: boolean;
  try {
    const { rows } = await client.query<{ enabled: boolean }>(
      "SELECT EXISTS (SELECT 1 FROM media_private.workbench WHERE 'platform-configuration' = ANY (kinds)) AS enabled"
    );
    capabilities = rows[0]?.enabled ?? false;
    await runScript(client, workbench, 'rollback.sql');
  } finally {
    client.release();
  }
  log('已回退：旧页面恢复可写，协作数据和成员都保留。重新启用要再运行 install 和 init');
  if (!capabilities) return;
  log(
    '模型和音视频能力也恢复成启用前的配置，连同当时的供应商密钥；之后换过的要在旧页面重新填。重新启用工作台以后要再运行 enable-capabilities'
  );
  await reportRestoredAddresses(db, log);
}

/** 允许命令服务的角色登录并设置口令。发给数据库的只有校验值，日志里看不到口令。 */
export async function setServicePassword(db: pg.Pool, password: string, log: Log): Promise<void> {
  await demandInstalled(db);
  await db.query(await servicePasswordStatement(password));
  log('命令服务的角色可以用新口令登录了');
}
