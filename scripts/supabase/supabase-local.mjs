import { spawn } from 'node:child_process';
import { createHmac, randomBytes } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { chmod, readdir, readFile, unlink, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseEnv } from 'node:util';
import { changeLogRebuild, confirmReadScopes } from './change-log-rebuild.mjs';

export const workspaceRoot = resolve(import.meta.dirname, '../..');
const directory = resolve(workspaceRoot, 'infra/supabase');
const envFile = resolve(directory, '.env');
const portsFile = resolve(directory, 'ports.env');
/** capability / 后端 AiaoRx / 同步管理验收用的一次性栈的固定端口，与开发栈（ports.env）错开。 */
export const capabilityPortsFile = resolve(directory, 'capability-ports.env');

/** 一次性验收栈的 Supabase API 地址；各处「必须是隔离栈」的守卫都以它为准。 */
export function capabilityApiUrl() {
  const port = parseEnv(readFileSync(capabilityPortsFile, 'utf8'))['API_PORT'];
  if (!/^\d+$/.test(port ?? '')) throw new Error('infra/supabase/capability-ports.env 缺少 API_PORT。');
  return `http://127.0.0.1:${port}`;
}

function token(role, secret) {
  const encode = data => Buffer.from(JSON.stringify(data)).toString('base64url');
  const now = Math.floor(Date.now() / 1000);
  const data = `${encode({ alg: 'HS256', typ: 'JWT' })}.${encode({ role, iss: 'aiao-local', iat: now, exp: now + 10 * 365 * 86400 })}`;
  return `${data}.${createHmac('sha256', secret).update(data).digest('base64url')}`;
}

export async function localEnvironment(environmentFile = envFile) {
  const ports = parseEnv(await readFile(portsFile, 'utf8'));
  let env;
  try {
    env = { ...parseEnv(await readFile(environmentFile, 'utf8')), ...ports };
  } catch (error) {
    if (error.code === 'ENOENT') throw new Error('Run pnpm nx run aiao-media:supabase-init first.', { cause: error });
    throw error;
  }
  for (const name of ['API_PORT', 'DB_PORT', 'STUDIO_PORT', 'MAIL_PORT']) {
    if (!/^\d+$/.test(env[name] ?? '') || +env[name] < 1024 || +env[name] > 65535)
      throw new Error(`Invalid local port: ${name}`);
  }
  if (new Set(['API_PORT', 'DB_PORT', 'STUDIO_PORT', 'MAIL_PORT'].map(name => env[name])).size !== 4)
    throw new Error('Local Supabase ports must be distinct.');
  for (const name of [
    'POSTGRES_PASSWORD',
    'JWT_SECRET',
    'ANON_KEY',
    'SERVICE_ROLE_KEY',
    'REALTIME_DB_ENC_KEY',
    'SECRET_KEY_BASE',
    'PG_META_CRYPTO_KEY'
  ]) {
    if (!/^[A-Za-z0-9._-]+$/.test(env[name] ?? '')) throw new Error(`Missing or invalid local value: ${name}`);
  }
  return {
    env,
    url: `http://127.0.0.1:${env.API_PORT}`,
    mailUrl: `http://127.0.0.1:${env.MAIL_PORT}`,
    publicEnv: {
      AIAO_SUPABASE_URL: `http://127.0.0.1:${env.API_PORT}`,
      AIAO_SUPABASE_ANON_KEY: env.ANON_KEY
    }
  };
}

