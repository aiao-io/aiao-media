import { mediaSsoRedirect, readIcpFiling, readMediaPlatformSso } from '@aiao-media/api-contracts';
import { readFile } from 'node:fs/promises';
import pg from 'pg';
import { DatabaseOutdatedError, ImageLimitError, ProductApiError } from './product-http.ts';
import type { WorkerEnv } from './worker-env.ts';

const taskParameters = [
  'p_owner',
  'p_task',
  'p_cost',
  'p_fingerprint',
  'p_token_hash',
  'p_operation',
  'p_model_id',
  'p_model_label'
];
const statements = {
  media_reserve_generation: {
    sql: 'select public.media_reserve_generation($1,$2,$3,$4,$5,$6,$7,$8) as result',
    parameters: taskParameters
  },
  media_finish_generation: {
    sql: 'select public.media_finish_generation($1) as result',
    parameters: ['p_task']
  },
  media_generation_limits: {
    sql: 'select public.media_generation_limits() as result',
    parameters: []
  },
  media_abort_task: {
    sql: 'select public.media_abort_task($1,$2,$3,$4,$5,$6,$7,$8) as result',
    parameters: taskParameters
  },
  media_settle_credits: {
    sql: 'select public.media_settle_credits($1,$2) as result',
    parameters: ['p_task', 'p_received']
  }
};
type Service = NonNullable<WorkerEnv['MEDIA_SSO_SERVICE']>;

/** 只用到查询这一件事；测试里换成进程内的 PostgreSQL。 */
interface Database {
  query(sql: string, values?: unknown[]): Promise<{ rows: unknown[] }>;
}

function postgresError(error: unknown) {
  const code = error && typeof error === 'object' && 'code' in error ? error.code : null;
  if (code === 'PT402') return new ProductApiError(402, '可用积分不足，请查看当前余额。', 'insufficient_credits');
  if (code === 'PT429') return new ImageLimitError();
  if (code === 'PT404') return new ProductApiError(404, '任务不存在。');
  if (code === 'PT409') return new ProductApiError(409, '任务结算状态已变化。');
  if (code === '42883') return new DatabaseOutdatedError();
  if (code === '42501') return new ProductApiError(403, '没有此操作权限。');
  return new ProductApiError(503, '媒体后台服务暂不可用。');
}

const only = async (database: Database, sql: string, values?: unknown[]) => {
  const [row] = (await database.query(sql, values)).rows as { result?: unknown }[];
  return row?.result;
};

/** 联合部署的积分账本和平台配置，都经同一个低权限数据库账号。 */
export function ssoService(database: Database): Service {
  return {
    async relay(name, input) {
      const { sql, parameters } = statements[name];
      try {
        return await only(
          database,
          sql,
          parameters.map(key => Reflect.get(input, key))
        );
      } catch (error) {
        throw postgresError(error);
      }
    },
    async configuration() {
      try {
        return await only(database, 'select media_private.sso_runtime_configuration() as result');
      } catch (error) {
        throw postgresError(error);
      }
    }
  };
}

/** 数据库没升级，或升级后没重跑 media-sso.sql 时，在启动时就停下，不等到有人生成才报错。 */
export async function assertLedgerReady(database: Database) {
  const ready = await only(
    database,
    `select bool_and(coalesce(has_function_privilege(to_regprocedure(name), 'EXECUTE'), false)) as result
     from unnest($1::text[]) name`,
    [
      [
        'public.media_reserve_generation(uuid,uuid,integer,text,text,text,text,text)',
        'public.media_finish_generation(uuid)',
        'public.media_generation_limits()',
        'public.media_abort_task(uuid,uuid,integer,text,text,text,text,text)',
        'public.media_settle_credits(uuid,boolean)'
      ]
    ]
  );
  if (ready !== true)
    throw new Error('Media SSO database is older than this service: upgrade it to schema 39 and re-run media-sso.sql');
}

/** SSO 专用数据库连接持有媒体角色，不读取中央项目密钥或旧安装数据库。 */
export async function startSsoRuntime(environment: NodeJS.ProcessEnv, origin: string) {
  const configPath = environment['MEDIA_SSO_CONFIG'];
  const databaseFile = environment['MEDIA_SSO_DATABASE_FILE'];
  if (!configPath || !databaseFile) throw new Error('Media SSO requires config and database connection files');
  for (const key of [
    'MEDIA_SUPABASE_SERVICE_ROLE_KEY',
    'SUPABASE_SECRET_KEY',
    'SERVICE_ROLE_KEY',
    'MEDIA_INSTALLATION_BOOTSTRAP_SECRET',
    'MEDIA_SSO_ADMIN_DATABASE_FILE'
  ])
    if (environment[key] !== undefined)
      throw new Error('SSO mode forbids privileged identity and legacy setup credentials');
  const upstream = URL.parse(environment['MEDIA_SSO_GATEWAY_URL'] ?? '');
  if (
    !upstream ||
    upstream.protocol !== 'http:' ||
    upstream.hostname !== '127.0.0.1' ||
    upstream.origin !== environment['MEDIA_SSO_GATEWAY_URL'] ||
    !upstream.port
  )
    throw new Error('Media SSO gateway must be a configured loopback HTTP origin');
  const published = JSON.parse(await readFile(configPath, 'utf8'));
  const config = readMediaPlatformSso(published);
  if (!config) throw new Error('Media SSO config is missing');
  const icpFiling = readIcpFiling(published.icpFiling);
  mediaSsoRedirect(config, 'web', new URL(origin));
  const connectionString = (await readFile(databaseFile, 'utf8')).trim();
  const url = URL.parse(connectionString);
  if (
    !url ||
    url.protocol !== 'postgresql:' ||
    !url.hostname ||
    !url.username ||
    !url.password ||
    url.pathname !== '/postgres'
  )
    throw new Error('Media SSO database connection is invalid');
  if (url.searchParams.has('options')) throw new Error('Media SSO database URI may not change role settings');
  const pool = new pg.Pool({
    connectionString,
    max: 4,
    connectionTimeoutMillis: 3000,
    statement_timeout: 5000,
    // 网络断开时数据库那边的超时传不回来，自己也要停，不然任务一直占着接单的位置
    query_timeout: 6000
  });
  pool.on('error', () => console.error('Media SSO database connection lost'));
  const ready = async () => {
    const result = await pool.query('select media_private.sso_runtime_ready($1,$2) as ready', [
      config.appId,
      config.oauthClientId
    ]);
    return result.rows[0]?.ready === true;
  };
  if (!(await ready().catch(() => false))) {
    await pool.end();
    throw new Error('Media SSO database policy or connection is not ready');
  }
  try {
    await assertLedgerReady(pool);
  } catch (error) {
    await pool.end();
    throw error;
  }
  return {
    config,
    icpFiling,
    upstream: upstream.origin,
    service: ssoService(pool),
    ready: () => ready().catch(() => false),
    close: () => pool.end()
  };
}
