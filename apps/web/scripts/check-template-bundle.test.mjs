import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { starterTemplates } from '../../../packages/api-contracts/src/starter-templates.ts';
import { buildTemplateSeed } from '../../../scripts/supabase/build-template-seed.mjs';
import { checkTemplateBundle } from './check-template-bundle.mjs';

async function release(t, files = {}) {
  const root = await mkdtemp(join(tmpdir(), 'aiao-media-template-bundle-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const all = {
    'index.html': '<!doctype html><title>Aiao</title>',
    'main.js': 'console.log("发现灵感")',
    'prompt-runtime/editor.js': '',
    'offline-worker.js': `const MANIFEST=${JSON.stringify(starterTemplates.map(template => template.image))}`,
    'admin/seed-templates.sql': buildTemplateSeed(),
    'admin/main.js': starterTemplates[0].title,
    ...files
  };
  for (const [name, content] of Object.entries(all)) {
    if (content === null) continue;
    await mkdir(dirname(join(root, name)), { recursive: true });
    await writeFile(join(root, name), content);
  }
  return root;
}
const escaped = text => text.replace(/[^\x20-\x7e]/g, char => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`);

test('用户端产物只引用封面路径，管理端目录带着种子 SQL', async t => {
  await checkTemplateBundle(await release(t));
});

test('标题或正文打进用户端脚本时失败，转义过的中文也认得出', async t => {
  const [first, , , , , , , last] = starterTemplates;
  for (const content of [first.title, last.prompt, escaped(first.title).toUpperCase().replaceAll('\\U', '\\u')])
    await assert.rejects(checkTemplateBundle(await release(t, { 'chunk-a.js': `x("${content}")` })), /chunk-a\.js/);
});

test('旧的模板运行时还在、种子缺失或与清单不一致时失败', async t => {
  await assert.rejects(checkTemplateBundle(await release(t, { 'prompt-runtime/catalog.js': '' })), /catalog\.js/);
  await assert.rejects(checkTemplateBundle(await release(t, { 'admin/seed-templates.sql': null })), /seed-templates/);
  await assert.rejects(checkTemplateBundle(await release(t, { 'admin/seed-templates.sql': 'SELECT 1;' })), /不一致/);
});
