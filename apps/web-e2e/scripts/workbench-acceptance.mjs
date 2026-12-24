/**
 * 工作台的浏览器验收（MEDIA-US-009、209、210、309、310）：在 apps/workbench/test/stack 的一次性环境上，用正式构建的用户端和管理端，
 * 按部署时的顺序装好整套站点，再跑 workbench.config.ts 里的用例。
 *
 * 账号服务、数据库、PostgREST、Realtime、API 和命令服务都是真的；只有把它们接在一个来源下的入口是测试用的（workbench-origin.mjs）。
 * 端口都由系统现分，跑完连数据卷一起删掉。要先启动 Docker。
 *
 * 用法：pnpm nx run aiao-media-e2e:workbench-e2e
 * 只跑几条：pnpm nx run aiao-media-e2e:workbench-e2e --args="-g '309 AC15'"，参数原样交给 Playwright。
 * `--serve` 不跑用例，把环境留着，AIAO_WORKBENCH 的内容写进 tmp/workbench-e2e.json，按 Ctrl+C 结束。
 */
import { spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { access, cp, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startNodeServer } from '../../api/dist-node/server.mjs';
import { buildOfflineAssets } from '../../web/scripts/build-offline-assets.mjs';
import { buildSupabaseConfig } from '../../web/scripts/build-supabase-config.mjs';
import {
  account,
  addMember,
  databaseUrl,
  initSettings,
  launch,
  owner,
  roles,
  root,
  run,
  servicePassword,
  signIn,
  startStack,
  stopStack,
  supabase,
  teamId,
  value
} from '../../workbench/test/stack/environment.mjs';
import { startControls, startGate, startOrigin } from './workbench-origin.mjs';

const args = process.argv.slice(2);
const serve = args.includes('--serve');
const suite = join(root, 'apps/web-e2e');
const settingsFile = join(root, 'tmp/workbench-e2e.json');
const directory = await mkdtemp(join(tmpdir(), 'aiao-workbench-e2e-'));
const closing = [() => rm(directory, { recursive: true, force: true })];
const interrupted = new Promise(done => {
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => done(130));
});

/** 部署时的静态文件：公开的账号配置写进构建产物，再按这份产物生成离线清单，顺序和正式发版一样。 */
async function staticFiles(origin) {
  const web = join(directory, 'web');
  await buildSupabaseConfig(
    { AIAO_SUPABASE_URL: origin, AIAO_SUPABASE_ANON_KEY: supabase.env.ANON_KEY, AIAO_SUPABASE_STORAGE_URL: origin },
    join(web, 'app-config.js')
  );
  await buildOfflineAssets(web);
}

/** 一套 API：和独立部署一样的 Node 入口，自己的数据目录，安装状态也在里面。 */
async function startApi(name, origin, bootstrapSecret) {
  const api = await startNodeServer({
    MEDIA_PUBLIC_ORIGIN: origin,
    MEDIA_DATA_DIRECTORY: join(directory, name),
    MEDIA_INSTALLATION_BOOTSTRAP_SECRET: bootstrapSecret,
    MEDIA_SUPABASE_URL: supabase.url,
    MEDIA_SUPABASE_ANON_KEY: supabase.env.ANON_KEY,
    MEDIA_SUPABASE_SERVICE_ROLE_KEY: supabase.env.SERVICE_ROLE_KEY,
    PORT: '0'
  });
  if (!api.server.listening) await once(api.server, 'listening');
  closing.push(async () => {
    api.server.closeAllConnections();
    await api.close();
  });
  return `http://127.0.0.1:${api.server.address().port}`;
}

/** 首次安装：安装页提交的就是这个请求。返回首名管理员。 */
async function install(origin, bootstrapSecret) {
  const [email, password] = [`owner-${randomUUID().slice(0, 8)}@example.test`, randomUUID()];
  const response = await fetch(`${origin}/api/installation`, {
    method: 'POST',
    headers: { origin, 'content-type': 'application/json' },
    body: JSON.stringify({ email, password, bootstrapSecret })
  });
  if (!response.ok) throw new Error(`首次安装失败：${response.status} ${await response.text()}`);
  return { name: 'admin', email, password, id: await value('SELECT id FROM auth.users WHERE email = $1', [email]) };
}

/** 用例要的只有这三项：登录后的客户端和令牌留在这里，不写进环境变量。 */
const credentials = ({ id, email, password }) => ({ id, email, password });

