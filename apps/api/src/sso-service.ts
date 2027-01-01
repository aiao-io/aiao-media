import type { MediaPlatformSso } from '@aiao-media/api-contracts';
import { DatabaseOutdatedError, ImageLimitError, ProductApiError } from './product-http.ts';
import type { WorkerEnv } from './worker-env.ts';

/**
 * 联合部署里 Node 和 Cloudflare Worker 共用的部分：账本语句、错误换算、数据库核对和禁用的凭据。
 * 这里不读文件、不建连接，连接由各自的入口给。
 */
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
/** 联合部署给业务代码用的账本与平台配置。 */
export type SsoService = NonNullable<WorkerEnv['MEDIA_SSO_SERVICE']>;

/** 只用到查询这一件事；测试里换成进程内的 PostgreSQL。 */
export interface SsoDatabase {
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

const only = async (database: SsoDatabase, sql: string, values?: unknown[]) => {
  const [row] = (await database.query(sql, values)).rows as { result?: unknown }[];
  return row?.result;
};

/** 联合部署的积分账本和平台配置，都经同一个低权限数据库账号。 */
export function ssoService(database: SsoDatabase): SsoService {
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
export async function assertLedgerReady(database: SsoDatabase) {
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
    throw new Error('Media SSO database is older than this service: upgrade it to schema 41 and re-run media-sso.sql');
}

const privilegedSettings = [
  'MEDIA_SUPABASE_SERVICE_ROLE_KEY',
  'SUPABASE_SECRET_KEY',
  'SERVICE_ROLE_KEY',
  'MEDIA_INSTALLATION_BOOTSTRAP_SECRET',
  'MEDIA_SSO_ADMIN_DATABASE_FILE'
];

/** 联合部署不能带项目级权限、旧安装的密钥或数据库属主的连接：带了就停下，不管用不用得到。 */
export function assertUnprivileged(environment: Readonly<Record<string, unknown>>) {
  if (privilegedSettings.some(name => environment[name] !== undefined))
    throw new Error('SSO mode forbids privileged identity and legacy setup credentials');
}

/** 应用、组织和 OAuth 客户端是否还对得上，连接用的是不是只有媒体角色的账号。连不上也算没有就绪。 */
export async function runtimeReady(database: SsoDatabase, config: MediaPlatformSso): Promise<boolean> {
  return only(database, 'select media_private.sso_runtime_ready($1,$2) as result', [
    config.appId,
    config.oauthClientId
  ]).then(
    ready => ready === true,
    () => false
  );
}

/** 开始处理业务之前的全部数据库核对，没通过就抛出原因。 */
export async function assertRuntimeReady(database: SsoDatabase, config: MediaPlatformSso) {
  if (!(await runtimeReady(database, config))) throw new Error('Media SSO database policy or connection is not ready');
  await assertLedgerReady(database);
}
