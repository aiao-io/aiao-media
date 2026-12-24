import assert from 'node:assert/strict';
import test from 'node:test';
import { device, release } from './offline-worker.testing.mjs';

const own = 'aiao-media-admin-shell-v1-';
/** 用户端 worker 的缓存前缀，见 apps/web/scripts/offline-worker.js。 */
const userApp = 'aiao-media-shell-v1-';

/** 装好并启用一个版本。 */
async function installed(t, name = 'A') {
  const files = await release(t, name);
  const browser = device(files);
  const worker = browser.start();
  await worker.install();
  await worker.activate();
  browser.state.requests.length = 0;
  return { ...browser, files, worker };
}

/** 服务器换成另一版，浏览器取到并装好，还没启用。 */
async function publish(t, { state, start }, name) {
  state.site = await release(t, name);
  const next = start();
  await next.install();
  return next;
}

const text = async response => (response ? response.text() : response);
const adminCaches = async caches => (await caches.keys()).filter(key => key.startsWith(own));

test('别的站点发来的消息不处理', async t => {
  const { worker } = await installed(t);
  assert.equal(await worker.ready(['/admin/main-AAAAAAAA.js'], 'https://evil.example.test'), undefined);
  assert.equal(await worker.ready(['/admin/main-AAAAAAAA.js']), true);
});

test('断网时后台的任何地址都用这一版的首页，脚本来自同一版', async t => {
  const { state, worker } = await installed(t);
  state.online = false;
  for (const path of ['/admin/', '/admin/login?redirect=%2Fusers', '/admin/entities/templates'])
    assert.equal(await text(await worker.open(path)), '后台 A', path);
  assert.equal(await text(await worker.load('/admin/main-AAAAAAAA.js')), 'main A');
});

test('联网时首页总从服务器取，不存；服务器报错原样交给页面', async t => {
  const { state, caches, worker } = await installed(t);
  state.site = { ...state.site, '/admin/': '服务器上的首页' };
  const before = [...caches.stores.values()].map(entries => entries.size);
  assert.equal(await text(await worker.open('/admin/users')), '服务器上的首页');
  state.status['/admin/users'] = 503;
  assert.equal((await worker.open('/admin/users')).status, 503);
  assert.deepEqual(
    [...caches.stores.values()].map(entries => entries.size),
    before
  );
});

test('接口、登录、别的站点、带查询的文件和 /admin/ 之外的地址都不经手，也不进缓存', async t => {
  const { state, caches, worker } = await installed(t);
  for (const path of [
    '/collaboration-api/config',
    '/api/installation',
    '/rest/v1/rpc/media_console_account',
    '/auth/v1/user',
    '/realtime/v1/websocket',
    '/',
    '/main-AAAAAAAA.js',
    '/admin/upgrade-supabase-34-35.sql',
    '/admin/offline-worker.js',
    '/admin/main-AAAAAAAA.js?v=1',
    'https://other.example.test/admin/main-AAAAAAAA.js'
  ])
    assert.equal(await worker.load(path), undefined, path);
  for (const path of ['/', '/create', '/admin', '/admin/new-project.sql'])
    assert.equal(await worker.open(path), undefined, path);
  assert.equal(await worker.open('/admin/', { method: 'POST' }), undefined);
  assert.equal(await worker.load('/admin/main-AAAAAAAA.js', { method: 'POST' }), undefined);
  assert.deepEqual(state.requests, []);
  const stored = [...caches.stores.values()].flatMap(entries => [...entries.keys()].map(url => new URL(url).pathname));
  assert.deepEqual(
    stored.filter(path => !path.startsWith('/admin/')),
    []
  );
});

test('装的时候不带登录信息，逐个核对内容；有一个对不上就整份不要', async t => {
  const files = await release(t, 'A');
  const { state, caches, start } = device(files);
  await start().install();
  assert.ok(state.requests.length >= 3);
  assert.ok(state.requests.every(request => request.credentials === 'omit' && request.redirect === 'error'));

  const broken = device({ ...files, '/admin/chunk-SAMESAME.js': '别的内容' });
  await assert.rejects(broken.start().install(), /chunk-SAMESAME\.js/);
  assert.deepEqual(await broken.caches.keys(), []);
  assert.equal((await adminCaches(caches)).length, 1);
});

test('浏览器缓存里的旧内容不算数，换成服务器上的再核对一次', async t => {
  const files = await release(t, 'A');
  const { state, caches, start } = device(files);
  const script = start();
  // 第一次取到的是浏览器缓存里的旧内容，绕过它才拿到对的
  const stale = '/admin/main-AAAAAAAA.js';
  const original = files[stale];
  state.site = new Proxy(files, {
    get: (target, path) =>
      path === stale && state.requests.at(-1).cache !== 'reload' ? '旧内容' : (target[path] ?? undefined)
  });
  await script.install();
  const [name] = await adminCaches(caches);
  assert.equal(await text(await caches.match(stale, { cacheName: name })), original);
});

test('启用时只清自己的旧版本，用户端的缓存和别的缓存都留着', async t => {
  const browser = await installed(t, 'A');
  const { state, caches } = browser;
  const others = [`${userApp}1`, 'something-else'];
  for (const name of others) await caches.open(name);
  const before = await adminCaches(caches);
  const next = await publish(t, browser, 'B');
  await next.activate();
  const after = await adminCaches(caches);
  assert.equal(after.length, 1);
  assert.notDeepEqual(after, before);
  for (const name of others) assert.ok(await caches.has(name), name);
  assert.equal(state.claimed, 2);
});

