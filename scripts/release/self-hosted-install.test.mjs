/**
 * 照文档从空环境装一套独立部署：先是 deploy/installation.md 的首次安装，再是 deploy/supabase/workbench.md 的启用、升级、能力发布、
 * 回退和重新启用（MEDIA-US-009 AC12 至 AC17）。镜像、compose.yaml 和命令都和部署时一样，只有三处不同：证书由 Caddy 自己签，
 * 邮件服务器是假的（不发信），项目名每次随机。
 *
 * 占用主机的 80、443、8000 和 8787 端口，容器用主机网络，所以只在 Linux 上跑。用法：
 * pnpm nx run aiao-media:self-hosted-install-test
 */
import { chromium } from '@playwright/test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { appendFile, cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { request } from 'node:https';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, before, test } from 'node:test';
import { parseEnv } from 'node:util';

const root = resolve(import.meta.dirname, '../..');
const host = 'media.example.test';
const site = `https://${host}`;
const owner = { email: 'owner@example.test', password: 'self-hosted-owner-password' };
const project = `aiao-media-install-${process.pid}`;
let parent;
let directory;
let env;
let browser;

/** 执行一条命令，返回它写出的全部内容；失败时把内容放进错误里。 */
async function run(command, args, { input = '', ...options } = {}) {
  const child = spawn(command, args, { ...options, stdio: 'pipe' });
  const output = [];
  for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => output.push(chunk));
  child.stdin.end(input);
  const [code] = await once(child, 'close');
  const text = Buffer.concat(output).toString('utf8').trim();
  if (code !== 0) throw new Error(`${command} ${args.join(' ')} 退出码 ${code}\n${text.slice(-4000)}`);
  return text;
}
const compose = (args, input) => run('docker', ['compose', '-p', project, ...args], { cwd: directory, input });
const sql = text =>
  compose(
    ['exec', '-T', 'db', 'psql', '-X', '-qAt', '-v', 'ON_ERROR_STOP=1', '-U', 'supabase_admin', '-d', 'postgres'],
    text
  );
/** 一次性容器里的部署命令，`values` 是这一次才给的环境变量。 */
const workbench = (command, values = {}) =>
  compose([
    ...['run', '--rm'],
    ...Object.entries(values).flatMap(([name, value]) => ['-e', `${name}=${value}`]),
    'workbench-install',
    ...command.split(' ')
  ]);
const prepare = () =>
  run(process.execPath, [join(root, 'scripts/release/prepare-self-hosted.mjs'), directory], {
    env: { ...process.env, AIAO_DEPLOY_ORIGIN: site }
  });

/** 经入口请求一次。证书是 Caddy 自己签的，只在这里不校验。 */
async function call(path, { method = 'GET', headers = {}, body = '' } = {}) {
  const sent = request({
    host: '127.0.0.1',
    servername: host,
    path,
    method,
    headers: { host, 'content-length': Buffer.byteLength(body), ...headers },
    rejectUnauthorized: false
  });
  // 超过上限时入口不等收完就回应并断开，后面的写入会失败
  sent.on('error', () => undefined);
  sent.end(body);
  const [response] = await once(sent, 'response');
  const chunks = [];
  for await (const chunk of response) chunks.push(chunk);
  return { status: response.statusCode, headers: response.headers, text: Buffer.concat(chunks).toString('utf8') };
}
const templates = async () => {
  const { status, text } = await call('/api/templates');
  assert.equal(status, 200, text);
  return JSON.parse(text).templates;
};

/** 一个空的浏览器，并收集被内容安全策略拦下的资源和页面里没有处理的异常。 */
async function visit() {
  const context = await browser.newContext();
  const trouble = [];
  await context.exposeBinding('__violation', (_source, text) => trouble.push(text));
  await context.addInitScript(() =>
    document.addEventListener('securitypolicyviolation', ({ effectiveDirective, blockedURI }) =>
      window.__violation(`${effectiveDirective} ${blockedURI} @ ${location.pathname}`)
    )
  );
  context.on('weberror', error => trouble.push(error.error().message));
  return { page: await context.newPage(), trouble, close: () => context.close() };
}
async function signIn(page) {
  await page.goto(`${site}/admin/`);
  await page.getByLabel('邮箱', { exact: true }).fill(owner.email);
  await page.getByLabel('密码', { exact: true }).fill(owner.password);
  await page.getByRole('button', { name: '登录后台', exact: true }).click();
  await page.getByTestId('admin-shell').waitFor();
}
/** 用户页能读到自己：账号服务、数据接口和后台角色都通了。 */
async function readUsers(page) {
  await page.goto(`${site}/admin/users`);
  await page.getByRole('row', { name: new RegExp(owner.email.replace('.', '\\.')) }).waitFor();
}
const menu = page => page.getByRole('complementary', { name: '主导航' });

