import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { appendFile, copyFile, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { parseEnv, promisify } from 'node:util';

const run = promisify(execFile);
const source = new URL('../../deploy/self-hosted/compose.yaml', import.meta.url);
const prepareScript = join(import.meta.dirname, 'prepare-self-hosted.mjs');
const fixtures = {
  MEDIA_PUBLIC_HOST: 'media.example.test',
  MEDIA_PUBLIC_HOSTS: 'media.example.test www.media.example.test',
  MEDIA_API_UID: '1000',
  MEDIA_API_GID: '1000',
  POSTGRES_PASSWORD: 'fixture-postgres-password',
  JWT_SECRET: 'fixture-jwt-secret',
  ANON_KEY: 'fixture-anon-key',
  SERVICE_ROLE_KEY: 'fixture-service-role',
  REALTIME_DB_ENC_KEY: 'fixture-db-encryption',
  SECRET_KEY_BASE: 'fixture-secret-key-base',
  SMTP_HOST: 'mail.example.test',
  SMTP_USER: 'fixture-mail-user',
  SMTP_PASS: 'fixture-mail-password',
  SMTP_ADMIN_EMAIL: 'noreply@example.test',
  MEDIA_INSTALLATION_BOOTSTRAP_SECRET: 'fixture-bootstrap-secret',
  MEDIA_WORKBENCH_DB_PASSWORD: 'fixture-workbench-password'
};

/** 解析一个部署目录里的 Compose 配置，包括平时不启动的安装命令。 */
async function composeConfig(directory) {
  const { stdout } = await run('docker', [
    'compose',
    '--env-file',
    join(directory, '.env'),
    '-f',
    join(directory, 'compose.yaml'),
    '--profile',
    'tools',
    'config',
    '--format',
    'json'
  ]);
  return JSON.parse(stdout);
}

/** 仓库里的 Compose 配置，设置用上面那一份，`extra` 是部署的人在 `.env` 里多写的几行。 */
async function configuration(extra = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'aiao-self-hosted-config-'));
  try {
    await copyFile(source, join(directory, 'compose.yaml'));
    await writeFile(
      join(directory, '.env'),
      Object.entries({ ...fixtures, ...extra })
        .map(([key, value]) => `${key}=${value}`)
        .join('\n')
    );
    return await composeConfig(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

/** 真的执行一次准备脚本，写到临时目录。 */
async function withPrepared(work) {
  const parent = await mkdtemp(join(tmpdir(), 'aiao-self-hosted-prepare-'));
  const directory = join(parent, 'self-hosted');
  const prepare = (extra = {}) =>
    run(process.execPath, [prepareScript, directory], {
      env: { PATH: process.env.PATH, AIAO_DEPLOY_ORIGIN: 'https://media.example.test', ...extra }
    });
  try {
    await prepare();
    await work(directory, prepare);
  } finally {
    await rm(parent, { recursive: true, force: true });
  }
}
const readEnv = async directory => parseEnv(await readFile(join(directory, '.env'), 'utf8'));

test('Caddy 同时接收别名并将别名重定向到规范域名', async () => {
  const caddy = await import('node:fs/promises').then(({ readFile }) =>
    readFile(new URL('../../deploy/self-hosted/Caddyfile', import.meta.url), 'utf8')
  );
  assert.match(caddy, /\{\$MEDIA_PUBLIC_HOSTS\} \{/);
  assert.match(caddy, /redir @canonical_redirect https:\/\/\{\$MEDIA_PUBLIC_HOST\}\{uri\} 308/);
});

test('国内部署不注入本地平台配置，模型由后台目录决定', async () => {
  const config = await configuration();
  assert.equal(config.services.api.environment.MEDIA_PLATFORM_MODELS, undefined);
  assert.equal(config.services.api.environment.MEDIA_IMAGE_API_KEY, undefined);
  assert.equal(config.services.api.environment.MEDIA_DATA_DIRECTORY, '/data');
});

test('整台服务器同时接几个任务可以在 .env 里改，不填就交给 API 用默认值', async () => {
  assert.equal((await configuration()).services.api.environment.MEDIA_MAX_CONCURRENT_TASKS, '');
  const { api } = (await configuration({ MEDIA_MAX_CONCURRENT_TASKS: '6' })).services;
  assert.equal(api.environment.MEDIA_MAX_CONCURRENT_TASKS, '6');
});

test('平台配置不能覆盖账号服务凭据、数据目录和公开来源', async () => {
  const config = await configuration({
    MEDIA_SUPABASE_SERVICE_ROLE_KEY: 'unexpected',
    MEDIA_SUPABASE_URL: 'https://unexpected.example.test',
    MEDIA_DATA_DIRECTORY: '/unexpected',
    MEDIA_PUBLIC_ORIGIN: 'https://unexpected.example.test'
  });
  const api = config.services.api.environment;
  assert.equal(api.MEDIA_SUPABASE_SERVICE_ROLE_KEY, fixtures.SERVICE_ROLE_KEY);
  assert.equal(api.MEDIA_SUPABASE_URL, 'http://127.0.0.1:8000');
  assert.equal(api.MEDIA_DATA_DIRECTORY, '/data');
  assert.equal(api.MEDIA_PUBLIC_ORIGIN, 'https://media.example.test');
});

test('命令服务和 API 用同一个镜像，限 256 MB，和数据库在同一内部网络，不发布端口', async () => {
  const { services, networks } = await configuration();
  const { workbench, api, db, caddy } = services;
  assert.equal(workbench.image, api.image);
  assert.equal(Number(workbench.mem_limit), 256 * 1024 * 1024);
  assert.equal(workbench.ports, undefined);
  assert.equal(workbench.network_mode, undefined);
  assert.ok('default' in workbench.networks && 'default' in db.networks);
  // Caddy 用主机网络，靠这个固定地址找到它；这个网络不通外网，上面也只有它
  assert.equal(networks.workbench.internal, true);
  assert.equal(caddy.environment.MEDIA_WORKBENCH_ADDRESS, workbench.networks.workbench.ipv4_address);
  assert.deepEqual(
    Object.keys(services).filter(name => services[name].networks && 'workbench' in services[name].networks),
    ['workbench']
  );
  assert.equal(workbench.read_only, true);
  assert.deepEqual(workbench.cap_drop, ['ALL']);
});

test('命令服务拿不到签名密钥、服务角色密钥和属主口令；安装命令平时不启动，也没有前两样', async () => {
  const { services } = await configuration();
  const values = name => JSON.stringify(services[name]);
  const { JWT_SECRET, SERVICE_ROLE_KEY, POSTGRES_PASSWORD, MEDIA_WORKBENCH_DB_PASSWORD } = fixtures;
  for (const secret of [JWT_SECRET, SERVICE_ROLE_KEY, POSTGRES_PASSWORD])
    assert.ok(!values('workbench').includes(secret), secret);
  for (const secret of [JWT_SECRET, SERVICE_ROLE_KEY]) assert.ok(!values('workbench-install').includes(secret), secret);
  assert.deepEqual(services['workbench-install'].profiles, ['tools']);
  assert.equal(services['workbench-install'].restart, 'no');
  for (const name of Object.keys(services).filter(name => !name.startsWith('workbench')))
    assert.ok(!values(name).includes(MEDIA_WORKBENCH_DB_PASSWORD), name);
});

test('准备脚本：命令服务和一次性安装包分开放，离开仓库也能运行，重跑时清掉旧文件', () =>
  withPrepared(async (directory, prepare) => {
    assert.deepEqual(await readdir(join(directory, 'workbench')), ['server.mjs']);
    const installer = join(directory, 'workbench-install');
    assert.deepEqual((await readdir(installer)).sort(), ['collaboration-schema.json', 'sql', 'workbench.mjs']);
    assert.deepEqual((await readdir(join(installer, 'sql'))).sort(), [
      'collaboration',
      'install-baseline-host.json',
      'team',
      'workbench'
    ]);
    // 只给空环境：能走到「缺哪个变量」就说明没有落下依赖
    for (const [file, args, reason] of [
      ['workbench/server.mjs', [], /缺少环境变量/],
      ['workbench-install/workbench.mjs', ['install'], /缺少环境变量 ADMIN_OWNER_DATABASE_URL/]
    ])
      await assert.rejects(run(process.execPath, [join(directory, file), ...args], { env: {} }), error => {
        assert.match(error.stderr, reason);
        return true;
      });

    await mkdir(join(installer, 'sql/old'));
    await prepare();
    assert.ok(!(await readdir(join(installer, 'sql'))).includes('old'));
  }));

test('准备脚本：部署的人改过的 compose.yaml 和 Caddyfile 不覆盖，新版写在旁边；没改过的不留多余文件', () =>
  withPrepared(async (directory, prepare) => {
    const names = ['compose.yaml', 'Caddyfile'];
    const read = name => readFile(join(directory, name), 'utf8');
    const current = name => readFile(new URL(name, source), 'utf8');
    const leftovers = async () => (await readdir(directory)).filter(name => name.endsWith('.new'));
    await prepare();
    assert.deepEqual(await leftovers(), []);

    for (const name of names) await appendFile(join(directory, name), '# 本机的改动\n');
    const { stdout } = await prepare();
    for (const name of names) {
      assert.equal(await read(name), `${await current(name)}# 本机的改动\n`);
      assert.equal(await read(`${name}.new`), await current(name));
      assert.ok(stdout.includes(`${name}.new`), stdout);
    }

    // 合并完就和新版一样了，旁边那份跟着清掉
    for (const name of names) await copyFile(join(directory, `${name}.new`), join(directory, name));
    await prepare();
    assert.deepEqual(await leftovers(), []);
  }));

test('命令服务的类型检查不往构建目录里写文件，安装包里只有部署要用的', async () => {
  const workbench = new URL('../../apps/workbench/', import.meta.url);
  const { compilerOptions } = JSON.parse(await readFile(new URL('tsconfig.json', workbench), 'utf8'));
  for (const option of ['outDir', 'tsBuildInfoFile'])
    assert.doesNotMatch(compilerOptions[option], /^(\.\/)?dist\b/, option);
});

test('准备脚本：命令服务的数据库口令随机生成；旧部署补上这一项，其余的值不变', () =>
  withPrepared(async (directory, prepare) => {
    const file = join(directory, '.env');
    const first = await readEnv(directory);
    assert.match(first.MEDIA_WORKBENCH_DB_PASSWORD, /^[0-9a-f]{48}$/);
    await prepare();
    assert.deepEqual(await readEnv(directory), first);

    const { MEDIA_WORKBENCH_DB_PASSWORD: password, ...old } = first;
    await writeFile(
      file,
      Object.entries(old)
        .map(([name, value]) => `${name}=${value}\n`)
        .join('')
    );
    await prepare();
    const { MEDIA_WORKBENCH_DB_PASSWORD: added, ...kept } = await readEnv(directory);
    assert.deepEqual(kept, old);
    assert.match(added, /^[0-9a-f]{48}$/);
    assert.notEqual(added, password);
    assert.equal((await stat(file)).mode & 0o777, 0o600);
    const visible = await readFile(join(directory, 'public.env'), 'utf8');
    assert.ok(!visible.includes(added));

    // 填好邮件设置以后，生成的这一套能直接交给 Compose
    await appendFile(
      file,
      ['SMTP_HOST', 'SMTP_USER', 'SMTP_PASS', 'SMTP_ADMIN_EMAIL'].map(name => `${name}=${fixtures[name]}\n`).join('')
    );
    const { services } = await composeConfig(directory);
    assert.ok(services.workbench.environment.ADMIN_DATABASE_URL.includes(added));
    assert.equal(services['workbench-install'].environment.ADMIN_SERVICE_PASSWORD, added);
  }));

test('准备脚本：.env 末尾没有换行时，补上的设置另起一行，不接在发件地址后面', () =>
  withPrepared(async (directory, prepare) => {
    const { MEDIA_PUBLIC_HOSTS: hosts, MEDIA_WORKBENCH_DB_PASSWORD: password, ...old } = await readEnv(directory);
    assert.ok(password);
    const written = { ...old, SMTP_ADMIN_EMAIL: fixtures.SMTP_ADMIN_EMAIL };
    await writeFile(
      join(directory, '.env'),
      Object.entries(written)
        .map(([name, value]) => `${name}=${value}`)
        .join('\n')
    );
    await prepare();
    const { MEDIA_WORKBENCH_DB_PASSWORD: added, ...kept } = await readEnv(directory);
    assert.deepEqual(kept, { ...written, MEDIA_PUBLIC_HOSTS: hosts });
    assert.match(added, /^[0-9a-f]{48}$/);
  }));

test('准备脚本：重跑时没写别名就沿用已有的，写了空的才去掉', () =>
  withPrepared(async (directory, prepare) => {
    const hosts = async () => (await readEnv(directory)).MEDIA_PUBLIC_HOSTS;
    assert.equal(await hosts(), 'media.example.test');
    await prepare({ AIAO_DEPLOY_ALIASES: 'www.example.test, old.example.test' });
    assert.equal(await hosts(), 'media.example.test www.example.test old.example.test');
    await prepare();
    assert.equal(await hosts(), 'media.example.test www.example.test old.example.test');
    await prepare({ AIAO_DEPLOY_ALIASES: '' });
    assert.equal(await hosts(), 'media.example.test');
    await prepare();
    assert.equal(await hosts(), 'media.example.test');
  }));
