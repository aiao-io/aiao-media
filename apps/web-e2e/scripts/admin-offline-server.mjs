/**
 * 断网用例的站点：正式构建的用户端和管理端在一个来源下，静态文件可以整份换成另一个版本，和发版时一样。
 *
 * 响应头和转发范围照 Caddyfile（workbench-origin.mjs）。账号服务和接口是假的，只够登录管理端、打开运营页；命令服务没有启动，
 * 工作台离线打开内容由 workbench-user.spec.mts 在真的环境里核对。
 *
 * `POST /api/__release/<版本>` 换版：
 * - `a`：这次构建的产物。
 * - `b`：下一版。管理端每个带哈希的文件都换了名字，用户端首页也变了，两边的离线脚本重新生成。
 * - `old`：有离线功能之前的管理端：没有离线脚本，页面也不注册，文件名和 `a`、`b` 都不同。
 * - `notice`：Cloudflare 部署用的那一份，`/admin/` 只有说明页。
 */
import { once } from 'node:events';
import { constants } from 'node:fs';
import { cp, mkdtemp, readdir, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { stageCloudflareAssets } from '../../../scripts/release/cloudflare-assets.mjs';
import { buildOfflineWorker } from '../../admin/scripts/build-offline-worker.mjs';
import worker from '../../api/src/local-first-worker.ts';
import { buildOfflineAssets } from '../../web/scripts/build-offline-assets.mjs';
import { startOrigin } from './workbench-origin.mjs';

const port = 4396;
const origin = `http://127.0.0.1:${port}`;
const build = resolve(import.meta.dirname, '../../web/dist/browser');
const directory = await mkdtemp(join(tmpdir(), 'aiao-media-admin-offline-'));
const current = join(directory, 'current');
const releases = { a: build };

/** 标上版本号，页面上看得出打开的是哪一版。 */
const mark = (html, name) => html.replace('</head>', `<meta name="release" content="${name}"></head>`);

/** 管理端的另一版：带哈希的文件都换名字，引用跟着改。哈希左移 `shift` 位，不会和原来的重名。 */
async function relabel(admin, name, shift) {
  const entries = (await readdir(admin, { recursive: true, withFileTypes: true })).filter(entry => entry.isFile());
  const renamed = new Map(
    entries.flatMap(entry => {
      const [, stem, hash, extension] = /^(.+-)([A-Za-z0-9_-]{8})(\.(?:js|css|wasm))$/.exec(entry.name) ?? [];
      return hash ? [[entry.name, `${stem}${hash.slice(shift)}${hash.slice(0, shift)}${extension}`]] : [];
    })
  );
  const taken = new Set(renamed.keys());
  if ([...renamed.values()].some(next => taken.has(next))) throw new Error('两个版本的文件重名了。');
  const references = new RegExp([...renamed.keys()].join('|').replaceAll('.', '\\.'), 'g');
  for (const entry of entries) {
    const path = join(entry.parentPath, entry.name);
    if (/\.(js|css|html)$/.test(entry.name)) {
      const text = (await readFile(path, 'utf8')).replace(references, file => renamed.get(file));
      await writeFile(path, entry.name === 'index.html' ? mark(text, name) : text);
    }
    if (renamed.has(entry.name)) await rename(path, join(entry.parentPath, renamed.get(entry.name)));
  }
}

/** 有离线功能之前的页面不注册 Service Worker。 */
async function dropRegistration(admin) {
  const register = 'navigator.serviceWorker.register(';
  let found = 0;
  for (const name of await readdir(admin)) {
    if (!name.endsWith('.js')) continue;
    const text = await readFile(join(admin, name), 'utf8');
    if (!text.includes(register)) continue;
    found += 1;
    await writeFile(join(admin, name), text.replaceAll(register, 'Promise.reject('));
  }
  if (!found) throw new Error('管理端的脚本里没有找到注册离线脚本的地方。');
}

async function prepareReleases() {
  for (const name of ['a', 'b', 'old']) {
    const web = join(directory, name);
    await cp(build, web, { recursive: true, mode: constants.COPYFILE_FICLONE });
    const admin = join(web, 'admin');
    const index = join(admin, 'index.html');
    await rm(join(admin, 'offline-worker.js'));
    if (name === 'a') await writeFile(index, mark(await readFile(index, 'utf8'), name));
    else await relabel(admin, name, name === 'b' ? 1 : 2);
    if (name === 'b') {
      await writeFile(join(web, 'index.html'), mark(await readFile(join(web, 'index.html'), 'utf8'), name));
      await buildOfflineAssets(web);
    }
    if (name === 'old') await dropRegistration(admin);
    else await buildOfflineWorker(admin);
    releases[name] = web;
  }
  releases.notice = await stageCloudflareAssets({ source: releases.a, target: join(directory, 'notice') });
}

/** 整份换掉静态文件：先建好新的链接，再改名盖过去，中间没有缺文件的时候。 */
async function publish(name) {
  await symlink(releases[name], `${current}.next`);
  await rename(`${current}.next`, current);
}

const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url');
const user = {
  id: '10000000-0000-4000-8000-000000000001',
  email: 'admin@example.test',
  email_confirmed_at: '2026-01-01T00:00:00Z',
  app_metadata: {},
  user_metadata: {},
  aud: 'authenticated',
  role: 'authenticated',
  created_at: '2026-01-01T00:00:00Z'
};
function session() {
  const expires = Math.floor(Date.now() / 1000) + 3600;
  return {
    access_token: `${encode({ alg: 'HS256' })}.${encode({ sub: user.id, exp: expires })}.stub`,
    refresh_token: 'refresh-token',
    token_type: 'bearer',
    expires_in: 3600,
    expires_at: expires,
    user
  };
}
const usage = { tasks: 0, charged: 0, released: 0, reserved: 0, credits: 0, reservedCredits: 0 };
/** 接口的假回答，键是路径。 */
const replies = {
  '/api/installation': () => ({
    initialized: true,
    bootstrapRequired: false,
    managed: true,
    auth: { url: origin, anonKey: 'sb_publishable_fixture' }
  }),
  '/auth/v1/token': session,
  '/auth/v1/user': () => user,
  '/auth/v1/logout': () => ({}),
  '/rest/v1/rpc/media_console_account': () => ({
    userId: user.id,
    email: user.email,
    createdAt: user.created_at,
    lastSignInAt: null,
    role: 'admin',
    workbench: true
  }),
  '/rest/v1/rpc/media_console_users': () => ({ total: 0, users: [] }),
  '/rest/v1/rpc/media_console_tasks': () => ({ total: 0, tasks: [] }),
  '/rest/v1/rpc/media_console_usage': () => ({ totals: usage, rows: [] })
};

const services = createServer(async (incoming, outgoing) => {
  const url = new URL(incoming.url, origin);
  incoming.resume();
  await once(incoming, 'end');
  const [, release] = /^\/api\/__release\/(\w+)$/.exec(url.pathname) ?? [];
  if (incoming.method === 'POST' && Object.hasOwn(releases, release)) {
    await publish(release);
    return outgoing.writeHead(204).end();
  }
  const reply = replies[url.pathname];
  if (!reply && url.pathname.startsWith('/api/') && incoming.method === 'GET') {
    const result = await worker.fetch(new Request(url), {});
    return outgoing
      .writeHead(result.status, Object.fromEntries(result.headers))
      .end(Buffer.from(await result.arrayBuffer()));
  }
  outgoing
    .writeHead(reply ? 200 : 404, { 'content-type': 'application/json', 'cache-control': 'no-store' })
    .end(JSON.stringify(reply ? reply() : { message: 'stub' }));
});

await prepareReleases();
await publish('a');
services.listen(0, '127.0.0.1');
await once(services, 'listening');
const stub = `http://127.0.0.1:${services.address().port}`;
const site = await startOrigin({
  web: current,
  supabaseUrl: stub,
  api: () => stub,
  commands: () => undefined,
  port
});

process.once('SIGTERM', async () => {
  services.closeAllConnections();
  services.close();
  await site.close();
  await rm(directory, { recursive: true, force: true });
});
