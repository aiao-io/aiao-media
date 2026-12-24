import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { buildOfflineWorker } from '../../apps/admin/scripts/build-offline-worker.mjs';
import { buildProductionUpgrade, productionUpgrades } from '../supabase/build-production-supabase-bundle.mjs';
import { buildTemplateSeed } from '../supabase/build-template-seed.mjs';
import { checkRequiredResources } from './check-local-first-release.mjs';

const upgrades = Object.fromEntries(
  await Promise.all(
    productionUpgrades.map(async ({ name }) => [`admin/upgrade-${name}.sql`, (await buildProductionUpgrade(name)).sql])
  )
);

async function release(t, files = {}) {
  const root = await mkdtemp(join(tmpdir(), 'aiao-media-release-check-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const all = {
    'index.html': '',
    'offline-shell.html': '',
    'offline-worker.js': '',
    'wa-sqlite/wa-sqlite-async.wasm': '',
    'admin/index.html': '',
    'admin/main-AAAAAAA1.js': '',
    'admin/new-project.sql': '',
    'admin/seed-templates.sql': buildTemplateSeed(),
    ...upgrades,
    ...files
  };
  for (const [name, content] of Object.entries(all)) {
    if (content === null) continue;
    await mkdir(dirname(join(root, name)), { recursive: true });
    await writeFile(join(root, name), content);
  }
  if (all['admin/index.html'] !== null) await buildOfflineWorker(join(root, 'admin'));
  return root;
}

test('文件齐全、SQL 与源文件一致时通过', async t => {
  await checkRequiredResources(await release(t));
});

test('没有模板种子，或种子与首批模板清单不一致时不能发布', async t => {
  const seed = 'admin/seed-templates.sql';
  await assert.rejects(checkRequiredResources(await release(t, { [seed]: null })), /Missing.*seed-templates\.sql/);
  await assert.rejects(checkRequiredResources(await release(t, { [seed]: 'SELECT 1;' })), /seed does not match/);
});

test('没有后台的离线脚本，或打包之后又改过后台的文件时不能发布', async t => {
  const missing = await release(t);
  await rm(join(missing, 'admin/offline-worker.js'));
  await assert.rejects(checkRequiredResources(missing), /Missing.*admin\/offline-worker\.js/);
  const changed = await release(t);
  await writeFile(join(changed, 'admin/main-AAAAAAA1.js'), '改过');
  await assert.rejects(checkRequiredResources(changed), /offline worker does not match/);
});

test('缺少页面、离线资源或任何一份升级 SQL 时不能发布', async t => {
  const missing = ['admin/index.html', 'offline-worker.js', 'admin/new-project.sql', Object.keys(upgrades).at(-1)];
  for (const name of missing)
    await assert.rejects(checkRequiredResources(await release(t, { [name]: null })), new RegExp(`Missing.*${name}`));
  const [first] = Object.keys(upgrades);
  await assert.rejects(checkRequiredResources(await release(t, { [first]: 'SELECT 1;' })), /does not match migration/);
});
