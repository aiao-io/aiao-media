/**
 * 用部署时的那个 Caddy 镜像加载 config.mjs 和 identity-paths.mjs 生成的配置：转发哪些路径、请求体上限、缓存和 404
 * （MEDIA-US-009 AC21、MEDIA-US-209 AC17、MEDIA-US-310 AC19）。
 *
 * 证书换成本机自签的。后端都是替身，和入口在同一个容器里，占着生成的配置要转发的那几个回环端口；
 * 平台身份站点也是替身，只证明导入我们的片段以后的行为，平台自己的清单要在真的入口上核对。
 * 要先启动 Docker。用法：pnpm nx run aiao-media:self-sso-hosted-caddy-test
 */
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { request } from 'node:https';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, before, test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { parse } from 'yaml';
import { mediaDeployment, mediaIngress, mediaProductIngress } from './config.mjs';
import { procedures, tables } from './identity-paths.mjs';

const run = promisify(execFile);
const docker = async (...args) => (await run('docker', args)).stdout.trim();
const container = `aiao-media-sso-caddy-${randomBytes(6).toString('hex')}`;
const [media, identity] = ['media.example.test', 'identity.example.test'];
const env = {
  MEDIA_PUBLIC_ORIGIN: `https://${media}`,
  AUTH_PUBLIC_ORIGIN: 'https://login.example.test',
  PLATFORM_API_PUBLIC_ORIGIN: 'https://api.example.test',
  IDENTITY_PUBLIC_ORIGIN: `https://${identity}`,
  MEDIA_PLATFORM_APP_ID: 'aiao-media',
  MEDIA_OAUTH_CLIENT_ID: '00000000-0000-4000-8000-000000000010',
  SUPABASE_PUBLISHABLE_KEY: 'sb_publishable_fixture',
  MEDIA_SSO_BUSINESS: '1',
  MEDIA_STATIC_ROOT: '/srv/media/web',
  MEDIA_API_PORT: '19124',
  MEDIA_WORKBENCH_PORT: '19125',
  IDENTITY_GATEWAY_PORT: '18329'
};
/** 替身把收到的请求体整个读完再原样返回，超出上限时才会在转发途中断开。 */
const standin = (port, name) =>
  `http://:${port} {\n\tbind 127.0.0.1\n\theader X-Upstream ${name}\n\trespond "{http.request.body}"\n}\n`;
/** 两端的静态文件。 */
const files = {
  'web/index.html': '<!doctype html><title>web</title>',
  'web/offline-worker.js': "const scope = '/';",
  'web/admin/index.html': '<!doctype html><title>admin</title>',
  'web/admin/main-AbCd1234.js': 'export const page = 1;',
  'web/admin/offline-worker.js': "const scope = '/admin/';",
  'web/admin/vendor/worker-promiser.mjs': 'export const copied = 1;'
};
let directory;
let port;

before(async () => {
  const compose = await readFile(new URL('../self-hosted/compose.yaml', import.meta.url), 'utf8');
  const { image } = parse(compose, { merge: true }).services.caddy;
  directory = await mkdtemp(join(tmpdir(), 'aiao-media-sso-caddy-'));
  const caddyfile = [
    '{\n\tlocal_certs\n}\n',
    mediaIngress(mediaDeployment(env), env),
    `${identity} {\n\timport media-identity.caddy\n\thandle {\n\t\trespond 404\n\t}\n}\n`,
    standin(env.MEDIA_API_PORT, 'api'),
    standin(env.MEDIA_WORKBENCH_PORT, 'commands'),
    standin(env.IDENTITY_GATEWAY_PORT, 'gateway')
  ].join('\n');
  for (const [path, content] of Object.entries({
    ...files,
    'caddy/Caddyfile': caddyfile,
    'caddy/media-identity.caddy': mediaProductIngress(env)
  })) {
    await mkdir(dirname(join(directory, path)), { recursive: true });
    await writeFile(join(directory, path), content);
  }
  await docker(
    ...['run', '-d', '--name', container, '-p', '127.0.0.1::443'],
    ...['-v', `${join(directory, 'caddy')}:/etc/caddy:ro`],
    ...['-v', `${join(directory, 'web')}:${env.MEDIA_STATIC_ROOT}:ro`],
    image
  );
  for (let attempt = 0; ; attempt++) {
    port ??= await docker('port', container, '443/tcp').then(
      text => Number(text.split(':').at(-1)),
      () => undefined
    );
    if (port && (await fetchPage('/').catch(() => undefined))) return;
    if (attempt === 50) {
      const { stdout, stderr } = await run('docker', ['logs', container]);
      throw new Error(`Caddy 没有启动：${stdout}${stderr}`);
    }
    await delay(200);
  }
});
after(async () => {
  await run('docker', ['rm', '-f', '-v', container]).catch(() => undefined);
  if (directory) await rm(directory, { recursive: true, force: true });
});

