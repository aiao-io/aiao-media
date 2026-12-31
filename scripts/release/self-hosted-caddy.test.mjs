/**
 * 用部署时的那个 Caddy 镜像加载真的 Caddyfile，后面接一个替身：转发哪些路径、请求体上限、缓存和 404（MEDIA-US-009 AC8、AC15、AC16，
 * MEDIA-US-209 AC17）。
 *
 * 证书换成本机自签的，其余配置原样。要先启动 Docker。用法：pnpm nx run aiao-media:self-hosted-caddy-test
 */
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { request } from 'node:https';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { after, before, test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { parse } from 'yaml';

const run = promisify(execFile);
const docker = async (...args) => (await run('docker', args)).stdout.trim();
const deploy = resolve(import.meta.dirname, '../../deploy/self-hosted');
const name = `aiao-media-caddy-${randomBytes(6).toString('hex')}`;
const upstream = `${name}-upstream`;
let directory;
let port;

/** 静态文件：一份首页、一个带哈希的脚本，名字碰巧像带哈希的一个脚本和一份升级 SQL，还有两端各自的离线脚本。 */
const files = {
  'web/admin/index.html': '<!doctype html><title>admin</title>',
  'web/admin/main-AbCd1234.js': 'export const page = 1;',
  'web/admin/offline-worker.js': "const scope = '/admin/';",
  'web/admin/vendor/worker-promiser.mjs': 'export const copied = 1;',
  'web/admin/upgrade-supabase-first-admin-rx.sql': 'SELECT 1;',
  'web/index.html': '<!doctype html><title>web</title>',
  'web/offline-worker.js': "const scope = '/';",
  // 替身把收到的请求体整个读完再原样返回，超出上限时才会在转发途中断开
  Upstream: ':8790 {\n\theader X-Upstream reached\n\trespond "{http.request.body}"\n}\n'
};

before(async () => {
  const { caddy } = parse(await readFile(join(deploy, 'compose.yaml'), 'utf8'), { merge: true }).services;
  const caddyfile = await readFile(join(deploy, 'Caddyfile'), 'utf8');
  const local = caddyfile.replace(/\ttls \{[\s\S]*?\n\t\}\n/, '\ttls internal\n');
  assert.notEqual(local, caddyfile);
  // API 在入口的回环地址上，替身也就放在入口自己的容器里
  const api = `\nhttp://:8787 {\n\tbind 127.0.0.1\n\trespond "{http.request.body}"\n}\n`;
  directory = await mkdtemp(join(tmpdir(), 'aiao-media-caddy-'));
  for (const [path, content] of Object.entries({ ...files, Caddyfile: local + api })) {
    await mkdir(dirname(join(directory, path)), { recursive: true });
    await writeFile(join(directory, path), content);
  }
  await docker('network', 'create', name);
  const mount = (path, target) => ['-v', `${join(directory, path)}:${target}:ro`];
  await docker(
    ...['run', '-d', '--name', upstream, '--network', name],
    ...mount('Upstream', '/etc/caddy/Caddyfile'),
    caddy.image
  );
  await docker(
    ...['run', '-d', '--name', name, '--network', name, '-p', '127.0.0.1::443'],
    ...['-e', 'MEDIA_PUBLIC_HOST=localhost', '-e', 'MEDIA_PUBLIC_HOSTS=localhost'],
    ...['-e', `MEDIA_WORKBENCH_ADDRESS=${upstream}`],
    ...mount('Caddyfile', '/etc/caddy/Caddyfile'),
    ...mount('web', '/srv/web'),
    caddy.image
  );
  port = Number((await docker('port', name, '443/tcp')).split(':').at(-1));
  for (let attempt = 0; ; attempt++) {
    const ready = await fetchPage('/admin/').catch(() => undefined);
    if (ready) return;
    if (attempt === 50) throw new Error(`Caddy 没有启动：${await docker('logs', name)}`);
    await delay(200);
  }
});
after(async () => {
  await run('docker', ['rm', '-f', '-v', name, upstream]).catch(() => undefined);
  await run('docker', ['network', 'rm', name]).catch(() => undefined);
  if (directory) await rm(directory, { recursive: true, force: true });
});

/** 请求本机的 Caddy。证书是它自己签的，只在这里不校验。 */
function fetchPage(path, body) {
  return new Promise((done, fail) => {
    const call = request(
      {
        host: '127.0.0.1',
        port,
        path,
        servername: 'localhost',
        rejectUnauthorized: false,
        method: body ? 'POST' : 'GET',
        headers: { host: 'localhost' }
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

test('009 AC8：只转发 config、teams、workspaces，健康检查和其余路径在入口就是 404', async () => {
  for (const path of ['config', 'teams', 'teams/a/apps/media/workbench', 'workspaces', 'workspaces/a']) {
    const { status, headers } = await fetchPage(`/collaboration-api/${path}`);
    assert.deepEqual([status, headers['x-upstream']], [200, 'reached'], path);
  }
  for (const path of ['', 'health', 'configuration', 'teamsters', 'config/x', '../collaboration-api/health']) {
    const { status, headers } = await fetchPage(`/collaboration-api/${path}`);
    assert.deepEqual([status, headers['x-upstream']], [404, undefined], path);
  }
});

test('009 AC15：接近 5 MiB 的请求体完整送到命令服务，超过的回 413', async () => {
  const limit = 5 * 1024 * 1024;
  const near = await fetchPage('/collaboration-api/teams/a', Buffer.alloc(limit, 'a'));
  assert.deepEqual([near.status, near.size], [200, limit]);
  const over = await fetchPage('/collaboration-api/teams/a', Buffer.alloc(limit + 1, 'a'));
  assert.equal(over.status, 413);
});

test('API 收得下语音识别上传的 16 MiB WAV，超过的在入口回 413', async () => {
  const limit = 16 * 1024 * 1024;
  const near = await fetchPage('/api/media-inputs/a', Buffer.alloc(limit, 'a'));
  assert.deepEqual([near.status, near.size], [200, limit]);
  assert.equal((await fetchPage('/api/media-inputs/a', Buffer.alloc(limit + 1, 'a'))).status, 413);
});

test('009 AC16：带哈希的文件长期缓存，首页不缓存；不存在的脚本回 404，不回首页', async () => {
  const hashed = await fetchPage('/admin/main-AbCd1234.js');
  assert.equal(hashed.status, 200);
  assert.equal(hashed.headers['cache-control'], 'public, max-age=31536000, immutable');
  assert.match(hashed.headers['content-security-policy'], /default-src 'self'/);

  for (const path of ['/admin/', '/admin/content/prompts?tab=1']) {
    const page = await fetchPage(path);
    assert.deepEqual(
      [page.status, page.headers['cache-control'], page.text],
      [200, 'no-store', files['web/admin/index.html']],
      path
    );
  }
  for (const path of ['/admin/main-ZzZz9999.js', '/admin/styles-ZzZz9999.css', '/admin/media/x.wasm']) {
    const missing = await fetchPage(path);
    assert.deepEqual([missing.status, missing.headers['cache-control'], missing.text], [404, 'no-store', ''], path);
  }
  // 原样复制进来的文件没有内容哈希，不能长期缓存
  for (const path of ['/admin/vendor/worker-promiser.mjs', '/admin/upgrade-supabase-first-admin-rx.sql']) {
    const copied = await fetchPage(path);
    assert.deepEqual([copied.status, copied.headers['cache-control']], [200, 'no-store'], path);
  }
});

test('209 AC17：后台的离线脚本不缓存、不放宽范围；没有这个文件时回 404，不回首页也不回用户端的那一个', async () => {
  const path = '/admin/offline-worker.js';
  const script = await fetchPage(path);
  assert.deepEqual([script.status, script.headers['cache-control']], [200, 'no-store']);
  assert.match(script.headers['content-type'], /javascript/);
  assert.equal(script.text, files['web/admin/offline-worker.js']);
  assert.equal(script.headers['service-worker-allowed'], undefined);
  assert.match(script.headers['content-security-policy'], /worker-src 'self'/);

  const user = await fetchPage('/offline-worker.js');
  assert.deepEqual(
    [user.status, user.headers['cache-control'], user.text],
    [200, 'no-cache', files['web/offline-worker.js']]
  );
  assert.equal(user.headers['service-worker-allowed'], undefined);

  await rm(join(directory, 'web/admin/offline-worker.js'));
  const missing = await fetchPage(path);
  assert.deepEqual([missing.status, missing.headers['cache-control'], missing.text], [404, 'no-store', '']);
});
