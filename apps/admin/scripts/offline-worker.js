/* global MANIFEST */
// 后台的离线外壳，只管 /admin/。清单由 build-offline-worker.mjs 写在这个文件最前面。
// 用户端的那一个在站点根（apps/web/scripts/offline-worker.js），两边的缓存靠前缀分开，互不清理。
const scope = '/admin/';
const prefix = 'aiao-media-admin-shell-v1-';
const cacheName = prefix + MANIFEST.version;
/** 写在一版缓存里的最后一条，有它才算装完整。内容是装的先后，断网时用最后装的那一版。 */
const receipt = `${scope}offline-release`;
/** 名字里带内容哈希的构建文件，和 Caddyfile 的 `@hashed` 一致：名字相同内容就相同，不会混进另一版的脚本。 */
const hashed = /-[A-Za-z0-9_-]{8}\.[a-z0-9]+$/;

const ownCaches = async () => (await caches.keys()).filter(key => key.startsWith(prefix));

/** 装完整的各版，最后装的在前。 */
async function releases() {
  const found = [];
  for (const name of await ownCaches()) {
    const done = await caches.match(receipt, { cacheName: name });
    if (done) found.push({ name, order: (await done.json()).order });
  }
  return found.sort((a, b) => b.order - a.order);
}

async function stored(path) {
  for (const { name } of await releases()) {
    const response = await caches.match(path, { cacheName: name });
    if (response) return response;
  }
  return undefined;
}

/** 取一个构建文件并核对内容，对不上时返回 null。静态文件不带登录信息。 */
async function verified(asset, cache) {
  const response = await fetch(asset.path, { credentials: 'omit', cache, redirect: 'error' });
  if (!response.ok) return null;
  const bytes = await response.clone().arrayBuffer();
  const digest = [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))]
    .map(byte => byte.toString(16).padStart(2, '0'))
    .join('');
  return bytes.byteLength === asset.size && digest === asset.sha256 ? response : null;
}

async function install() {
  const others = (await releases()).filter(release => release.name !== cacheName);
  const complete = await caches.match(receipt, { cacheName });
  const cache = await caches.open(cacheName);
  if (!complete)
    try {
      for (const asset of MANIFEST.assets) {
        // 页面刚下载过的文件从浏览器缓存里拿，内容不对再绕过它取一次
        const response = (await verified(asset, 'default')) ?? (await verified(asset, 'reload'));
        if (!response) throw new Error(`后台文件和这一版对不上：${asset.path}`);
        await cache.put(asset.path, response);
      }
    } catch (error) {
      await caches.delete(cacheName);
      throw error;
    }
  await cache.put(receipt, new Response(JSON.stringify({ order: (others[0]?.order ?? 0) + 1 })));
}

/**
 * 部署上没有后台了，或者退回了没有离线功能的版本：脚本没了浏览器不会自己注销，会一直留着旧后台，所以自己查。
 * 只认「确实没有」；报错、要登录和跳转都可能是一时的。联合部署的入口对不存在的文件回首页，所以还要看类型。
 */
async function leaveWhenRemoved() {
  const script = await fetch(self.location.href, {
    credentials: 'omit',
    cache: 'no-store',
    redirect: 'manual'
  }).catch(() => null);
  if (!script) return;
  const isScript = /javascript/.test(script.headers.get('content-type') ?? '');
  if (script.status !== 404 && script.status !== 410 && (!script.ok || isScript)) return;
  await self.registration.unregister();
  for (const name of await ownCaches()) await caches.delete(name);
}

/** 联网时页面总从服务器取，不存；只有连不上才用本机的，服务器的报错原样交给页面。 */
async function openPage(event) {
  try {
    const response = await fetch(event.request);
    event.waitUntil(leaveWhenRemoved());
    return response;
  } catch (error) {
    const shell = await stored(scope);
    if (shell) return shell;
    throw error;
  }
}

/** 旧页面开着时已经发布了新版，旧脚本服务器上没有了，要从本机拿；新开的页面要的新脚本也可能只在新版的缓存里。 */
const loadFile = async (request, path) =>
  (await caches.match(path, { cacheName })) ?? (await stored(path)) ?? fetch(request);

async function covers(urls) {
  const paths = urls
    .map(url => new URL(url))
    .filter(url => url.origin === self.location.origin && url.pathname.startsWith(scope) && hashed.test(url.pathname))
    .map(url => url.pathname);
  for (const path of [scope, ...paths]) if (!(await stored(path))) return false;
  return true;
}

const settled = worker =>
  new Promise(resolve => {
    const check = () => worker.state !== 'installing' && resolve();
    worker.addEventListener('statechange', check);
    check();
  });

/** 协作包问「这个页面断网后还能不能打开」。页面可能是刚发布的新版，浏览器还没来取新脚本；缓存也可能被清掉过。 */
async function ready(urls) {
  if (await covers(urls)) return true;
  await self.registration.update();
  const { installing } = self.registration;
  if (installing) await settled(installing);
  else if (!(await caches.match(receipt, { cacheName }))) await install();
  return covers(urls);
}

// 不 skipWaiting：开着的页面用的还是它那一版，等它们都关掉再换
self.addEventListener('install', event => event.waitUntil(install()));

self.addEventListener('activate', event =>
  event.waitUntil(
    (async () => {
      for (const name of await ownCaches()) if (name !== cacheName) await caches.delete(name);
      await self.clients.claim();
    })()
  )
);

self.addEventListener('fetch', event => {
  const { request } = event;
  const url = new URL(request.url);
  if (request.method !== 'GET' || url.origin !== self.location.origin || !url.pathname.startsWith(scope)) return;
  if (request.mode === 'navigate') {
    // 后台页面的地址都没有扩展名，SQL 下载有
    if (!url.pathname.includes('.')) event.respondWith(openPage(event));
  } else if (!url.search && hashed.test(url.pathname)) event.respondWith(loadFile(request, url.pathname));
});

self.addEventListener('message', event => {
  if (event.origin !== self.location.origin || event.data?.type !== 'cache-shell') return;
  const [port] = event.ports;
  event.waitUntil(
    ready(event.data.urls).then(
      ok => port.postMessage({ ok }),
      () => port.postMessage({ ok: false })
    )
  );
});
