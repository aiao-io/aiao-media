import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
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

test('缺少页面、离线资源或任何一份升级 SQL 时不能发布', async t => {
  const missing = ['admin/index.html', 'offline-worker.js', 'admin/new-project.sql', Object.keys(upgrades).at(-1)];
  for (const name of missing)
    await assert.rejects(checkRequiredResources(await release(t, { [name]: null })), new RegExp(`Missing.*${name}`));
  const [first] = Object.keys(upgrades);
  await assert.rejects(checkRequiredResources(await release(t, { [first]: 'SELECT 1;' })), /does not match migration/);
});
