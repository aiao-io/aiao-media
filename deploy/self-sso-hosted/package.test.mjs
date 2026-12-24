import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import test from 'node:test';
import { buildTemplateSeed } from '../../scripts/supabase/build-template-seed.mjs';
import { packageSelfSsoHosted } from './package.mjs';

const api = ['start-node', 'start-sso-preview'].map(name => `api/scripts/${name}.mjs`);
const dist = ['server', 'sso-preview', 'sso-role'].map(name => `api/dist-node/${name}.mjs`);
const web = [
  'index.html',
  'main.js',
  'offline-worker.js',
  'admin/index.html',
  'admin/main.js',
  'admin/offline-worker.js'
];

async function build(t) {
  const root = await mkdtemp(join(tmpdir(), 'aiao-media-sso-package-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const files = {
    ...Object.fromEntries([...api, ...dist].map(name => [name, name])),
    ...Object.fromEntries(web.map(name => [`browser/${name}`, name])),
    'browser/index.html': '<script src="/app-config.js"></script>',
    'browser/app-config.js': 'globalThis.__AIAO_SUPABASE_CONFIG__ = null;\n',
    'browser/admin/new-project.sql': 'SELECT 1;'
  };
  for (const [name, content] of Object.entries(files)) {
    await mkdir(dirname(join(root, name)), { recursive: true });
    await writeFile(join(root, name), content);
  }
  return { source: join(root, 'browser'), api: join(root, 'api'), parent: join(root, 'tmp') };
}

test('直接打包就带着模板种子和两端的离线脚本，用户端目录里没有 SQL', async t => {
  const options = await build(t);
  const output = await packageSelfSsoHosted(options);
  assert.equal(output, join(options.parent, 'media-self-sso-hosted'));
  assert.equal(await readFile(join(output, 'database/seed-templates.sql'), 'utf8'), buildTemplateSeed());
  const files = (await readdir(output, { recursive: true, withFileTypes: true }))
    .filter(entry => entry.isFile())
    .map(entry => relative(output, join(entry.parentPath, entry.name)));
  assert.deepEqual(
    files.sort(),
    [
      ...api,
      ...dist,
      ...[...web, 'app-config.js'].map(name => `web/${name}`),
      'compose.business.yaml',
      'compose.yaml',
      'database/bootstrap-empty.sql',
      'database/seed-templates.sql',
      'media-sso.sql'
    ].sort()
  );
  assert.deepEqual(await readdir(options.parent), ['media-self-sso-hosted']);
});

test('重复打包整份替换；失败时保留上一份', async t => {
  const options = await build(t);
  const output = await packageSelfSsoHosted(options);
  await writeFile(join(output, 'stale.txt'), '');
  await packageSelfSsoHosted(options);
  assert.equal((await readdir(output)).includes('stale.txt'), false);
  await rm(join(options.api, 'dist-node/server.mjs'));
  await assert.rejects(packageSelfSsoHosted(options));
  assert.deepEqual(await readdir(options.parent), ['media-self-sso-hosted']);
  assert.ok((await readdir(join(output, 'database'))).includes('seed-templates.sql'));
});