async function site() {
  await cp(join(root, 'apps/web/dist/browser'), join(directory, 'web'), { recursive: true });
  await access(join(directory, 'web/admin/index.html'));
  const bootstrapSecret = randomBytes(24).toString('hex');
  const upstream = {};
  const gate = await startGate(supabase.url);
  const origin = await startOrigin({
    web: join(directory, 'web'),
    supabaseUrl: supabase.url,
    api: () => upstream.api,
    commands: () => upstream.commands
  });
  // 第二个入口接一套还没有安装过的 API，只用来看首次安装页
  const fresh = await startOrigin({
    web: join(directory, 'web'),
    supabaseUrl: supabase.url,
    api: () => upstream.freshApi,
    commands: () => undefined
  });
  closing.push(gate.close, origin.close, fresh.close);
  await staticFiles(origin.url);
  upstream.api = await startApi('site', origin.url, bootstrapSecret);
  upstream.freshApi = await startApi('fresh', fresh.url, bootstrapSecret);

  const admin = await install(origin.url, bootstrapSecret);
  await run('install');
  await run('service-password', { ADMIN_SERVICE_PASSWORD: servicePassword });
  await run('init', initSettings(admin));

  let service;
  const startService = async () => {
    if (service) return;
    const started = await launch({ SUPABASE_URL: gate.url, ADMIN_ALLOWED_ORIGINS: origin.url });
    if (started.code !== undefined) throw new Error(started.output());
    service = started;
    upstream.commands = new URL(service.base).origin;
  };
  const stopService = async () => {
    upstream.commands = undefined;
    await service?.stop();
    service = undefined;
  };
  await startService();
  const controls = await startControls(randomBytes(16).toString('hex'), {
    'service/start': startService,
    'service/stop': stopService,
    'postgrest/cut': () => void (gate.open = false),
    'postgrest/restore': () => void (gate.open = true),
    // 有人越过发布直接动了数据库：少一条，另一条被改过
    'catalog/drift': async () => {
      await owner.query(`DELETE FROM public.media_public_content WHERE key = 'vr'`);
      await owner.query(
        `UPDATE public.media_public_content SET payload = payload || '{"title":"被改过"}' WHERE key = 'ceramic'`
      );
    },
    'workbench/enable': async () => {
      await run('install');
      await run('init', initSettings(admin));
    },
    'capabilities/enable': () => run('enable-capabilities'),
    'capabilities/disable': () => run('disable-capabilities'),
    // 换新版本时的两步：初始化只在第一次做，之后换成登记数据模式
    'workbench/upgrade': async () => {
      await run('install');
      await run('register-schema', { ADMIN_RELEASE_ID: 'browser-test' });
    }
  });
  closing.push(controls.close);

  const { createClient } = await import('@supabase/supabase-js');
  const session = { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false };
  const caller = { ...admin, client: createClient(supabase.url, supabase.env.ANON_KEY, { auth: session }) };
  await signIn(caller);
  const accounts = { admin: credentials(admin) };
  for (const role of ['merger', 'editor', 'reviewer', 'viewer']) {
    const person = await account(role);
    await addMember(caller, person, roles[role]);
    accounts[role] = credentials(person);
  }
  accounts.visitor = credentials(await account('visitor'));
  return {
    origin: origin.url,
    freshOrigin: fresh.url,
    bootstrapSecret,
    controls: controls.url,
    supabaseUrl: supabase.url,
    anonKey: supabase.env.ANON_KEY,
    serviceRoleKey: supabase.env.SERVICE_ROLE_KEY,
    databaseUrl: databaseUrl('supabase_admin', supabase.env.POSTGRES_PASSWORD),
    teamId,
    accounts
  };
}

let code = 1;
try {
  await startStack();
  const settings = JSON.stringify(await site());
  if (serve) {
    await mkdir(join(root, 'tmp'), { recursive: true });
    closing.push(() => rm(settingsFile, { force: true }));
    await writeFile(settingsFile, settings, { mode: 0o600 });
    console.log(`环境已就绪，设置在 ${settingsFile}`);
    code = await interrupted;
  } else {
    const child = spawn('pnpm', ['exec', 'playwright', 'test', '-c', 'workbench.config.ts', ...args], {
      cwd: suite,
      env: { ...process.env, AIAO_WORKBENCH: settings },
      stdio: 'inherit'
    });
    const finished = once(child, 'exit').then(([exit]) => exit ?? 1);
    code = await Promise.race([finished, interrupted]);
    if (child.exitCode === null) child.kill('SIGTERM');
    await finished;
  }
} finally {
  const failures = [];
  for (const close of closing.reverse()) await Promise.resolve(close()).catch(error => failures.push(error));
  await stopStack(code === 1);
  for (const error of failures) console.error(error);
}
process.exitCode = code === 130 ? 130 : code;