before(async () => {
  assert.equal(process.platform, 'linux', '容器用主机网络，只能在 Linux 上跑');
  parent = await mkdtemp(join(tmpdir(), 'aiao-media-install-'));
  directory = join(parent, 'self-hosted');
  browser = await chromium.launch({
    channel: process.env.AIAO_PLAYWRIGHT_CHANNEL || 'chrome',
    args: [`--host-resolver-rules=MAP ${host} 127.0.0.1`, '--ignore-certificate-errors']
  });
});
after(async () => {
  await browser?.close();
  if (directory) await compose(['--profile', 'tools', 'down', '-v', '--remove-orphans']).catch(console.error);
  if (parent) await rm(parent, { recursive: true, force: true });
});

/** 一步接一步，前一步没过后面的都没有意义。失败时写出各容器的状态、最近的日志和占着入口端口的程序。 */
let broken = false;
const step = (name, body) =>
  test(name, async t => {
    if (broken) return t.skip('前一步没有通过');
    try {
      await body(t);
    } catch (error) {
      broken = true;
      for (const args of [
        ['ps', '-a'],
        ['logs', '--no-color', '--tail', '40']
      ])
        console.error(await compose(args).catch(({ message }) => message));
      // 容器用主机网络，端口被主机上别的程序占着时入口起不来，容器日志里只有「地址已被占用」
      console.error(
        await run('sudo', ['-n', 'ss', '-tanp', '( sport = :80 or sport = :443 )']).catch(({ message }) => message)
      );
      throw error;
    }
  });

step('009 AC17：准备部署文件，邮件没配好时不启动', async () => {
  await prepare();
  // 一项一项补，补齐之前都不启动；同时缺几项时先报哪一项不固定
  for (const setting of [
    'SMTP_HOST=smtp.example.test\nSMTP_PORT=587',
    'SMTP_USER=mailer',
    'SMTP_PASS=unused',
    `SMTP_ADMIN_EMAIL=${owner.email}`
  ]) {
    await assert.rejects(compose(['config', '--quiet']), /required variable SMTP_\w+ is missing/);
    await appendFile(join(directory, '.env'), `${setting}\n`);
  }
  await compose(['config', '--quiet']);
  env = parseEnv(await readFile(join(directory, '.env'), 'utf8'));
  const caddyfile = await readFile(join(directory, 'Caddyfile'), 'utf8');
  const signed = caddyfile.replace(/\ttls \{[\s\S]*?\n\t\}\n/, '\ttls internal\n');
  assert.notEqual(signed, caddyfile);
  // 只占 127.0.0.1：GitHub 的机器上有系统程序占着 127.0.0.2:443，占全部地址时入口起不来
  const local = signed.replace(/^\{\n/, '{\n\tdefault_bind 127.0.0.1\n');
  assert.notEqual(local, signed);
  await writeFile(join(directory, 'Caddyfile'), local);
  await cp(join(root, 'apps/web/dist/browser'), join(directory, 'web'), { recursive: true });
});

step('009 AC17：空数据库初始化，浏览器里完成首次设置并登录', async () => {
  await compose(['up', '-d', '--wait', 'kong']);
  await sql(await readFile(join(directory, 'web/admin/new-project.sql'), 'utf8'));
  await compose(['up', '-d', '--wait', 'api', 'caddy']);

  const { page, trouble, close } = await visit();
  await page.goto(site);
  await page.getByRole('heading', { name: '首次初始化', exact: true }).waitFor();
  await page.getByLabel('部署初始化密钥').fill(env.MEDIA_INSTALLATION_BOOTSTRAP_SECRET);
  await page.getByLabel('管理员邮箱', { exact: true }).fill(owner.email);
  await page.getByLabel('管理员密码', { exact: true }).fill(owner.password);
  await page.getByLabel('确认密码', { exact: true }).fill(owner.password);
  await page.getByRole('button', { name: '完成初始化', exact: true }).click();
  await page.getByRole('heading', { name: '管理员登录', exact: true }).waitFor();
  await signIn(page);
  await readUsers(page);
  assert.equal(await menu(page).getByRole('link', { name: '提示词模板', exact: true }).count(), 0);
  assert.deepEqual(trouble, []);
  assert.deepEqual(await templates(), []);
  await close();
});

step('009 AC13、AC17：安装工作台、初始化、启动命令服务，后台和灵感页都能用', async () => {
  assert.match(await workbench('install'), /安装完成，核对全部通过$/);
  await workbench('service-password');
  const user = await sql(`SELECT id FROM auth.users WHERE email = '${owner.email}'`);
  await workbench('init', {
    ADMIN_TEAM_ID: 'aiao-media',
    ADMIN_INITIAL_USER_ID: user,
    MEDIA_WORKBENCH_ENVIRONMENT: 'production'
  });
  await compose(['up', '-d', '--wait', 'workbench']);
  assert.equal((await templates()).length, 11);
  assert.match(await workbench('verify'), /核对全部通过$/);

  const { page, trouble, close } = await visit();
  await signIn(page);
  await menu(page).getByRole('link', { name: '提示词模板', exact: true }).click();
  await page
    .getByRole('grid', { name: '记录列表' })
    .getByRole('row', { name: /共 11 行/ })
    .waitFor();
  await page.goto(`${site}/admin/protection`);
  await page.getByRole('radio', { name: '无需审核', checked: true }).waitFor();
  await readUsers(page);
  await page.goto(site);
  await page.getByText('共 11 个灵感').waitFor();
  assert.deepEqual(trouble, []);
  await close();
});

step('009 AC8、AC15：命令服务只经入口访问，限 256 MB，配置里没有签名密钥', async () => {
  assert.equal((await call('/collaboration-api/config')).status, 200);
  assert.equal((await call('/collaboration-api/health')).status, 404);
  const [container] = JSON.parse(await run('docker', ['inspect', await compose(['ps', '-q', 'workbench'])]));
  assert.equal(container.HostConfig.Memory, 256 * 1024 * 1024);
  assert.deepEqual(container.HostConfig.PortBindings, {});
  const configuration = JSON.stringify(container.Config);
  for (const name of ['JWT_SECRET', 'SERVICE_ROLE_KEY', 'POSTGRES_PASSWORD'])
    assert.ok(!configuration.includes(env[name]), `命令服务的配置里有 ${name}`);

  const login = await call('/auth/v1/token?grant_type=password', {
    method: 'POST',
    headers: { apikey: env.ANON_KEY, 'content-type': 'application/json' },
    body: JSON.stringify(owner)
  });
  assert.equal(login.status, 200, login.text);
  const authorization = `Bearer ${JSON.parse(login.text).access_token}`;
  const send = size => {
    const [head, tail] = ['{"type":"', '"}'];
    return call('/collaboration-api/workspaces/aiao-media/media/commands', {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: site, authorization },
      body: head + 'x'.repeat(size - head.length - tail.length) + tail
    });
  };
  // 命令服务收完整个请求体、解析之后才知道没有这个命令
  assert.match((await send(4 * 1024 * 1024 - 1024)).text, /操作不受支持/);
  assert.equal((await send(5 * 1024 * 1024 + 1024)).status, 413);
});

