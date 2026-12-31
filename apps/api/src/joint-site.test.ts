import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mediaOrigin } from './joint-fixtures.ts';
import { serveSite } from './joint-site.ts';

const files: Record<string, string> = {
  '/index.html': '用户端首页',
  '/main-ABCDEFGH.js': '用户端脚本',
  '/admin/index.html': '管理端首页',
  '/admin/main-ABCDEFGH.js': '管理端脚本',
  '/admin/media/wa-sqlite-async-B1B1B1B1.wasm': '管理端 WASM',
  '/admin/offline-worker.js': '管理端离线脚本'
};
const assets = {
  fetch: async (input: RequestInfo | URL) => {
    const file = files[new URL(new Request(input).url).pathname];
    return file === undefined ?
        new Response(null, { status: 404 })
      : new Response(file, { headers: { 'cache-control': 'public, max-age=0', 'x-from-headers-file': '1' } });
  }
};
const open = async (path: string) => {
  const response = await serveSite(new Request(`${mediaOrigin}${path}`), assets);
  return {
    status: response.status,
    body: await response.text(),
    cache: response.headers.get('cache-control'),
    location: response.headers.get('location'),
    rules: response.headers.get('x-from-headers-file')
  };
};

test('管理端是真的：页面地址都回它的首页，不缓存；带哈希的文件一直缓存', async () => {
  for (const path of ['/admin/', '/admin/login', '/admin/t/team/r/templates', '/admin/auth/callback?code=x']) {
    const page = await open(path);
    assert.deepEqual([page.status, page.body, page.cache, page.rules], [200, '管理端首页', 'no-store', '1'], path);
  }
  for (const path of ['/admin/main-ABCDEFGH.js', '/admin/media/wa-sqlite-async-B1B1B1B1.wasm'])
    assert.equal((await open(path)).cache, 'public, max-age=31536000, immutable', path);
  assert.deepEqual(await open('/admin'), {
    status: 308,
    body: '',
    cache: null,
    location: `${mediaOrigin}/admin/`,
    rules: null
  });
});

test('换版以后来要旧脚本回 404，不给首页；没有哈希的脚本不缓存', async () => {
  for (const path of ['/admin/main-OLDOLDOL.js', '/admin/old.css', '/admin/media/gone-AAAAAAAA.wasm']) {
    const file = await open(path);
    assert.deepEqual([file.status, file.cache], [404, 'no-store'], path);
  }
  const worker = await open('/admin/offline-worker.js');
  assert.deepEqual([worker.status, worker.cache], [200, 'no-store']);
});

test('用户端页面都回首页；登录回调不缓存', async () => {
  for (const path of ['/', '/create', '/images', '/providers']) {
    const page = await open(path);
    assert.deepEqual([page.status, page.body, page.rules], [200, '用户端首页', '1'], path);
  }
  const callback = await open('/auth/callback?code=x');
  assert.deepEqual([callback.body, callback.cache], ['用户端首页', 'no-store']);
  assert.equal((await open('/main-ABCDEFGH.js')).body, '用户端脚本');
});