test('新版装好、旧页面还开着：旧页面继续用旧脚本，新开的页面整个是新版，断网也一样', async t => {
  const browser = await installed(t, 'A');
  const { state, worker } = browser;
  await publish(t, browser, 'B');
  for (const online of [true, false]) {
    state.online = online;
    assert.equal(await text(await worker.open('/admin/')), '后台 B');
    assert.equal(await text(await worker.load('/admin/main-BBBBBBBB.js')), 'main B');
    // 服务器上已经没有旧版的文件，旧页面要的只能来自本机
    assert.equal(await text(await worker.load('/admin/main-AAAAAAAA.js')), 'main A');
  }
});

test('新版没装完整就不用它：断网时打开的还是旧版', async t => {
  const { state, caches, worker, start } = await installed(t, 'A');
  const files = await release(t, 'B');
  state.site = { ...files, '/admin/main-BBBBBBBB.js': undefined };
  await assert.rejects(start().install(), /main-BBBBBBBB\.js/);
  assert.equal((await adminCaches(caches)).length, 1);
  state.online = false;
  assert.equal(await text(await worker.open('/admin/')), '后台 A');
  assert.equal(await text(await worker.load('/admin/main-AAAAAAAA.js')), 'main A');
});

test('新版装到一半浏览器就关了：不用那半份，下次重新装', async t => {
  const { state, caches, worker, start } = await installed(t, 'A');
  const next = await release(t, 'B');
  const { version } = JSON.parse(/^const MANIFEST = (.+);\n/.exec(next['/admin/offline-worker.js'])[1]);
  const half = await caches.open(own + version);
  await half.put('/admin/', new Response('半个后台'));
  state.online = false;
  assert.equal(await text(await worker.open('/admin/')), '后台 A');
  state.online = true;
  state.site = next;
  await start().install();
  state.online = false;
  assert.equal(await text(await worker.open('/admin/')), '后台 B');
});

test('退回旧版：断网时打开的是退回去的那一版，不是装过的最新一版', async t => {
  const browser = await installed(t, 'A');
  const { state, caches, worker, files, start } = browser;
  await publish(t, browser, 'B');
  state.site = files;
  const again = start();
  await again.install();
  state.online = false;
  assert.equal(await text(await worker.open('/admin/')), '后台 A');
  await again.activate();
  assert.equal((await adminCaches(caches)).length, 1);
  assert.equal(await text(await again.open('/admin/')), '后台 A');
});

test('同一版重装时出错，不动正在用的那一份', async t => {
  const { state, caches, worker, start } = await installed(t, 'A');
  state.site = { '/admin/offline-worker.js': state.site['/admin/offline-worker.js'] };
  await start().install();
  state.online = false;
  assert.equal(await text(await worker.open('/admin/')), '后台 A');
  assert.equal((await adminCaches(caches)).length, 1);
});

test('服务器上没有这个脚本了：联网打开一次就注销并清掉自己的缓存，之后断网不再出旧后台', async t => {
  const gone = [
    ['文件没了', state => delete state.site['/admin/offline-worker.js']],
    [
      '410，类型仍是脚本',
      state => {
        state.status['/admin/offline-worker.js'] = 410;
        state.types = { '/admin/offline-worker.js': 'text/javascript' };
      }
    ],
    ['联合部署的入口对不存在的文件回首页', state => (state.types = { '/admin/offline-worker.js': 'text/html' })]
  ];
  for (const [reason, remove] of gone) {
    const { state, caches, worker } = await installed(t, 'A');
    await caches.open(`${userApp}1`);
    state.site = { ...state.site, '/admin/': '说明页' };
    remove(state);
    assert.equal(await text(await worker.open('/admin/')), '说明页', reason);
    assert.equal(state.unregistered, true, reason);
    assert.deepEqual(await caches.keys(), [`${userApp}1`], reason);
    state.online = false;
    await assert.rejects(worker.open('/admin/'), TypeError, reason);
  }
});

test('脚本只是一时取不到时不注销：服务器报错、要登录、跳转或断线', async t => {
  for (const status of [302, 401, 403, 429, 500, 502, 503]) {
    const { state, worker } = await installed(t, 'A');
    state.status['/admin/offline-worker.js'] = status;
    await worker.open('/admin/');
    assert.equal(state.unregistered, false, String(status));
  }
  const { state, worker } = await installed(t, 'A');
  state.online = false;
  await worker.open('/admin/');
  assert.equal(state.unregistered, false);
});

test('页面问能不能离线用：页面的脚本都在本机才答能，用户端和接口的地址不算', async t => {
  const { state, worker } = await installed(t, 'A');
  const page = ['/admin/main-AAAAAAAA.js', '/admin/chunk-SAMESAME.js', '/api/installation', '/main-USERAPP1.js'];
  assert.equal(await worker.ready(page), true);
  assert.equal(await worker.ready([...page, '/admin/chunk-UNKNOWN1.js']), false);
  state.online = false;
  assert.equal(await worker.ready(page), true);
});

test('页面比脚本新：先去取新版，等它装完再答', async t => {
  const { state, worker, start } = await installed(t, 'A');
  state.site = await release(t, 'B');
  const next = start();
  worker.onUpdate(next);
  assert.equal(await worker.ready(['/admin/main-BBBBBBBB.js']), true);
  state.online = false;
  assert.equal(await text(await worker.open('/admin/')), '后台 B');
});

test('缓存被浏览器清掉之后，页面再问时补装一次', async t => {
  const { state, caches, worker } = await installed(t, 'A');
  for (const name of await caches.keys()) await caches.delete(name);
  assert.equal(await worker.ready(['/admin/main-AAAAAAAA.js']), true);
  state.online = false;
  assert.equal(await text(await worker.open('/admin/')), '后台 A');
});
