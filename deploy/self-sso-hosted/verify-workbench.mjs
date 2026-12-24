import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { accessOf, noAccess } from '../../apps/workbench/test/stack/access.mjs';
import { openDesk } from '../../apps/workbench/test/stack/desk.ts';
import { channelStatus } from './verify-data.mjs';

const dist = resolve(import.meta.dirname, '../../apps/workbench/dist');
const teamId = 'media-verify';

function start(file, args, settings) {
  const child = spawn(process.execPath, [resolve(dist, file), ...args], {
    env: { PATH: process.env.PATH, ...settings },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let output = '';
  for (const stream of [child.stdout, child.stderr]) stream.setEncoding('utf8').on('data', text => (output += text));
  return { child, output: () => output, exited: once(child, 'close').then(([code]) => code) };
}
async function freePort() {
  const server = createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  server.close();
  return port;
}

/**
 * 用部署命令装好工作台、初始化、启动命令服务，再拿平台真的发出的令牌逐个试。
 *
 * `media` 是首名管理员从媒体登录的令牌；`refused` 是不能用的几种，名字对应令牌；`colleague` 的平台权限都有，只是没加为成员。
 * `disable` 和 `enable` 收回、恢复平台的管理权限。
 */
export async function verifyWorkbench({ env, db, user, media, refused, colleague, disable, enable }) {
  const directory = resolve(env.directory, 'workbench');
  await mkdir(directory, { mode: 0o700 });
  const keepSecret = async (name, text) => {
    const file = resolve(directory, name);
    await writeFile(file, text, { mode: 0o600 });
    return file;
  };
  const password = randomUUID();
  const url = (role, secret) => `postgresql://${role}:${secret}@127.0.0.1:${env.env.DB_PORT}/postgres`;
  const ownerFile = await keepSecret('owner', url('supabase_admin', env.env.POSTGRES_PASSWORD));
  const serviceFile = await keepSecret('service', url('admin_collaboration', password));
  const passwordFile = await keepSecret('password', password);
  const command = async (name, settings) => {
    const { exited, output } = start('workbench.mjs', [name], {
      ADMIN_OWNER_DATABASE_URL_FILE: ownerFile,
      ...settings
    });
    assert.equal(await exited, 0, output());
  };
  await command('install');
  await command('service-password', { ADMIN_SERVICE_PASSWORD_FILE: passwordFile });
  await command('init', {
    ADMIN_TEAM_ID: teamId,
    ADMIN_INITIAL_USER_ID: user,
    MEDIA_WORKBENCH_ENVIRONMENT: 'test',
    ADMIN_DATABASE_URL_FILE: serviceFile
  });

  const port = await freePort();
  const service = start('server.mjs', [], {
    SUPABASE_URL: env.url,
    SUPABASE_ANON_KEY: env.env.ANON_KEY,
    ADMIN_DATABASE_URL_FILE: serviceFile,
    ADMIN_ALLOWED_ORIGINS: 'https://studio.example.test',
    ADMIN_API_PORT: String(port)
  });
  const commands = `http://127.0.0.1:${port}/collaboration-api`;
  try {
    while (service.child.exitCode === null && !service.output().includes('工作台命令服务已启动')) await delay(50);
    assert.equal((await fetch(`${commands}/health`)).status, 200, service.output());
    const desk = openDesk({
      commands,
      supabaseUrl: env.url,
      supabaseKey: env.env.ANON_KEY,
      teamId,
      userId: user,
      token: media
    });
    // 先有一条分支，不然谁都读不到分支
    await desk.edit('对照用的分支', { ceramic: { name: '还没合并' } });

    const access = async token => {
      const { rows } = await db.query('SELECT user_id AS id, permissions, generation FROM rx_team.members');
      return accessOf({
        url: env.url,
        key: env.env.ANON_KEY,
        token,
        commands,
        teamId,
        target: rows[0],
        joins: async () => (await channelStatus(env, token, `rx:team:${teamId}`)) === 'ok'
      });
    };
    const usable = async () => {
      const { tasks, records, ...rest } = await access(media);
      assert.ok(tasks > 0 && records > 0);
      assert.deepEqual(rest, { account: 'admin', members: 1, channel: true, service: 200, permissions: null });
    };
    await usable();
    for (const [name, token] of Object.entries(refused)) assert.deepEqual(await access(token), noAccess, name);
    assert.deepEqual(await access(colleague), { ...noAccess, account: null });
    await disable();
    assert.deepEqual(await access(media), noAccess);
    await enable();
    await usable();
  } finally {
    service.child.kill('SIGTERM');
    await service.exited;
  }
  console.log('工作台：真的平台令牌里，只有本应用、本组织、有管理权限的成员进得来；其余几种和撤权以后都进不来');
}