async function initialize() {
  const secret = randomBytes(32).toString('hex');
  const initial = {
    POSTGRES_PASSWORD: randomBytes(24).toString('hex'),
    JWT_SECRET: secret,
    ANON_KEY: token('anon', secret),
    SERVICE_ROLE_KEY: token('service_role', secret),
    REALTIME_DB_ENC_KEY: randomBytes(8).toString('hex'),
    SECRET_KEY_BASE: randomBytes(48).toString('hex'),
    PG_META_CRYPTO_KEY: randomBytes(32).toString('hex')
  };
  try {
    await writeFile(
      envFile,
      Object.entries(initial)
        .map(([key, value]) => `${key}=${value}`)
        .join('\n') + '\n',
      { flag: 'wx', mode: 0o600 }
    );
    console.log('Created private local Supabase configuration.');
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    console.log('Kept existing local Supabase credentials; ports are fixed by infra/supabase/ports.env.');
  }
  await localEnvironment();
  try {
    await unlink(resolve(directory, 'kong.yml'));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
}

/** `capture` 为真时不打印标准输出，改为返回它。 */
export function run(command, args, { input, env = process.env, capture = false } = {}) {
  return new Promise((resolveRun, reject) => {
    const child = spawn(command, args, {
      cwd: workspaceRoot,
      env,
      stdio: [input ? 'pipe' : 'inherit', capture ? 'pipe' : 'inherit', 'inherit']
    });
    if (input) child.stdin.end(input);
    let output = '';
    child.stdout?.setEncoding('utf8').on('data', text => (output += text));
    child.on('error', reject);
    child.on('close', (code, signal) =>
      code === 0 ? resolveRun(output) : reject(new Error(`${command} exited ${code ?? signal}`))
    );
  });
}

export async function compose(args, options) {
  // Do not inherit unrelated app .env values into Compose interpolation.
  const { env } = await localEnvironment();
  return run(
    'docker',
    [
      'compose',
      '--env-file',
      envFile,
      '--env-file',
      portsFile,
      '-f',
      resolve(directory, 'docker-compose.yml'),
      ...args
    ],
    { ...options, env: { ...process.env, ...env } }
  );
}

export function supabaseRolePasswordSql(password) {
  if (!/^[A-Za-z0-9._-]+$/.test(password)) throw new Error('Missing or invalid local value: POSTGRES_PASSWORD');
  const literal = `'${password.replaceAll("'", "''")}'`;
  return [
    `ALTER ROLE authenticator PASSWORD ${literal};`,
    `ALTER ROLE supabase_auth_admin PASSWORD ${literal};`,
    `ALTER ROLE supabase_storage_admin PASSWORD ${literal};`,
    `ALTER ROLE supabase_admin PASSWORD ${literal};`
  ].join('\n');
}

async function syncSupabaseRolePasswords() {
  const { env } = await localEnvironment();
  await compose(psql, {
    input: supabaseRolePasswordSql(env.POSTGRES_PASSWORD)
  });
}

const psql = ['exec', '-T', 'db', 'psql', '-U', 'supabase_admin', '-d', 'postgres', '-v', 'ON_ERROR_STOP=1'];

/** 迁移要执行的文件，按先后。装过工作台的库不重放 01：它把 public 里全部的表授给访客和登录账号，工作台的表也在里面。 */
export async function migrationFiles(workbenchInstalled) {
  const platform = name => resolve(workspaceRoot, 'docker/sql', name);
  const product = name => resolve(directory, 'migrations', name);
  return [
    // 改名升级打头：0.0.30 之前建的本地库还是 rxdb_* 旧名，先原地改名，后面的新名参考 SQL 才不会另建一套空表；
    // 新库与已改名的库上它是空操作。整批同一事务，提交前由它核对 02 / 04 / 权限脚本都已重放
    platform('production/rx-rename-upgrade.sql'),
    ...(workbenchInstalled ? [] : [platform('01-rx-system-tables.sql')]),
    // 旧库缺的系统表和列由这份补：装过工作台的库不重放 01；重放 01 也不会给已有日志的库标上「不用重做」
    platform('production/rx-sync-access-upgrade.sql'),
    platform('02-rx-sync-functions.sql'),
    platform('04-rx-utils-functions.sql'),
    ...(await readdir(resolve(directory, 'migrations')))
      .filter(name => name.endsWith('.sql'))
      .sort()
      .map(product),
    // 照业务表核对日志，对不上才重做，所以排在全部产品迁移之后。
    // 权限脚本在它之后，再放一遍 003 收紧日志表。先后与升级包 40 → 41 相同
    resolve(workspaceRoot, changeLogRebuild),
    platform('production/rx-change-grants.sql'),
    product('003-rx-product-permissions.sql')
  ];
}

/** 全部迁移合成一个事务。重做日志那份和升级包一样，只替人确认媒体的四张表。 */
export async function migrationSql(workbenchInstalled) {
  const rebuild = resolve(workspaceRoot, changeLogRebuild);
  const scripts = await Promise.all(
    (await migrationFiles(workbenchInstalled)).map(async file => {
      const sql = (await readFile(file, 'utf8')).replace(/^\s*(?:BEGIN|COMMIT);\s*$/gm, '');
      return file === rebuild ? confirmReadScopes(sql) : sql;
    })
  );
  return `BEGIN;\n${scripts.join('\n')}\nCOMMIT;`;
}

/** 工作台的安装程序，由 apps/workbench 构建出来。 */
export function workbenchInstaller(root = workspaceRoot) {
  const installer = resolve(root, 'apps/workbench/dist/workbench.mjs');
  if (!existsSync(installer))
    throw new Error('这个库装过工作台，迁移之后要重跑安装。先构建：pnpm nx run aiao-media-workbench:build');
  return installer;
}

async function migrate() {
  const workbenchInstalled =
    (await compose([...psql, '-Atc', "SELECT to_regnamespace('rx_team') IS NOT NULL"], { capture: true })).trim() ===
    't';
  const installer = workbenchInstalled ? workbenchInstaller() : undefined;
  await compose(psql, { input: await migrationSql(workbenchInstalled) });
  if (!installer) return;
  // 刚才的重放把授权函数换回了平台默认，也把停写的权限授了回去，所以安装要在最后
  const { env } = await localEnvironment();
  await run(process.execPath, [installer, 'install'], {
    env: {
      PATH: process.env.PATH,
      ADMIN_OWNER_DATABASE_URL: `postgresql://supabase_admin:${env.POSTGRES_PASSWORD}@127.0.0.1:${env.DB_PORT}/postgres`
    }
  });
}

async function main(action) {
  if (action === 'init') return initialize();
  if (['up', 'studio', 'validate'].includes(action)) await initialize();
  if (action === 'up' || action === 'studio') {
    const profile = action === 'studio' ? ['--profile', 'studio'] : [];
    await compose([...profile, 'up', '-d', '--wait', '--wait-timeout', '180', 'db', 'mail']);
    await syncSupabaseRolePasswords();
    await compose([
      ...profile,
      'up',
      '-d',
      '--force-recreate',
      '--wait',
      '--wait-timeout',
      '180',
      'realtime',
      'auth',
      'rest',
      'functions'
    ]);
    await compose(['run', '--rm', 'kong-config']);
    await compose(['up', '-d', '--no-deps', '--force-recreate', '--wait', '--wait-timeout', '60', 'kong']);
    if (action === 'studio')
      await compose(['--profile', 'studio', 'up', '-d', '--wait', '--wait-timeout', '180', 'meta', 'studio']);
    const { env, url, mailUrl } = await localEnvironment();
    console.log(
      `Supabase API: ${url}\nMailbox: ${mailUrl}${action === 'studio' ? `\nStudio: http://127.0.0.1:${env.STUDIO_PORT}` : ''}`
    );
  } else if (action === 'validate') {
    await compose(['--profile', 'studio', 'config', '--quiet']);
  } else if (action === 'down') {
    await compose(['--profile', 'studio', 'down']);
    console.log('Stopped local Supabase; database volumes retained.');
  } else if (action === 'status') {
    await compose(['--profile', 'studio', 'ps']);
  } else if (action === 'logs' || action === 'logs-follow') {
    await compose(['--profile', 'studio', 'logs', '--tail', '60', ...(action === 'logs-follow' ? ['--follow'] : [])]);
  } else if (action === 'migrate') {
    await migrate();
  } else if (action === 'preview') {
    const { publicEnv, env: local, url } = await localEnvironment();
    const privateConfig = {
      MEDIA_SUPABASE_URL: url,
      MEDIA_SUPABASE_ANON_KEY: local.ANON_KEY,
      MEDIA_SUPABASE_SERVICE_ROLE_KEY: local.SERVICE_ROLE_KEY
    };
    await writeFile(
      resolve(workspaceRoot, 'apps/api/.dev.vars'),
      Object.entries(privateConfig)
        .map(([name, value]) => `${name}=${JSON.stringify(value)}`)
        .join('\n') + '\n',
      { mode: 0o600 }
    );
    await chmod(resolve(workspaceRoot, 'apps/api/.dev.vars'), 0o600);
    const env = { ...process.env, ...publicEnv };
    // Build with the local public Auth settings before starting the production worker.
    // Keep service-role credentials in this Node process and out of the client build.
    await run('pnpm', ['exec', 'nx', 'run', 'aiao-media:package-admin'], {
      env
    });
    await run(
      'pnpm',
      [
        '--dir',
        'apps/api',
        'exec',
        'wrangler',
        'dev',
        '--config',
        'wrangler.json',
        '--env',
        'local-first',
        '--local',
        '--port',
        '4399',
        '--show-interactive-dev-session',
        'false'
      ],
      { env }
    );
  } else if (['serve', 'e2e'].includes(action)) {
    const { publicEnv } = await localEnvironment();
    await run('pnpm', ['exec', 'nx', 'run', action === 'serve' ? 'aiao-media:serve' : 'aiao-media-e2e:supabase-e2e'], {
      env: { ...process.env, ...publicEnv }
    });
  } else
    throw new Error(
      'Expected init, up, studio, validate, down, status, logs, logs-follow, migrate, preview, serve or e2e.'
    );
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main(process.argv[2]).catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
