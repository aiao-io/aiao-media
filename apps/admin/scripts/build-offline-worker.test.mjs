import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { buildOfflineWorker } from './build-offline-worker.mjs';

const files = {
  'index.html': '<script src="main-AAAAAAA1.js"></script>',
  'favicon.ico': 'icon',
  'main-AAAAAAA1.js': 'main',
  'chunk-Cp1mOQK-.js': 'chunk',
  'styles-NZZEOT4X.css': 'style',
  'media/wa-sqlite-async-B1B1B1B1.wasm': 'wasm'
};

async function output(t, extra = {}) {
  const root = await mkdtemp(join(tmpdir(), 'aiao-media-admin-worker-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const [name, content] of Object.entries({ ...files, ...extra })) {
    await mkdir(dirname(join(root, name)), { recursive: true });
    await writeFile(join(root, name), content);
  }
  return root;
}

const manifestIn = async root =>
  JSON.parse(/^const MANIFEST = (.+);\n/.exec(await readFile(join(root, 'offline-worker.js'), 'utf8'))[1]);

test('清单里是首页和名字带哈希的文件，每个都记下大小和摘要；首页用它的访问地址，SQL 不算', async t => {
  const root = await output(t, { 'new-project.sql': '', 'upgrade-supabase-first-admin-rx.sql': '' });
  await buildOfflineWorker(root);
  const { assets } = await manifestIn(root);
  assert.deepEqual(
    assets.map(asset => asset.path),
    [
      '/admin/',
      '/admin/chunk-Cp1mOQK-.js',
      '/admin/main-AAAAAAA1.js',
      '/admin/media/wa-sqlite-async-B1B1B1B1.wasm',
      '/admin/styles-NZZEOT4X.css'
    ]
  );
  const main = assets.find(asset => asset.path === '/admin/main-AAAAAAA1.js');
  assert.deepEqual(main, {
    path: '/admin/main-AAAAAAA1.js',
    size: 4,
    sha256: createHash('sha256').update('main').digest('hex')
  });
});

test('内容不变版本不变，重复生成结果相同；任何一个文件变了版本就变', async t => {
  const root = await output(t);
  const { version } = await buildOfflineWorker(root);
  const script = await readFile(join(root, 'offline-worker.js'), 'utf8');
  assert.equal((await buildOfflineWorker(root)).version, version);
  assert.equal(await readFile(join(root, 'offline-worker.js'), 'utf8'), script);
  await writeFile(join(root, 'index.html'), '<script src="main-AAAAAAA2.js"></script>');
  assert.notEqual((await buildOfflineWorker(root)).version, version);
});

test('有文件名字里没有哈希就停止打包：换版以后旧页面会拿到新内容', async t => {
  for (const name of ['sqlite-wasm/wa-sqlite-async.wasm', 'vendor.js', 'theme.css'])
    await assert.rejects(
      output(t, { [name]: '' }).then(buildOfflineWorker),
      new RegExp(name.replace('.', '\\.')),
      name
    );
});

test('没有首页时停止打包', async t => {
  const root = await output(t);
  await rm(join(root, 'index.html'));
  await assert.rejects(buildOfflineWorker(root), /index\.html/);
});
