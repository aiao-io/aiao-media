import { mediaSsoRedirect, readIcpFiling, readMediaPlatformSso } from '@aiao-media/api-contracts';
import { readFile } from 'node:fs/promises';
import pg from 'pg';
import { assertRuntimeReady, assertUnprivileged, runtimeReady, ssoService } from './sso-service.ts';

/** SSO 专用数据库连接持有媒体角色，不读取中央项目密钥或旧安装数据库。 */
export async function startSsoRuntime(environment: NodeJS.ProcessEnv, origin: string) {
  const configPath = environment['MEDIA_SSO_CONFIG'];
  const databaseFile = environment['MEDIA_SSO_DATABASE_FILE'];
  if (!configPath || !databaseFile) throw new Error('Media SSO requires config and database connection files');
  assertUnprivileged(environment);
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
  try {
    await assertRuntimeReady(pool, config);
  } catch (error) {
    await pool.end();
    throw error;
  }
  return {
    config,
    icpFiling,
    upstream: upstream.origin,
    service: ssoService(pool),
    ready: () => runtimeReady(pool, config),
    close: () => pool.end()
  };
}