/** 请求本机的 Caddy。证书是它自己签的，只在这里不校验。 */
function fetchPage(path, { host = media, body } = {}) {
  return new Promise((done, fail) => {
    const call = request(
      {
        host: '127.0.0.1',
        port,
        path,
        servername: host,
        rejectUnauthorized: false,
        method: body ? 'POST' : 'GET',
        headers: { host }
      },
      response => {
        let size = 0;
        let text = '';
        response.on('data', chunk => {
          size += chunk.length;
          if (size < 10_000) text += chunk;
        });
        response.on('end', () => done({ status: response.statusCode, headers: response.headers, size, text }));
        response.on('error', fail);
      }
    );
    call.on('error', fail);
    call.end(body);
  });
}
/** 状态码，和请求落到了哪个后端；没有转发时后一项为空。 */
const reached = async (path, options) => {
  const { status, headers } = await fetchPage(path, options);
  return [status, headers['x-upstream']];
};

test('009 AC21：命令服务只转发 config、teams、workspaces，健康检查和其余路径在入口就是 404，API 照旧', async () => {
  for (const path of ['config', 'teams', 'teams/a/apps/media/workbench', 'workspaces', 'workspaces/a/media/commands'])
    assert.deepEqual(await reached(`/collaboration-api/${path}`), [200, 'commands'], path);
  for (const path of ['', 'health', 'configuration', 'teamsters', 'config/x', '../collaboration-api/health'])
    assert.deepEqual(await reached(`/collaboration-api/${path}`), [404, undefined], path);
  assert.deepEqual(await reached('/api/templates'), [200, 'api']);
});

test('009 AC21：接近 5 MiB 的请求体完整送到命令服务，超过的回 413', async () => {
  const limit = 5 * 1024 * 1024;
  const near = await fetchPage('/collaboration-api/teams/a', { body: Buffer.alloc(limit, 'a') });
  assert.deepEqual([near.status, near.size], [200, limit]);
  const over = await fetchPage('/collaboration-api/teams/a', { body: Buffer.alloc(limit + 1, 'a') });
  assert.equal(over.status, 413);
});

test('API 收得下语音识别上传的 16 MiB WAV，超过的在入口回 413', async () => {
  const limit = 16 * 1024 * 1024;
  const near = await fetchPage('/api/media-inputs/a', { body: Buffer.alloc(limit, 'a') });
  assert.deepEqual([near.status, near.size], [200, limit]);
  assert.equal((await fetchPage('/api/media-inputs/a', { body: Buffer.alloc(limit + 1, 'a') })).status, 413);
});

test('009 AC21、310 AC19：身份入口放行清单里的每一条，邀请、只给命令服务用的函数和管理接口都是 404', async () => {
  const listed = [
    ...tables.map(name => `/rest/v1/${name}?select=*`),
    ...procedures.map(name => `/rest/v1/rpc/${name}`),
    '/storage/v1/object/aiao-media-images/a.png',
    '/realtime/v1/websocket?vsn=1.0.0'
  ];
  for (const path of listed) assert.deepEqual(await reached(path, { host: identity }), [200, 'gateway'], path);
  for (const path of [
    '/rest/v1/admin_invitations',
    '/rest/v1/rpc/rx_team_invite',
    '/rest/v1/rpc/media_console_identity',
    '/rest/v1/rpc/media_console_users/x',
    '/rest/v1/media_credit_reservations',
    '/rest/v1/',
    '/auth/v1/admin/users'
  ])
    assert.deepEqual(await reached(path, { host: identity }), [404, undefined], path);
});

test('后台带哈希的文件长期缓存，页面和两个登录回调不缓存；不存在的脚本回 404，不回首页', async () => {
  const hashed = await fetchPage('/admin/main-AbCd1234.js');
  assert.deepEqual([hashed.status, hashed.headers['cache-control']], [200, 'public, max-age=31536000, immutable']);
  for (const [path, page] of [
    ['/admin/', 'web/admin/index.html'],
    ['/admin/content/prompts?tab=1', 'web/admin/index.html'],
    ['/admin/auth/callback?code=a', 'web/admin/index.html'],
    ['/auth/callback?code=a', 'web/index.html']
  ]) {
    const { status, headers, text } = await fetchPage(path);
    assert.deepEqual([status, headers['cache-control'], text], [200, 'no-store', files[page]], path);
  }
  for (const path of ['/admin/main-ZzZz9999.js', '/admin/styles-ZzZz9999.css', '/admin/media/x.wasm']) {
    const { status, headers, text } = await fetchPage(path);
    assert.deepEqual([status, headers['cache-control'], text], [404, 'no-store', ''], path);
  }
  // 原样复制进来的文件没有内容哈希，不能长期缓存
  const copied = await fetchPage('/admin/vendor/worker-promiser.mjs');
  assert.deepEqual([copied.status, copied.headers['cache-control']], [200, 'no-store']);
});

test('209 AC17：两端的离线脚本都不长期缓存，内容安全策略放行，谁也不放宽范围', async () => {
  for (const [path, cache] of [
    ['/admin/offline-worker.js', 'no-store'],
    ['/offline-worker.js', 'no-cache']
  ]) {
    const { status, headers, text } = await fetchPage(path);
    assert.deepEqual([status, headers['cache-control'], text], [200, cache, files[`web${path}`]], path);
    assert.match(headers['content-security-policy'], /worker-src 'self'/);
    assert.equal(headers['service-worker-allowed'], undefined);
  }
  // 退回没有它的版本时，浏览器靠 404 知道该停用
  await rm(join(directory, 'web/admin/offline-worker.js'));
  const missing = await fetchPage('/admin/offline-worker.js');
  assert.deepEqual([missing.status, missing.headers['cache-control'], missing.text], [404, 'no-store', '']);
});
