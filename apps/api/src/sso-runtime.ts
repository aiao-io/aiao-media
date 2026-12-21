import { mediaSsoRedirect, readMediaPlatformSso } from '@aiao-media/api-contracts';
import { readFile } from 'node:fs/promises';
import pg from 'pg';
import { ProductApiError } from './product-http.ts';
import type { WorkerEnv } from './worker-env.ts';

const statements = {
  media_reserve_credits: 'select public.media_reserve_credits($1,$2,$3,$4,$5) as result',
  media_abort_credits: 'select public.media_abort_credits($1,$2,$3,$4,$5) as result',
  media_settle_credits: 'select public.media_settle_credits($1,$2) as result'
};
type Service = NonNullable<WorkerEnv['MEDIA_SSO_SERVICE']>;

function postgresError(error: unknown) {
  const code = error && typeof error === 'object' && 'code' in error ? error.code : null;
  if (code === 'PT402') return new ProductApiError(402, '可用积分不足，请查看当前余额。');
  if (code === 'PT404') return new ProductApiError(404, '任务不存在。');
  if (code === 'PT409') return new ProductApiError(409, '任务结算状态已变化。');
  if (code === '42501') return new ProductApiError(403, '没有此操作权限。');
  return new ProductApiError(503, '媒体后台服务暂不可用。');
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
  const config = readMediaPlatformSso(JSON.parse(await readFile(configPath, 'utf8')));
  if (!config) throw new Error('Media SSO config is missing');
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
  const pool = new pg.Pool({ connectionString, max: 4, connectionTimeoutMillis: 3000, statement_timeout: 5000 });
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
  const service: Service = {
    async relay(name, input: Record<string, unknown>) {
      const args =
        name === 'media_settle_credits' ?
          [input['p_task'], input['p_received']]
        : [input['p_owner'], input['p_task'], input['p_cost'], input['p_fingerprint'], input['p_token_hash']];
      try {
        return (await pool.query(statements[name], args)).rows[0]?.result;
      } catch (error) {
        throw postgresError(error);
      }
    },
    async configuration() {
      try {
        return (await pool.query('select media_private.sso_runtime_configuration() as result')).rows[0]?.result;
      } catch (error) {
        throw postgresError(error);
      }
    }
  };
  return {
    config,
    upstream: upstream.origin,
    service,
    ready: () => ready().catch(() => false),
    close: () => pool.end()
  };
}
