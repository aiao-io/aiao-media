import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { resolve } from 'node:path';
import test from 'node:test';
import { parse } from 'yaml';
import { auditRequirements } from '../check-requirements.mjs';

const application = resolve(import.meta.dirname, '../..');
const webRoot = resolve(application, 'apps/web');
const manifest = JSON.parse(await readFile(resolve(application, 'requirements/plans/source-import.json'), 'utf8'));

test('all imported binary design and product resources retain their original bytes', async () => {
  const resources = manifest.files.filter(file => /\.(png|webp|jpg|ico)$/.test(file.source));
  assert.ok(resources.length > 20);
  for (const file of resources) {
    const bytes = await readFile(resolve(application, file.destination));
    assert.equal(createHash('sha256').update(bytes).digest('hex'), file.sha256, file.source);
  }
});

test('all original application stories retain their independent identity and allow audited progress', async () => {
  const report = await auditRequirements(application, { namespace: 'MEDIA' });
  assert.deepEqual(report.errors, []);
  const { glob } = await import('node:fs/promises');
  const stories = [];
  for await (const path of glob('requirements/stories/*/MEDIA-US-*.md', { cwd: application })) {
    const text = await readFile(resolve(application, path), 'utf8');
    stories.push(parse(text.match(/^---\n([\s\S]*?)\n---/)[1]));
  }
  assert.equal(report.total, stories.length);
  const importedIds = new Set(manifest.stories.map(original => `MEDIA-${original.legacyId.split(':')[1]}`));
  for (const original of manifest.stories) {
    const current = stories.find(story => story.legacyId === original.legacyId);
    const retired = manifest.retiredStories.find(story => story.legacyId === original.legacyId);
    if (retired) {
      assert.equal(current, undefined);
      const decisions = await readFile(resolve(application, 'requirements/decisions.md'), 'utf8');
      assert.match(decisions, new RegExp(`### ${retired.decision}：`));
      assert.ok(retired.reason.trim());
      continue;
    }
    assert.ok(current, original.legacyId);
    assert.equal(current.id, `MEDIA-${original.legacyId.split(':')[1]}`);
    assert.ok(['Done', 'In Progress', 'In Review', 'Backlog', 'Blocked'].includes(current.status));
    assert.ok(stories.filter(story => story.legacyId === original.legacyId).length === 1);
  }
  for (const current of stories.filter(story => !importedIds.has(story.id))) {
    assert.equal(current.product, 'aiao-media');
    assert.equal(current.legacyId, undefined);
  }
});

test('private data remains app-owned while shared contracts are package-owned', async () => {
  assert.ok((await stat(resolve(webRoot, 'src/local-data'))).isDirectory());
  assert.ok((await stat(resolve(application, 'infra/supabase'))).isDirectory());
  for (const directory of [resolve(webRoot, 'src/local-data'), resolve(application, 'infra/supabase')])
    for (const config of ['project.json', 'package.json'])
      await assert.rejects(stat(resolve(directory, config)), { code: 'ENOENT' });
  await assert.rejects(stat(resolve(webRoot, 'src/contracts')), { code: 'ENOENT' });
  assert.ok((await stat(resolve(application, 'packages/api-contracts/package.json'))).isFile());
});

// Supabase 的网关账号带着 safeupdate：函数里的修改和删除没有条件就报错，数据库属主执行却正常，只在进程内的 PostgreSQL 里跑的用例发现不了
test('编号迁移里的修改和删除都写了 WHERE', async () => {
  const directory = resolve(application, 'infra/supabase/migrations');
  const { readdir } = await import('node:fs/promises');
  let checked = 0;
  for (const name of (await readdir(directory)).filter(file => file.endsWith('.sql'))) {
    const sql = (await readFile(resolve(directory, name), 'utf8'))
      .replace(/--.*$/gm, '')
      .replace(/'(?:[^']|'')*'/g, "''");
    for (const [, statement] of sql.matchAll(
      /(?:^|[;($]|\b(?:BEGIN|THEN|ELSE|LOOP|AS)\b)\s*((?:UPDATE|DELETE\s+FROM)\s+[\w."]+[^;]*)/g
    )) {
      checked++;
      assert.match(statement, /\bWHERE\b/, `${name}: ${statement}`);
    }
  }
  assert.ok(checked > 20);
});
