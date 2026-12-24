import { workbenchRecordCheck } from '@aiao-media/domain/workbench';
import { closeServer, collaborationService, listenPort } from '@rx-admin-template/collaboration/server';
import type { Server } from 'node:http';
import type { Pool } from 'pg';
import { consoleVerifier } from './identity-verifier.ts';
import { errorCode, Refusal } from './refusal.ts';
import { required, secret, type Environment } from './settings.ts';

/** 协作包默认用 8088，本地开发和部署都已经有别的程序占着它。 */
const defaultPort = '8790';

/** 媒体给协作引擎加的检查：不合格的模板不能批准和合并。 */
export const engine = { checks: workbenchRecordCheck };

/** 建好、还没监听的命令服务。 */
export interface WorkbenchService {
  readonly server: Server;
  readonly pool: Pool;
  /** 等手上的请求结束，再关掉数据库连接。 */
  close(): Promise<void>;
}

/** 监听的地址和端口，默认只给本机用：对外由网关转发。 */
export function listenAddress(env: Environment): { host: string; port: number } {
  return {
    host: env['ADMIN_API_HOST'] || '127.0.0.1',
    port: listenPort({ ADMIN_API_PORT: env['ADMIN_API_PORT'] || defaultPort })
  };
}

/**
 * 命令服务：路由、两半命令、配置和健康检查都是协作包的，这里接上媒体自己的四样东西——令牌交给 PostgREST 校验，
 * 合并前检查模板，不装配商品目录接口，启动前核对数据库。
 *
 * 数据库用户不是协作专用角色、公开 key 不是公开的，由协作包在连接之前拒绝。
 *
 * @throws {@link Refusal} 设置不全，或者数据库没有通过核对
 */
export async function workbenchService(env: Environment): Promise<WorkbenchService> {
  const verifier = consoleVerifier({
    supabaseUrl: required(env, 'SUPABASE_URL'),
    supabaseKey: required(env, 'SUPABASE_ANON_KEY')
  });
  const { server, pool } = collaborationService(
    { ...env, ADMIN_DATABASE_URL: await secret(env, 'ADMIN_DATABASE_URL') },
    { catalog: false, verifier, engine }
  );
  try {
    await assertInstalled(pool);
  } catch (error) {
    await pool.end();
    throw error;
  }
  return { server, pool, close: () => closeServer(server).then(() => pool.end()) };
}

/**
 * 启动前核对数据库：媒体改过的权限函数还是媒体版本，命令服务的角色没有多余权限，停写还在。
 *
 * 安装时已经全部核对过；这里再查一遍，防的是装好以后有人重放平台 SQL 或手工改权限。用的是服务自己的角色，
 * 所以不需要属主的口令；要换成别的账号试读试写的那几条它查不了，由 `verify` 命令负责。
 */
export async function assertInstalled(pool: Pool): Promise<void> {
  const { rows } = await pool
    .query<{ problem: string }>('SELECT p AS problem FROM admin_private.media_startup_problems() AS p')
    .catch((error: unknown) => {
      throw ['3F000', '42883', '42501'].includes(errorCode(error) ?? '') ?
          new Refusal('数据库里没有工作台，或者版本太旧：先运行 install')
        : error;
    });
  if (rows.length > 0)
    throw new Refusal(
      '数据库没有通过核对，命令服务不启动。处理后重跑 install：',
      rows.map(row => row.problem)
    );
}
