/**
 * 在 Node 里跑离线脚本用的假浏览器：缓存、站点和注册都在内存里。
 * 只模拟脚本用得到的部分，真的生命周期由 apps/web-e2e 的 admin-offline 用例在 Chromium 里核对。
 */
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { runInNewContext } from 'node:vm';
import { buildOfflineWorker } from './build-offline-worker.mjs';

export const origin = 'https://media.example.test';
const types = { css: 'text/css', html: 'text/html', js: 'text/javascript', wasm: 'application/wasm' };

/** 打一个版本：返回站点上的文件，键是地址。 */
export async function release(t, name, extra = {}) {
  const root = await mkdtemp(join(tmpdir(), 'aiao-media-admin-release-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const files = {
    'index.html': `后台 ${name}`,
    [`main-${name.repeat(8)}.js`]: `main ${name}`,
    'chunk-SAMESAME.js': '两版相同',
    ...extra
  };
  for (const [file, content] of Object.entries(files)) {
    await mkdir(dirname(join(root, file)), { recursive: true });
    await writeFile(join(root, file), content);
  }
  await buildOfflineWorker(root);
  const script = await readFile(join(root, 'offline-worker.js'), 'utf8');
  return {
    '/admin/': files['index.html'],
    ...Object.fromEntries(
      Object.entries(files)
        .filter(([file]) => file !== 'index.html')
        .map(([file, content]) => [`/admin/${file}`, content])
    ),
    '/admin/offline-worker.js': script
  };
}

function cacheStorage() {
  const stores = new Map();
  const pathOf = key => new URL(typeof key === 'string' ? key : key.url, origin).href;
  const find = (name, key) => stores.get(name)?.get(pathOf(key))?.clone();
  return {
    stores,
    async open(name) {
      if (!stores.has(name)) stores.set(name, new Map());
      const entries = stores.get(name);
      return {
        put: async (key, response) => void entries.set(pathOf(key), response),
        match: async key => find(name, key)
      };
    },
    match: async (key, options) => find(options.cacheName, key),
    has: async name => stores.has(name),
    keys: async () => [...stores.keys()],
    delete: async name => stores.delete(name)
  };
}

/** 一个设备：同一份缓存上可以先后跑几个版本的脚本。`site` 是服务器上现在有的文件，`start()` 起一个 worker。 */
export function device(site) {
  const caches = cacheStorage();
  const state = { site, online: true, status: {}, requests: [], unregistered: false, claimed: 0 };

  async function answer(input, init = {}) {
    const url = new URL(typeof input === 'string' ? input : input.url, origin);
    state.requests.push({ path: url.pathname, ...init });
    if (!state.online) throw new TypeError('Failed to fetch');
    const status = state.status[url.pathname];
    if (status)
      return new Response('出错', { status, headers: { 'content-type': state.types?.[url.pathname] ?? 'text/plain' } });
    const page = /^\/admin\/[^.]*$/.test(url.pathname) ? '/admin/' : url.pathname;
    const body = state.site[page];
    if (body === undefined) return new Response('没有', { status: 404 });
    const extension = page.endsWith('/') ? 'html' : page.split('.').at(-1);
    const type = state.types?.[page] ?? types[extension] ?? 'application/json';
    return new Response(body, { headers: { 'content-type': type } });
  }

  /** 用服务器上现在的脚本起一个 worker。 */
  function start() {
    const listeners = {};
    let update = async () => undefined;
    const registration = {
      installing: null,
      update: () => update(),
      unregister: async () => (state.unregistered = true)
    };
    const self = {
      location: new URL('/admin/offline-worker.js', origin),
      registration,
      clients: { claim: async () => void (state.claimed += 1) },
      addEventListener: (type, listener) => (listeners[type] = listener)
    };
    runInNewContext(state.site['/admin/offline-worker.js'], {
      self,
      caches,
      fetch: answer,
      crypto,
      Response,
      URL,
      Uint8Array
    });
    /** 触发一个事件，等它登记的事都做完；没有应答请求时 `response` 是 undefined。 */
    async function dispatch(type, event = {}) {
      const waiting = [];
      let response;
      listeners[type]?.({
        ...event,
        waitUntil: promise => waiting.push(promise),
        respondWith: promise => waiting.push((response = Promise.resolve(promise)))
      });
      const result = await response;
      for (let index = 0; index < waiting.length; index += 1) await waiting[index];
      return result;
    }
    return {
      /** 浏览器去取新脚本时取到 `next`，在后台装它。 */
      onUpdate(next) {
        update = async () => {
          const installing = Object.assign(new EventTarget(), { state: 'installing' });
          registration.installing = installing;
          void next.install().then(() => {
            installing.state = 'installed';
            registration.installing = null;
            installing.dispatchEvent(new Event('statechange'));
          });
        };
      },
      install: () => dispatch('install'),
      activate: () => dispatch('activate'),
      open: (path, init) =>
        dispatch('fetch', { request: { url: new URL(path, origin).href, method: 'GET', mode: 'navigate', ...init } }),
      load: (path, init) =>
        dispatch('fetch', { request: { url: new URL(path, origin).href, method: 'GET', mode: 'no-cors', ...init } }),
      /** `sender` 是发消息的页面所在的站点。 */
      async ready(paths, sender = origin) {
        let answered;
        await dispatch('message', {
          origin: sender,
          data: { type: 'cache-shell', version: 'app', urls: paths.map(path => new URL(path, origin).href) },
          ports: [{ postMessage: value => (answered = value.ok) }]
        });
        return answered;
      }
    };
  }

  return { state, caches, start };
}
