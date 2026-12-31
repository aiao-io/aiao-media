import assert from 'node:assert/strict';
import { access, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import test from 'node:test';
import { buildJointUpgrade } from '../../scripts/supabase/build-production-supabase-bundle.mjs';
import { buildTemplateSeed } from '../../scripts/supabase/build-template-seed.mjs';
import { packageSelfSsoHosted } from './package.mjs';

const api = ['start-node', 'start-sso-preview'].map(name => `api/scripts/${name}.mjs`);
const dist = ['server', 'sso-preview', 'sso-role'].map(name => `api/dist-node/${name}.mjs`);
const install = ['workbench.mjs', 'collaboration-schema.json', 'sql/workbench/name-guard.sql'];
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
    ...Object.fromEntries(['server.mjs', ...install].map(name => [`workbench-dist/${name}`, name])),
    'browser/index.html': '<script src="/app-config.js"></script>',
    'browser/app-config.js': 'globalThis.__AIAO_SUPABASE_CONFIG__ = null;\n',
    'browser/admin/new-project.sql': 'SELECT 1;'
  };
  for (const [name, content] of Object.entries(files)) {
    await mkdir(dirname(join(root, name)), { recursive: true });
    await writeFile(join(root, name), content);
  }
  return {
    source: join(root, 'browser'),
    api: join(root, 'api'),
    workbench: join(root, 'workbench-dist'),
    parent: join(root, 'tmp')
  };
}

test('直接打包就带着升级文件、模板种子、工作台和两端的离线脚本，用户端目录里没有 SQL', async t => {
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
      // 长期运行的目录里只有命令服务，要数据库属主权限的命令另放
      'workbench/server.mjs',
      ...install.map(name => `workbench-install/${name}`),
      'compose.business.yaml',
      'compose.yaml',
      'database/bootstrap-empty.sql',
      'database/seed-templates.sql',
      'database/upgrade.sql',
      'ingress/identity.caddy',
      'ingress/site.caddy',
      'ingress/sso.json',
      'media-sso.sql',
      'release.json'
    ].sort()
  );
  const { files: listed, ...release } = JSON.parse(await readFile(join(output, 'release.json'), 'utf8'));
  assert.deepEqual(release, { format: 1, app: 'media', version: 'v0.0.0', commit: '0'.repeat(40), assets: ['web'] });
  assert.deepEqual(Object.keys(listed), files.filter(name => name !== 'release.json').sort());
  assert.deepEqual(await readdir(options.parent), ['media-self-sso-hosted']);
});

test('升级文件先查名字，最后才是 media-sso.sql，中间是全部迁移', async t => {
  const output = await packageSelfSsoHosted(await build(t));
  const upgrade = await readFile(join(output, 'database/upgrade.sql'), 'utf8');
  assert.equal(upgrade, (await buildJointUpgrade()).sql);
  const sources = [...upgrade.matchAll(/^-- BEGIN SOURCE (.+)$/gm)].map(match => match[1]);
  assert.ok(sources.length > 10);
  assert.equal(sources[0], 'infra/supabase/workbench/name-guard.sql');
  assert.equal(sources.at(-1), 'deploy/self-sso-hosted/media-sso.sql');
});

test('Cloudflare 联合部署的手册让人执行的文件都在发布包里，建库、授权和升级都写到了', async t => {
  const output = await packageSelfSsoHosted(await build(t));
  const manual = await readFile(new URL('../cloudflare/joint.md', import.meta.url), 'utf8');
  const named = new Set(
    manual.match(/(?<![\w/])(?:media-sso\.sql|database\/[\w-]+\.sql|api\/dist-node\/[\w-]+\.mjs)/g)
  );
  assert.deepEqual([...named].sort(), [
    'api/dist-node/sso-role.mjs',
    'database/bootstrap-empty.sql',
    'database/upgrade.sql',
    'media-sso.sql'
  ]);
  for (const name of named) await access(join(output, name));
});

test('重复打包整份替换；失败时保留上一份', async t => {
  const options = await build(t);
  const output = await packageSelfSsoHosted(options);
  await writeFile(join(output, 'stale.txt'), '');
  await packageSelfSsoHosted(options);
  assert.equal((await readdir(output)).includes('stale.txt'), false);
  // 哪一部分没构建都不出包，工作台也一样
  for (const missing of [join(options.api, 'dist-node/server.mjs'), join(options.workbench, 'server.mjs')]) {
    const content = await readFile(missing);
    await rm(missing);
    await assert.rejects(packageSelfSsoHosted(options), { code: 'ENOENT' });
    await writeFile(missing, content);
    assert.deepEqual(await readdir(options.parent), ['media-self-sso-hosted']);
    assert.ok((await readdir(join(output, 'database'))).includes('seed-templates.sql'));
  }
});
