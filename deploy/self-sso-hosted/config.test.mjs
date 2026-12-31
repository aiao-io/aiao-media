import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { ASR_AUDIO_MAX_BYTES } from '../../packages/api-contracts/src/index.ts';
import { deploymentTemplates, mediaDeployment, mediaIngress, mediaProductIngress } from './config.mjs';

const env = {
  MEDIA_PUBLIC_ORIGIN: 'https://media.example.test',
  AUTH_PUBLIC_ORIGIN: 'https://login.example.test',
  PLATFORM_API_PUBLIC_ORIGIN: 'https://api.example.test',
  IDENTITY_PUBLIC_ORIGIN: 'https://identity.example.test',
  MEDIA_PLATFORM_APP_ID: 'aiao-media',
  MEDIA_OAUTH_CLIENT_ID: '00000000-0000-4000-8000-000000000010',
  SUPABASE_PUBLISHABLE_KEY: 'sb_publishable_fixture'
};
const routing = { MEDIA_API_PORT: '19124', MEDIA_STATIC_ROOT: '/srv/example/media/web' };
const business = {
  ...routing,
  MEDIA_SSO_BUSINESS: '1',
  IDENTITY_GATEWAY_PORT: '18329',
  MEDIA_WORKBENCH_PORT: '19125'
};

test('公开配置和两处精确回调由同一清单派生，私密值不被读取', () => {
  const { browser, registration } = mediaDeployment({ ...env, SUPABASE_SECRET_KEY: 'never-in-browser' });
  assert.deepEqual(browser, {
    mode: 'platform-sso',
    appId: 'aiao-media',
    loginUrl: env.AUTH_PUBLIC_ORIGIN + '/',
    exchangeUrl: env.PLATFORM_API_PUBLIC_ORIGIN + '/v1/apps/aiao-media/exchange',
    oauthClientId: env.MEDIA_OAUTH_CLIENT_ID,
    url: env.IDENTITY_PUBLIC_ORIGIN,
    anonKey: env.SUPABASE_PUBLISHABLE_KEY,
    redirectUris: [env.MEDIA_PUBLIC_ORIGIN + '/auth/callback', env.MEDIA_PUBLIC_ORIGIN + '/admin/auth/callback']
  });
  assert.deepEqual(registration, {
    app_id: browser.appId,
    auth_mode: 'shared',
    oauth_client_id: browser.oauthClientId,
    allowed_origins: [env.MEDIA_PUBLIC_ORIGIN],
    redirect_uris: browser.redirectUris
  });
  assert.ok(!JSON.stringify(browser).includes('never-in-browser'));
  assert.equal(Object.keys(browser).length, 8);
});

test('不接受默认登录、通配来源、嵌入凭据或服务端密钥', () => {
  for (const [key, value] of Object.entries({
    MEDIA_PUBLIC_ORIGIN: 'https://*.example.test',
    AUTH_PUBLIC_ORIGIN: '',
    IDENTITY_PUBLIC_ORIGIN: 'https://identity.example.test/?secret=value',
    PLATFORM_API_PUBLIC_ORIGIN: 'https://user:pass@example.test',
    SUPABASE_PUBLISHABLE_KEY: 'sb_secret_fixture',
    MEDIA_OAUTH_CLIENT_ID: 'not-a-client-id',
    MEDIA_PLATFORM_APP_ID: 'aiao-media/other'
  }))
    assert.throws(() => mediaDeployment({ ...env, [key]: value }), Error, key);
  // 后台的会话用 `<应用标识>-admin` 分开存，平台的 SDK 最多认 63 个字符
  assert.equal(mediaDeployment({ ...env, MEDIA_PLATFORM_APP_ID: 'a'.repeat(57) }).browser.appId.length, 57);
  assert.throws(() => mediaDeployment({ ...env, MEDIA_PLATFORM_APP_ID: 'a'.repeat(58) }), /MEDIA_PLATFORM_APP_ID/);
  assert.throws(() => mediaDeployment({ ...env, AUTH_PUBLIC_ORIGIN: env.MEDIA_PUBLIC_ORIGIN }), /distinct/);
});

test('备案号由部署环境给出，没给就没有这一项', () => {
  const filing = '京ICP备12345678号-1';
  assert.equal(mediaDeployment({ ...env, MEDIA_ICP_FILING: filing }).browser.icpFiling, filing);
  assert.ok(!('icpFiling' in mediaDeployment(env).browser));
  assert.throws(() => mediaDeployment({ ...env, MEDIA_ICP_FILING: '12345678' }), /备案号无效/);
});

