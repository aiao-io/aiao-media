import { mediaSsoRedirect, readIcpFiling, readMediaPlatformSso } from '@aiao-media/api-contracts';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';

const headers = {
  'cache-control': 'no-store',
  'content-type': 'application/json',
  'referrer-policy': 'no-referrer',
  'x-content-type-options': 'nosniff'
};

/** 预发只接入身份，不载入旧安装状态、后台任务或 Supabase 管理密钥。 */
export async function startSsoPreview(environment: NodeJS.ProcessEnv = process.env) {
  for (const key of ['MEDIA_API_UID', 'MEDIA_API_GID']) {
    const id = environment[key];
    if (id !== undefined && (!/^[1-9]\d*$/.test(id) || Number(id) > 4294967294))
      throw new Error('SSO preview requires a non-root numeric runtime identity');
  }
  if (
    environment['MEDIA_SUPABASE_SERVICE_ROLE_KEY'] ||
    environment['SUPABASE_SECRET_KEY'] ||
    environment['SERVICE_ROLE_KEY']
  )
    throw new Error('SSO preview must not receive privileged identity credentials');
  const path = environment['MEDIA_SSO_PREVIEW_CONFIG'];
  const origin = URL.parse(environment['MEDIA_PUBLIC_ORIGIN'] ?? '');
  const port = environment['PORT'];
  if (!path || !origin || origin.origin !== environment['MEDIA_PUBLIC_ORIGIN'] || origin.protocol !== 'https:')
    throw new Error('SSO preview requires a config file and public HTTPS origin');
  if (!port || !/^(?:0|[1-9]\d{0,4})$/.test(port) || Number(port) > 65535)
    throw new Error('SSO preview port is invalid');
  const published = JSON.parse(await readFile(path, 'utf8'));
  const config = readMediaPlatformSso(published);
  if (!config || new URL(config.redirectUris[0]).origin !== origin.origin)
    throw new Error('SSO preview configuration does not match the public origin');
  mediaSsoRedirect(config, 'admin', origin);
  const icpFiling = readIcpFiling(published.icpFiling);
  const status = JSON.stringify({
    initialized: true,
    managed: true,
    bootstrapRequired: false,
    auth: config,
    ...(icpFiling ? { icpFiling } : {})
  });
  const server = createServer((request, response) => {
    if (request.url === '/api/installation') {
      if (request.method === 'GET') return response.writeHead(200, headers).end(status);
      return response.writeHead(405, { ...headers, allow: 'GET' }).end();
    }
    if (request.url === '/api/health' && request.method === 'GET')
      return response.writeHead(200, headers).end('{"ok":true,"mode":"sso-preview"}');
    return response.writeHead(404, headers).end('{}');
  });
  return server.listen(Number(port), '127.0.0.1');
}
