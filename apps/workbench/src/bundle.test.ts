import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { fixture, serveDatabase } from '../test/database.ts';
import { serveRest } from '../test/rest.ts';
import { serviceSettings } from '../test/stack.ts';

interface Finished {
  readonly code: number;
  readonly output: string;
}
const node = (args: string[], env: NodeJS.ProcessEnv = {}) =>
  new Promise<Finished>(done => {
    // 不继承本机的环境变量，缺了哪一项当场就会报出来
    execFile(process.execPath, args, { env }, (error, stdout, stderr) =>
      done({ code: error ? Number(error.code) : 0, output: stdout + stderr })
    );
  });

async function freePort(): Promise<number> {
  const server = createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;
  server.close();
  await once(server, 'close');
  return port;
}

// 放到仓库外面运行：漏打包的依赖和漏复制的文件在这里找不到
test('构建产物离开仓库也能安装、初始化、启动，收到停止信号后正常退出', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'aiao-media-workbench-dist-'));
  const database = await serveDatabase(await fixture.mediaProject());
  const rest = await serveRest(database);
  try {
    const built = await node([resolve(import.meta.dirname, '../scripts/build.mjs'), directory]);
    assert.equal(built.code, 0, built.output);
    assert.deepEqual((await readdir(directory)).sort(), [
      'collaboration-schema.json',
      'server.mjs',
      'sql',
      'workbench.mjs'
    ]);

    const secretFile = join(directory, 'owner-url');
    await writeFile(secretFile, `${database.url('postgres')}\n`, { mode: 0o600 });
    const cli = (command: string, env: NodeJS.ProcessEnv = {}) =>
      node([join(directory, 'workbench.mjs'), command], { ADMIN_OWNER_DATABASE_URL_FILE: secretFile, ...env });
    const settings = serviceSettings(database, rest.url);

    const early = await node([join(directory, 'server.mjs')], settings);
    assert.equal(early.code, 1);
    assert.match(early.output, /由 install 建好/);

    const installed = await cli('install');
    assert.equal(installed.code, 0, installed.output);
    const password = await cli('service-password', { ADMIN_SERVICE_PASSWORD: 'unused' });
    assert.equal(password.code, 0, password.output);
    const admin = await database.exclusive(db => fixture.account(db, 'admin'));
    const initialized = await cli('init', {
      ADMIN_DATABASE_URL: settings['ADMIN_DATABASE_URL'],
      ADMIN_TEAM_ID: 'aiao-media',
      ADMIN_INITIAL_USER_ID: admin,
      MEDIA_WORKBENCH_ENVIRONMENT: 'test'
    });
    assert.equal(initialized.code, 0, initialized.output);
    assert.match(initialized.output, /导入了 11 条模板/);
    const refused = await cli('unknown');
    assert.equal(refused.code, 1);
    assert.match(refused.output, /^用法：/);

    const port = await freePort();
    const server = spawn(process.execPath, [join(directory, 'server.mjs')], {
      env: { ...settings, ADMIN_API_PORT: String(port) },
      stdio: ['ignore', 'pipe', 'inherit']
    });
    try {
      const [line] = (await once(server.stdout, 'data')) as [Buffer];
      assert.match(String(line), new RegExp(`127\\.0\\.0\\.1:${port}`));
      assert.equal((await fetch(`http://127.0.0.1:${port}/collaboration-api/health`)).status, 200);
      server.kill('SIGTERM');
      const [code] = (await once(server, 'exit')) as [number | null];
      assert.equal(code, 0);
    } finally {
      server.kill('SIGKILL');
    }

    // 长期运行的那一个里没有要属主权限的命令
    assert.doesNotMatch(await readFile(join(directory, 'server.mjs'), 'utf8'), /ADMIN_OWNER_DATABASE_URL/);
  } finally {
    await rest.close();
    await database.close();
    await rm(directory, { recursive: true, force: true });
  }
});
