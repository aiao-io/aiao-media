import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { buildOfflineAssets } from '../../apps/web/scripts/build-offline-assets.mjs';
import { packageAdmin, requireAdminBase } from './package-admin.mjs';

const page = '<!doctype html><base href="/admin/"/><script src="main-AAAAAAA1.js" type="module"></script>';

/** 一份用户端产物和一份后台产物，按发版的顺序打包。 */
async function build(t, admin = {}) {
  const root = await mkdtemp(join(tmpdir(), 'aiao-media-package-admin-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const files = {
    'web/index.html': '<script src="/app-config.js"></script>',
    'web/main-USERAPP1.js': 'user',
    'web/app-config.js': 'globalThis.__AIAO_SUPABASE_CONFIG__ = null;\n',
    'web/admin/chunk-OLDOLD11.js': '上一次打包留下的',
    'admin/index.html': page,
    'admin/main-AAAAAAA1.js': 'admin',
    'admin/media/wa-sqlite-async-B1B1B1B1.wasm': 'wasm',
    'bundle.sql': 'SELECT 1;'
  };
  for (const [name, content] of Object.entries({ ...files, ...admin })) {
    await mkdir(dirname(join(root, name)), { recursive: true });
    await writeFile(join(root, name), content);
  }
  const web = join(root, 'web');
  const pack = () =>
    packageAdmin({ source: join(root, 'admin'), target: join(web, 'admin'), bundle: join(root, 'bundle.sql') });
  return { web, pack };
}

const manifestIn = async path => JSON.parse(/^const MANIFEST = (.+);\n/.exec(await readFile(path, 'utf8'))[1]);

test('打包后的后台带离线脚本：清单和每个文件一致，不含 SQL', async t => {
  const { web, pack } = await build(t);
  await buildOfflineAssets(web);
  await pack();
  const { assets } = await manifestIn(join(web, 'admin/offline-worker.js'));
  assert.deepEqual(
    assets.map(asset => asset.path),
    ['/admin/', '/admin/main-AAAAAAA1.js', '/admin/media/wa-sqlite-async-B1B1B1B1.wasm']
  );
  for (const { path, size, sha256 } of assets) {
    const bytes = await readFile(join(web, path.endsWith('/') ? `${path}index.html` : path));
    assert.equal(bytes.length, size, path);
    assert.equal(createHash('sha256').update(bytes).digest('hex'), sha256, path);
  }
  const packaged = await readdir(join(web, 'admin'));
  assert.ok(packaged.includes('new-project.sql') && packaged.includes('seed-templates.sql'));
  assert.equal(packaged.includes('chunk-OLDOLD11.js'), false);
});

test('两个离线脚本各管各的：用户端的清单里没有后台的文件，后台的清单都在 /admin/ 下', async t => {
  const { web, pack } = await build(t);
  await pack();
  // 工作台的浏览器验收在后台打好包之后重新生成用户端的清单，这时后台目录已经在了
  await buildOfflineAssets(web);
  const user = await manifestIn(join(web, 'offline-worker.js'));
  const admin = await manifestIn(join(web, 'admin/offline-worker.js'));
  assert.deepEqual(
    user.assets.filter(asset => asset.path.startsWith('/admin')),
    []
  );
  assert.ok(user.assets.some(asset => asset.path === '/main-USERAPP1.js'));
  assert.ok(admin.assets.every(asset => asset.path.startsWith('/admin/')));
  assert.notEqual(user.version, admin.version);
});

test('后台没按 /admin/ 构建，或有文件名字里没有哈希，都停止打包', async t => {
  assert.throws(() => requireAdminBase(page.replace('/admin/', '/')), /baseHref/);
  const { pack } = await build(t, { 'admin/sqlite-wasm/wa-sqlite-async.wasm': 'wasm' });
  await assert.rejects(pack(), /sqlite-wasm\/wa-sqlite-async\.wasm/);
});