test('入口只代理动态回环端口，两个回调不缓存且来源不使用通配符', () => {
  const deployment = mediaDeployment(env);
  const fragment = mediaIngress(deployment, routing);
  assert.match(fragment, /media\.example\.test \{/);
  assert.match(fragment, /@private path \/auth\/callback\n/);
  assert.match(fragment, /Cache-Control no-store/);
  assert.match(fragment, /reverse_proxy 127\.0\.0\.1:19124/);
  assert.match(fragment, /wss:\/\/identity\.example\.test/);
  assert.doesNotMatch(fragment, /https?:\/\/\*/);
  assert.throws(() => mediaIngress(deployment, { ...routing, MEDIA_STATIC_ROOT: '/srv/example/../web' }), Error);
  assert.throws(() => mediaIngress(deployment, { ...routing, MEDIA_API_PORT: '65536' }), Error);
});

test('后台的缓存规则和独立部署的 Caddyfile 相同', async () => {
  const caddyfile = await readFile(new URL('../self-hosted/Caddyfile', import.meta.url), 'utf8');
  const fragment = mediaIngress(mediaDeployment(env), routing);
  const patterns = text => [...text.matchAll(/path_regexp (.+)$/gm)].map(match => match[1]);
  assert.equal(patterns(fragment).length, 2);
  assert.deepEqual(patterns(fragment), patterns(caddyfile));
});

test('两份入口都限制 /api/* 的请求体，上限正好放得下语音识别上传的 WAV', async () => {
  const caddyfile = await readFile(new URL('../self-hosted/Caddyfile', import.meta.url), 'utf8');
  for (const entry of [caddyfile, mediaIngress(mediaDeployment(env), routing), deploymentTemplates()['site.caddy']]) {
    const [, size] = /handle \/api\/\* \{\s*(?:#.*\s*)?request_body \{\s*max_size (\d+)MiB\s*\}/.exec(entry) ?? [];
    assert.equal(Number(size) * 1024 * 1024, ASR_AUDIO_MAX_BYTES);
  }
});

test('只有业务模式转发命令服务，三个回环端口互不相同', () => {
  const deployment = mediaDeployment(env);
  const preview = mediaIngress(deployment, routing);
  assert.doesNotMatch(preview, /collaboration-api/);
  const fragment = mediaIngress(deployment, business);
  assert.match(fragment, /handle \/collaboration-api\/\* \{[\s\S]*reverse_proxy 127\.0\.0\.1:19125\n/);
  for (const [port, reason] of [
    [undefined, /MEDIA_WORKBENCH_PORT/],
    ['0', /MEDIA_WORKBENCH_PORT/],
    [business.MEDIA_API_PORT, /distinct/],
    [business.IDENTITY_GATEWAY_PORT, /distinct/]
  ])
    assert.throws(() => mediaIngress(deployment, { ...business, MEDIA_WORKBENCH_PORT: port }), reason, port);
});

test('命令服务要单独启用，只从只读文件拿自己的连接串，环境变量里没有密钥；不启用也要给它的几个变量', async () => {
  const settings = {
    ...env,
    ...business,
    COMPOSE_PROJECT_NAME: 'media-fixture',
    MEDIA_API_UID: '1234',
    MEDIA_API_GID: '1235',
    MEDIA_SSO_GATEWAY_URL: 'http://127.0.0.1:18329',
    MEDIA_SSO_DATABASE_FILE: '/srv/private/media-db-url',
    MEDIA_WORKBENCH_DATABASE_FILE: '/srv/private/workbench-db-url',
    MEDIA_TASK_DIRECTORY: '/srv/media-tasks'
  };
  const compose = async (args, values = settings) => {
    const file = join(import.meta.dirname, 'compose.business.yaml');
    const { stdout } = await promisify(execFile)(
      'docker',
      ['compose', '-f', file, ...args, 'config', '--format', 'json'],
      { env: { PATH: process.env.PATH, HOME: process.env.HOME, ...values } }
    );
    return JSON.parse(stdout).services;
  };
  assert.deepEqual(Object.keys(await compose([])), ['media']);
  // 工作台多要的变量，没启用时也缺不得。逐个从文件里取，部署文档要写全
  const [api, commands] = (await readFile(join(import.meta.dirname, 'compose.business.yaml'), 'utf8')).split(
    '\n  workbench:\n'
  );
  const required = text => [...new Set([...text.matchAll(/\$\{(\w+):\?/g)].map(match => match[1]))];
  const added = required(commands).filter(name => !required(api).includes(name));
  const manual = await readFile(join(import.meta.dirname, 'cohosted-release.md'), 'utf8');
  const paragraph = manual.split('\n').find(line => line.includes('给内容工作台用，部署机上'));
  assert.equal(added.length, 4);
  for (const name of added) {
    await assert.rejects(compose([], { ...settings, [name]: '' }), error => error.stderr.includes(name), name);
    assert.ok(paragraph?.includes(`\`${name}\``), `cohosted-release.md 没有写 ${name}`);
  }

  const { media, workbench } = await compose(['--profile', 'workbench']);
  assert.equal(media.volumes.find(({ target }) => target === '/etc/aiao/sso.json').bind.create_host_path, false);
  // 整台服务器同时接几个任务：不填交给 API 用默认值，填了就传进去
  assert.equal(media.environment.MEDIA_MAX_CONCURRENT_TASKS, '');
  const busier = await compose([], { ...settings, MEDIA_MAX_CONCURRENT_TASKS: '6' });
  assert.equal(busier.media.environment.MEDIA_MAX_CONCURRENT_TASKS, '6');
  // 停下时等正在跑的生成任务做完，时长和独立部署一样；Docker 默认 10 秒就强制结束
  const standalone = await readFile(join(import.meta.dirname, '../self-hosted/compose.yaml'), 'utf8');
  assert.equal(media.stop_grace_period, '4m0s');
  assert.match(standalone, /\n {4}stop_grace_period: 240s\n/);
  assert.deepEqual(workbench.profiles, ['workbench']);
  assert.equal(workbench.image, media.image);
  assert.equal(workbench.user, '1234:1235');
  assert.equal(workbench.read_only, true);
  assert.deepEqual(workbench.cap_drop, ['ALL']);
  assert.deepEqual(
    workbench.volumes.map(({ source, target, read_only }) => [source, target, read_only]),
    [
      [join(import.meta.dirname, 'workbench'), '/app', true],
      [settings.MEDIA_WORKBENCH_DATABASE_FILE, '/etc/aiao/workbench-db-url', true]
    ]
  );
  // 逐个列出来：多了哪一个都要先想清楚它是不是机密
  assert.deepEqual(workbench.environment, {
    SUPABASE_URL: settings.MEDIA_SSO_GATEWAY_URL,
    SUPABASE_ANON_KEY: env.SUPABASE_PUBLISHABLE_KEY,
    ADMIN_PUBLIC_SUPABASE_URL: env.IDENTITY_PUBLIC_ORIGIN,
    ADMIN_DATABASE_URL_FILE: '/etc/aiao/workbench-db-url',
    ADMIN_ALLOWED_ORIGINS: env.MEDIA_PUBLIC_ORIGIN,
    ADMIN_API_HOST: '127.0.0.1',
    ADMIN_API_PORT: business.MEDIA_WORKBENCH_PORT
  });
  assert.ok(!JSON.stringify(media).includes(settings.MEDIA_WORKBENCH_DATABASE_FILE));
});

test('发布包里的入口模板填好变量以后，和按环境变量生成的一样', () => {
  const variables = {
    MEDIA_SITE: 'media.example.test',
    MEDIA_ORIGIN: env.MEDIA_PUBLIC_ORIGIN,
    MEDIA_ROOT: business.MEDIA_STATIC_ROOT,
    MEDIA_API_PORT: business.MEDIA_API_PORT,
    MEDIA_WORKBENCH_PORT: business.MEDIA_WORKBENCH_PORT,
    IDENTITY_PORT: business.IDENTITY_GATEWAY_PORT,
    IDENTITY_SITE: 'identity.example.test',
    IDENTITY_ORIGIN: env.IDENTITY_PUBLIC_ORIGIN,
    API_ORIGIN: env.PLATFORM_API_PUBLIC_ORIGIN,
    LOGIN_ORIGIN: env.AUTH_PUBLIC_ORIGIN,
    MEDIA_APP_ID: env.MEDIA_PLATFORM_APP_ID,
    MEDIA_OAUTH_CLIENT_ID: env.MEDIA_OAUTH_CLIENT_ID,
    SUPABASE_PUBLISHABLE_KEY: env.SUPABASE_PUBLISHABLE_KEY
  };
  const used = new Set();
  const rendered = Object.fromEntries(
    Object.entries(deploymentTemplates()).map(([name, template]) => [
      name,
      template.replaceAll(/\{\{(\w+)\}\}/g, (_, variable) => {
        used.add(variable);
        return variables[variable];
      })
    ])
  );
  const deployment = mediaDeployment(env);
  assert.equal(rendered['site.caddy'], mediaIngress(deployment, { ...env, ...business }));
  assert.equal(rendered['identity.caddy'], mediaProductIngress(business));
  assert.deepEqual(JSON.parse(rendered['sso.json']), deployment.browser);
  assert.deepEqual([...used].sort(), Object.keys(variables).sort());
});

test('业务身份网关只公开明确的媒体资源和同步协议，不开放项目管理', () => {
  const routes = mediaProductIngress({ ...env, IDENTITY_GATEWAY_PORT: '18329', MEDIA_API_PORT: '18330' });
  assert.match(routes, /reverse_proxy 127\.0\.0\.1:18329/);
  assert.match(routes, /\/rest\/v1\/rpc\/media_sso_member_authorized/);
  assert.match(routes, /\/realtime\/v1\/websocket/);
  assert.doesNotMatch(routes, /\/rest\/v1\/\*|\/auth\/v1\/admin|service_role|media_admin_adjust_credits/);
  assert.throws(() => mediaProductIngress({ IDENTITY_GATEWAY_PORT: '18329', MEDIA_API_PORT: '18329' }), /distinct/);
});

test('sso.json 是给浏览器的公开配置，生成时谁都能读；其余生成的文件只有自己能读', async () => {
  await promisify(execFile)(process.execPath, [join(import.meta.dirname, 'prepare.mjs')], {
    env: { PATH: process.env.PATH, ...env, ...business }
  });
  const root = join(import.meta.dirname, '../../tmp/self-sso-hosted');
  const mode = async name => ((await stat(join(root, name))).mode & 0o777).toString(8);
  assert.equal(await mode('sso.json'), '644');
  for (const name of ['deployment.json', 'Caddyfile', 'media-identity.caddy']) assert.equal(await mode(name), '600');
});
