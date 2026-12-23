import {
  installAdmin,
  readInstallBaseline,
  servicePasswordStatement,
  verifyInstallSet
} from '@rx-admin-template/collaboration/server';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type pg from 'pg';
import { installFiles } from './install-files.ts';
import { demandInstalled } from './owner.ts';
import { describe, Refusal } from './refusal.ts';

type Log = (line: string) => void;

/**
 * 安装或升级工作台，可以重复执行。先由协作包装它自己的部分并核对，再执行媒体的 SQL：媒体会换掉协作包的授权函数，
 * 所以协作包的核对只能放在中间。最后一个文件是媒体自己的核对，有一条不对就失败。
 */
export async function install(db: pg.Pool, log: Log): Promise<void> {
  const files = await installFiles();
  const client = await db.connect();
  try {
    const { rows } = await client.query<{ ready: boolean }>(
      "SELECT to_regclass('media_private.workbench') IS NOT NULL AS ready"
    );
    if (!rows[0]?.ready) throw new Refusal('产品的数据库还没升级到 schema 36，先执行编号迁移');

    const baseline = await readInstallBaseline(files.baseline);
    const { migrations, platform, team } = files;
    await installAdmin(client, { mode: 'host', migrations, platform, team, baseline, log });
    const deviations = await verifyInstallSet(client, { mode: 'host', baseline });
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

/** 全部核对，包括命令服务自己查不了的那几条：换成别的账号试读试写，以及公开目录和主干是否一致。 */
export async function verify(db: pg.Pool, log: Log): Promise<void> {
  await demandInstalled(db);
  const { rows } = await db.query<{ problem: string }>(
    'SELECT p AS problem FROM media_private.workbench_problems() AS p'
  );
  if (rows.length > 0)
    throw new Refusal(
      '工作台没有通过核对，不要启动命令服务：',
      rows.map(row => row.problem)
    );
  log('核对全部通过');
}

/** 停用工作台，旧页面恢复可写；协作数据和成员保留。 */
export async function rollback(db: pg.Pool, log: Log): Promise<void> {
  await demandInstalled(db);
  const { workbench } = await installFiles();
  const client = await db.connect();
  try {
    await runScript(client, workbench, 'rollback.sql');
  } finally {
    client.release();
  }
  log('已回退：旧页面恢复可写，协作数据和成员都保留。重新启用要再运行 install 和 init');
}

/** 允许命令服务的角色登录并设置口令。发给数据库的只有校验值，日志里看不到口令。 */
export async function setServicePassword(db: pg.Pool, password: string, log: Log): Promise<void> {
  await demandInstalled(db);
  await db.query(await servicePasswordStatement(password));
  log('命令服务的角色可以用新口令登录了');
}
