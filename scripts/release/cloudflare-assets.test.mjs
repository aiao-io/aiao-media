import assert from 'node:assert/strict';
import { cp, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import test from 'node:test';
import joint from '../../apps/api/src/joint-worker.ts';
import worker from '../../apps/api/src/local-first-worker.ts';
import { mediaDeployment, mediaIngress } from '../../deploy/self-sso-hosted/config.mjs';
import { productionUpgrades } from '../supabase/build-production-supabase-bundle.mjs';
import {
  adminNotice,
  jointProblems,
  prepareCloudflareDeployment,
  prepareJointDeployment,
  stageCloudflareAssets,
  stageJointAssets
} from './cloudflare-assets.mjs';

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

test('说明页写明 40 → 41 和别的升级不一样：读写会停、要用 psql、从 29 起要连着做完；链接指到手册的那一节', async () => {
  const page = adminNotice();
  for (const note of [/40 → 41 从执行到提交，网站的读写都停着/, /用 <code>psql<\/code>/, /29 → 30 起要连着做到 41/])
    assert.match(page, note);
  const link = /href="https:\/\/github\.com\/aiao-io\/aiao-media\/blob\/main\/([^"#]+)#([^"]+)"/;
  const [, path, anchor] = link.exec(page);
  const manual = await readFile(new URL(`../../${path}`, import.meta.url), 'utf8');
  // GitHub 给标题的锚点：去掉标点，空格换成连字符
  const anchors = [...manual.matchAll(/^#+ (.+)$/gm)].map(([, title]) =>
    title
      .toLowerCase()
      .replace(/[^\p{L}\p{N}_ -]/gu, '')
      .replaceAll(' ', '-')
  );
  assert.ok(anchors.includes(anchor), anchor);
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

const jointEnv = {
  MEDIA_PUBLIC_ORIGIN: 'https://media.example.test',
  AUTH_PUBLIC_ORIGIN: 'https://login.example.test',
  PLATFORM_API_PUBLIC_ORIGIN: 'https://api.example.test',
  IDENTITY_PUBLIC_ORIGIN: 'https://id.example.test',
  MEDIA_PLATFORM_APP_ID: 'media-fixture',
  MEDIA_OAUTH_CLIENT_ID: '00000000-0000-4000-8000-000000000010',
  SUPABASE_PUBLISHABLE_KEY: 'sb_publishable_fixture',
  MEDIA_HYPERDRIVE_ID: 'a'.repeat(32)
};
const wranglerConfig = async () =>
  JSON.parse(await readFile(new URL('../../apps/api/wrangler.json', import.meta.url), 'utf8'));

test('联合部署上传真的管理端，不公开 SQL；原产物不动', async t => {
  const { source, target } = await release(t);
  const before = await contents(source);
  await stageJointAssets({ source, target, browser: mediaDeployment(jointEnv).browser });
  assert.deepEqual(await contents(source), before);
  const staged = await contents(target);
  const expected = Object.keys(before).filter(name => !name.endsWith('.sql'));
  assert.deepEqual(Object.keys(staged), expected);
  for (const name of expected.filter(name => name !== '_headers')) assert.equal(staged[name], before[name], name);
});

test('联合部署的安全响应头和自托管入口逐条相同', async t => {
  const { source, target } = await release(t);
  const deployment = mediaDeployment(jointEnv);
  await stageJointAssets({ source, target, browser: deployment.browser });
  const [site, ...cached] = (await readFile(join(target, '_headers'), 'utf8')).trim().split(/\n(?=\/)/);
  const caddy = mediaIngress(deployment, {
    MEDIA_API_PORT: '19124',
    MEDIA_STATIC_ROOT: '/srv/media/web',
    MEDIA_SSO_BUSINESS: '1',
    MEDIA_WORKBENCH_PORT: '19125',
    IDENTITY_GATEWAY_PORT: '18329'
  });
  const block = /\theader \{\n([\s\S]*?)\n\t\}/.exec(caddy)[1];
  const rules = [...block.matchAll(/^\t\t([\w-]+) (?:"([^"]+)"|(\S+))$/gm)].map(match => [
    match[1],
    match[2] ?? match[3]
  ]);
  assert.equal(rules.length, 3);
  assert.equal(site, ['/*', ...rules.map(([name, value]) => `  ${name}: ${value}`)].join('\n'));
  assert.match(
    site,
    /connect-src 'self' https:\/\/id\.example\.test https:\/\/api\.example\.test wss:\/\/id\.example\.test;/
  );
  // 入口里不缓存、每次都要核对的那几个文件
  const offline = /@offline path (.+)/.exec(caddy)[1].split(' ');
  assert.deepEqual(
    cached,
    offline.map(path => `${path}\n  Cache-Control: no-cache`)
  );
});

test('联合部署的发布配置只有它自己：现有站点的名字、域名和绑定都不在里面', async t => {
  const { source } = await release(t);
  const webRoot = join(dirname(source), 'web');
  await mkdir(join(webRoot, 'dist'), { recursive: true });
  await cp(source, join(webRoot, 'dist/browser'), { recursive: true });
  const { file, assets } = await prepareJointDeployment({ env: jointEnv, webRoot });
  const config = JSON.parse(await readFile(file, 'utf8'));
  const origin = await wranglerConfig();
  assert.equal(config.name, 'aiao-media-joint');
  assert.notEqual(config.name, origin.name);
  assert.equal('env' in config, false);
  assert.deepEqual(config.routes, [{ pattern: 'media.example.test', custom_domain: true }]);
  assert.deepEqual([config.workers_dev, config.preview_urls], [false, false]);
  assert.deepEqual(config.hyperdrive, [{ binding: 'HYPERDRIVE', id: jointEnv.MEDIA_HYPERDRIVE_ID }]);
  assert.deepEqual(config.vars, { MEDIA_SSO_SETTINGS: mediaDeployment(jointEnv).browser });
  assert.equal(config.compatibility_date, origin.compatibility_date);
  assert.equal(config.assets.directory, assets);
  assert.match(config.main, /^\/.*apps\/api\/src\/joint-worker\.ts$/);
  const { service } = config.containers[0].images;
  assert.match(service.dockerfile, /^\/.*apps\/workbench\/Dockerfile$/);
  assert.match(service.build_context, /^\/.*apps\/workbench\/dist$/);
  assert.equal(await readFile(join(assets, 'admin/index.html'), 'utf8'), '内容：admin/index.html');
  const buckets = value => value.r2_buckets.map(bucket => bucket.bucket_name);
  for (const bucket of buckets(config)) assert.ok(!buckets(origin).includes(bucket), bucket);
});

test('没给变量时演练用仓库里的示例值；正式发布缺变量、Hyperdrive 是占位、占用现有域名都拒绝', async t => {
  const { source } = await release(t);
  const webRoot = join(dirname(source), 'web');
  await mkdir(join(webRoot, 'dist'), { recursive: true });
  await cp(source, join(webRoot, 'dist/browser'), { recursive: true });
  const { file } = await prepareJointDeployment({ env: {}, webRoot, dryRun: true });
  const example = (await wranglerConfig()).env.joint;
  const config = JSON.parse(await readFile(file, 'utf8'));
  assert.deepEqual(config.vars, example.vars);
  assert.deepEqual(config.hyperdrive, example.hyperdrive);
  await assert.rejects(prepareJointDeployment({ env: {}, webRoot }), /MEDIA_PUBLIC_ORIGIN/);

  const ready = { ...jointEnv, CLOUDFLARE_API_TOKEN: 't', CLOUDFLARE_ACCOUNT_ID: 'a' };
  assert.deepEqual(await jointProblems({ env: ready }), []);
  const live = `https://${(await wranglerConfig()).routes[0].pattern}`;
  for (const [change, message] of [
    [{ CLOUDFLARE_API_TOKEN: '' }, /CLOUDFLARE_API_TOKEN/],
    [{ MEDIA_HYPERDRIVE_ID: undefined }, /MEDIA_HYPERDRIVE_ID/],
    [{ MEDIA_HYPERDRIVE_ID: '0'.repeat(32) }, /MEDIA_HYPERDRIVE_ID/],
    [{ MEDIA_PUBLIC_ORIGIN: live }, /--replace-live-domain/]
  ]) {
    const problems = await jointProblems({ env: { ...ready, ...change } });
    assert.equal(problems.length, 1);
    assert.match(problems[0], message);
  }
  assert.deepEqual(await jointProblems({ env: { ...ready, MEDIA_PUBLIC_ORIGIN: live }, replaceLiveDomain: true }), []);
  assert.deepEqual(await jointProblems({ env: {}, dryRun: true }), []);
});

test('联合部署打开的是真的管理端，还没带设置的旧环境打不开', async t => {
  const { source, target } = await release(t);
  const { browser } = mediaDeployment(jointEnv);
  await stageJointAssets({ source, target, browser });
  const files = await contents(target);
  const ASSETS = {
    fetch: async request => {
      const file = files[new URL(request.url).pathname.slice(1)];
      return new Response(file ?? null, { status: file === undefined ? 404 : 200 });
    }
  };
  const HYPERDRIVE = { connectionString: 'postgresql://fixture:fixture@127.0.0.1:1/postgres' };
  const open = (path, env) => joint.fetch(new Request(`https://media.example.test${path}`), { ASSETS, ...env });
  for (const path of ['/admin/', '/admin/users'])
    assert.equal(
      await (await open(path, { HYPERDRIVE, MEDIA_SSO_SETTINGS: browser })).text(),
      '内容：admin/index.html'
    );
  assert.equal((await open('/admin/', { HYPERDRIVE })).status, 503);
});
