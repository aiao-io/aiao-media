import assert from 'node:assert/strict';
import { cp, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import test from 'node:test';
import worker from '../../apps/api/src/local-first-worker.ts';
import { productionUpgrades } from '../supabase/build-production-supabase-bundle.mjs';
import { prepareCloudflareDeployment, stageCloudflareAssets } from './cloudflare-assets.mjs';

const upgrades = productionUpgrades.map(({ name }) => `admin/upgrade-${name}.sql`);
const downloads = ['admin/new-project.sql', 'admin/seed-templates.sql', ...upgrades];
const web = [
  'index.html',
  'main-ABC.js',
  '_headers',
  'offline-worker.js',
  'admin-help.js',
  'wa-sqlite/wa-sqlite-async.wasm'
];

async function release(t, omit) {
  const root = await mkdtemp(join(tmpdir(), 'aiao-media-cloudflare-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = join(root, 'browser');
  const files = [
    ...web,
    ...downloads,
    'admin/index.html',
    'admin/main-XYZ.js',
    'admin/offline-worker.js',
    'admin/media/wa-sqlite-async-B1B1B1B1.wasm'
  ];
  for (const name of files) {
    if (name === omit) continue;
    await mkdir(dirname(join(source, name)), { recursive: true });
    await writeFile(join(source, name), `内容：${name}`);
  }
  return { source, target: join(root, 'staged') };
}

const without = (value, key) => Object.fromEntries(Object.entries(value).filter(([name]) => name !== key));

/** 目录里每个文件的内容。 */
async function contents(root) {
  const files = (await readdir(root, { recursive: true, withFileTypes: true })).filter(entry => entry.isFile());
  const paths = files.map(entry => join(entry.parentPath, entry.name)).sort();
  return Object.fromEntries(
    await Promise.all(paths.map(async path => [relative(root, path), await readFile(path, 'utf8')]))
  );
}

test('上传的那一份只换掉管理端：用户端和 SQL 下载不变，原产物不动', async t => {
  const { source, target } = await release(t);
  const before = await contents(source);
  await stageCloudflareAssets({ source, target });
  assert.deepEqual(await contents(source), before);

  const staged = await contents(target);
  assert.deepEqual(Object.keys(staged), [...web, ...downloads, 'admin/index.html'].sort());
  for (const name of [...web, ...downloads]) assert.equal(staged[name], before[name], name);
});

test('重复发布时清掉上一次留下的文件', async t => {
  const { source, target } = await release(t);
  await mkdir(join(target, 'admin'), { recursive: true });
  await writeFile(join(target, 'admin/old.js'), '');
  await stageCloudflareAssets({ source, target });
  assert.equal('admin/old.js' in (await contents(target)), false);
});

test('缺少升级 SQL 或种子时停止发布', async t => {
  for (const omit of [upgrades.at(-1), 'admin/seed-templates.sql', 'index.html']) {
    const { source, target } = await release(t, omit);
    await assert.rejects(stageCloudflareAssets({ source, target }));
  }
});

test('发布后每个后台地址都是说明页，写明不能新装；升级 SQL 能下载，用户端照常', async t => {
  const { source, target } = await release(t);
  await stageCloudflareAssets({ source, target });
  const files = await contents(target);
  // 与 wrangler.json 一致：找不到的地址回用户端首页
  const env = {
    ASSETS: {
      fetch: async request => {
        const name = new URL(request.url).pathname.slice(1);
        return new Response(files[name] ?? files['index.html']);
      }
    }
  };
  const open = async path => (await worker.fetch(new Request(`https://media.example.test${path}`), env)).text();

  for (const path of ['/admin/', '/admin/login', '/admin/users', '/admin/t/team/r/templates']) {
    const page = await open(path);
    assert.match(page, /这里暂时没有管理端/, path);
    assert.match(page, /不能新装/, path);
    assert.doesNotMatch(page, /<script/, path);
  }
  const links = [...(await open('/admin/')).matchAll(/href="(\/admin\/[^"]+)"/g)].map(match => match[1]);
  assert.deepEqual(
    links,
    [...upgrades, 'admin/seed-templates.sql'].map(name => `/${name}`)
  );
  for (const link of links) assert.equal(await open(link), `内容：${link.slice(1)}`);
  assert.equal(await open('/'), '内容：index.html');
  assert.equal(await open('/create'), '内容：index.html');
});

test('管理端的离线脚本不上传，要它时得到的是网页：以前装过它的浏览器据此注销，不再打开旧管理端', async t => {
  const { source, target } = await release(t);
  await stageCloudflareAssets({ source, target });
  const files = await contents(target);
  const env = {
    ASSETS: {
      fetch: async request => {
        const name = new URL(request.url).pathname.slice(1);
        const found = files[name];
        const type = found && name.endsWith('.js') ? 'text/javascript' : 'text/html';
        return new Response(found ?? files['index.html'], { headers: { 'content-type': type } });
      }
    }
  };
  const type = async path =>
    (await worker.fetch(new Request(`https://media.example.test${path}`), env)).headers.get('content-type');
  assert.equal(await type('/admin/offline-worker.js'), 'text/html');
  assert.equal(await type('/offline-worker.js'), 'text/javascript');
});

test('发布配置上传的是换过管理端的那一份，其余设置与 wrangler.json 相同', async t => {
  const { source } = await release(t);
  const webRoot = join(dirname(source), 'web');
  await mkdir(join(webRoot, 'dist'), { recursive: true });
  await cp(source, join(webRoot, 'dist/browser'), { recursive: true });
  const { file, assets } = await prepareCloudflareDeployment(webRoot);
  const { main, ...config } = JSON.parse(await readFile(file, 'utf8'));
  const origin = JSON.parse(await readFile(new URL('../../apps/api/wrangler.json', import.meta.url), 'utf8'));
  assert.equal(assets, join(webRoot, 'tmp/local-first/browser'));
  assert.deepEqual(config, { ...without(origin, 'main'), assets: { ...origin.assets, directory: assets } });
  assert.match(main, /apps\/api\/src\/local-first-worker\.ts$/);
  assert.match(await readFile(join(assets, 'admin/index.html'), 'utf8'), /这里暂时没有管理端/);
  assert.equal(await readFile(join(webRoot, 'dist/browser/admin/index.html'), 'utf8'), '内容：admin/index.html');
});