step('009 AC16：带哈希的脚本长期缓存，不存在的回 404', async () => {
  const [script] = /[\w./-]+-[A-Za-z0-9_-]{8}\.js/.exec((await call('/admin/')).text);
  const found = await call(`/admin/${script}`);
  assert.equal(found.status, 200);
  assert.match(found.headers['cache-control'], /immutable/);
  const missing = await call(`/admin/${script.replace(/-[A-Za-z0-9_-]{8}\.js$/, '-00000000.js')}`);
  assert.equal(missing.status, 404);
  assert.doesNotMatch(missing.text, /<html/);
});

step('009 AC14：再发一版只登记数据模式，不重复导入，已有内容保留', async () => {
  const before = await templates();
  assert.match(await prepare(), /Caddyfile 和新版不同，没有覆盖/);
  assert.deepEqual(parseEnv(await readFile(join(directory, '.env'), 'utf8')), env);
  await compose(['stop', 'workbench']);
  assert.match(await workbench('install'), /安装完成，核对全部通过$/);
  await workbench('register-schema --dry-run', { ADMIN_RELEASE_ID: 'rehearsal-2' });
  await workbench('register-schema', { ADMIN_RELEASE_ID: 'rehearsal-2' });
  await compose(['up', '-d', '--force-recreate', '--wait', 'workbench', 'api']);
  await compose(['up', '-d', '--force-recreate', '--wait', 'caddy']);
  assert.deepEqual(await templates(), before);
});

step('310 AC12：能力发布的演练、启用、核对和停用', async () => {
  await workbench('enable-capabilities --dry-run');
  assert.equal(await sql('SELECT kinds FROM media_private.workbench'), '{template}');
  await workbench('enable-capabilities');
  assert.equal(await sql('SELECT kinds FROM media_private.workbench'), '{template,platform-configuration}');
  assert.match(await workbench('verify'), /核对全部通过$/);
  const { page, trouble, close } = await visit();
  await signIn(page);
  await menu(page).getByRole('link', { name: '供应商密钥', exact: true }).click();
  await page.getByRole('heading', { name: '供应商密钥', exact: true }).first().waitFor();
  assert.deepEqual(trouble, []);
  await close();
  await workbench('disable-capabilities');
  assert.match(await workbench('verify'), /核对全部通过$/);
});

step('009 AC12：停命令服务再回退，后台和用户端照常；重新启用后内容还在', async () => {
  const before = await templates();
  await compose(['stop', 'workbench']);
  await workbench('rollback');
  assert.deepEqual(await templates(), before);
  const { page, close } = await visit();
  await signIn(page);
  await readUsers(page);
  assert.equal(await menu(page).getByRole('link', { name: '提示词模板', exact: true }).count(), 0);
  await close();

  await workbench('install');
  const user = await sql(`SELECT id FROM auth.users WHERE email = '${owner.email}'`);
  await workbench('init', {
    ADMIN_TEAM_ID: 'aiao-media',
    ADMIN_INITIAL_USER_ID: user,
    MEDIA_WORKBENCH_ENVIRONMENT: 'production'
  });
  await compose(['up', '-d', '--wait', 'workbench']);
  assert.deepEqual(
    (await templates()).map(({ template }) => template.id),
    before.map(({ template }) => template.id)
  );
});
