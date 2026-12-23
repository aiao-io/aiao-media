/**
 * 验收用的一次性环境：随机项目名和端口的一套 Supabase（真的账号服务、PostgREST、Realtime），
 * 加上构建好的部署命令和命令服务。跑完连数据卷一起删掉，不碰开发用的那一套。
 */
import { createClient } from '@supabase/supabase-js';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { join, resolve } from 'node:path';
import { after, before, test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import pg from 'pg';
import { storageAcceptanceEnvironment } from '../../../../scripts/supabase/storage-acceptance-environment.mjs';
import api from '../../../api/src/local-first-worker.ts';
import { EditorClient, readPullRevision, readTrunk } from '../../src/editor-client.ts';

export const root = resolve(import.meta.dirname, '../../../..');
const dist = join(root, 'apps/workbench/dist');
export const teamId = 'aiao-media';
export const roles = {
  admin: ['read', 'edit', 'comment', 'review', 'merge', 'manage'],
  merger: ['read', 'edit', 'comment', 'review', 'merge'],
  editor: ['read', 'edit', 'comment'],
  reviewer: ['read', 'comment', 'review'],
  viewer: ['read']
};

const environment = await storageAcceptanceEnvironment('http://127.0.0.1:4302', { storage: false });
const { env, url } = environment;
/** 网关的地址和各个密钥。只留在本进程，不写进输出。 */
export const supabase = { url, env };
export const databaseUrl = (user, password) => `postgresql://${user}:${password}@127.0.0.1:${env.DB_PORT}/postgres`;
const ownerUrl = databaseUrl('supabase_admin', env.POSTGRES_PASSWORD);
export const owner = new pg.Pool({ connectionString: ownerUrl, max: 3 });
export const rows = async (sql, params) => (await owner.query(sql, params)).rows;
/** 第一行第一列。 */
export const value = async (sql, params) => Object.values((await rows(sql, params))[0] ?? {})[0];

const options = { auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false } };
export const anonymous = createClient(url, env.ANON_KEY, options);
/** 服务角色：只用来建账号，和验证停写对它也有效。部署命令和命令服务都拿不到它。 */
export const serviceRole = createClient(url, env.SERVICE_ROLE_KEY, options);

let failed = false;
/** 一条验收检查，名字以故事和验收编号开头。 */
export const check = (name, work) =>
  test(name, { timeout: 180_000 }, async context => {
    try {
      await work(context);
    } catch (error) {
      failed = true;
      throw error;
    }
  });

const services = new Set();
before(async () => {
  try {
    await environment.start();
  } catch (error) {
    console.error(
      (await readFile(join(environment.directory, 'compose.log'), 'utf8')).split('\n').slice(-60).join('\n')
    );
    throw error;
  }
});
after(async () => {
  if (failed) for (const service of services) console.error(service.output());
  for (const service of services) await service.stop();
  await Promise.all([anonymous, serviceRole, ...people.map(person => person.client)].map(c => c.removeAllChannels()));
  await owner.end();
  try {
    await environment.close();
  } finally {
    await rm(environment.directory, { recursive: true, force: true });
  }
});

/** 起一个子进程，只给列出来的环境变量：少了哪个、不该要哪个，一跑就知道。 */
function start(file, args, settings) {
  const child = spawn(process.execPath, [file, ...args], {
    env: { PATH: process.env.PATH, ...settings },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let output = '';
  for (const stream of [child.stdout, child.stderr]) stream.setEncoding('utf8').on('data', text => (output += text));
  return { child, output: () => output, exited: once(child, 'close').then(([code]) => code) };
}

/** 执行一条部署命令，返回退出码和输出。 */
export async function command(args, settings = {}) {
  const { exited, output } = start(join(dist, 'workbench.mjs'), args.split(' '), {
    ADMIN_OWNER_DATABASE_URL: ownerUrl,
    ...settings
  });
  return { code: await exited, output: output() };
}
/** 执行一条应当成功的部署命令，返回输出。 */
export async function run(args, settings) {
  const { code, output } = await command(args, settings);
  assert.equal(code, 0, output);
  return output;
}
/** 执行一条应当被拒绝的部署命令，返回输出。 */
export async function refusedRun(args, settings) {
  const { code, output } = await command(args, settings);
  assert.equal(code, 1, output);
  return output;
}

/** 命令服务的数据库口令，验收开始时随机生成。 */
export const servicePassword = randomUUID();
export const serviceDatabase = databaseUrl('admin_collaboration', servicePassword);
export async function freePort() {
  const server = createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  server.close();
  await once(server, 'close');
  return port;
}
const serviceSettings = async () => ({
  SUPABASE_URL: url,
  SUPABASE_ANON_KEY: env.ANON_KEY,
  ADMIN_DATABASE_URL: serviceDatabase,
  ADMIN_ALLOWED_ORIGINS: 'http://127.0.0.1:4302',
  ADMIN_API_PORT: String(await freePort())
});

/** 启动命令服务；没起来时返回它的退出码和输出。 */
export async function launch(settings = {}) {
  const given = { ...(await serviceSettings()), ...settings };
  const { child, exited, output } = start(join(dist, 'server.mjs'), [], given);
  const base = `http://127.0.0.1:${given.ADMIN_API_PORT}/collaboration-api`;
  let code;
  void exited.then(value => (code = value ?? -1));
  // 健康检查还要看 Supabase 通不通，这里只等它开始监听
  while (code === undefined && !output().includes('工作台命令服务已启动')) await delay(50);
  const service = {
    base,
    code,
    output,
    async stop() {
      services.delete(service);
      if (code !== undefined) return code;
      child.kill('SIGTERM');
      return exited;
    }
  };
  if (code === undefined) services.add(service);
  return service;
}

/** 正在使用的命令服务。各个检查都经它发命令，换掉以后不用改检查。 */
export const current = { service: undefined };
export async function restart() {
  await current.service?.stop();
  current.service = await launch();
  assert.equal(current.service.code, undefined, current.service.output());
}
/** 直接向命令服务发请求，不经过编辑者。 */
export const request = (path, token, base = current.service.base) =>
  fetch(`${base}/${path}`, { headers: token ? { authorization: `Bearer ${token}` } : {} });
export const workbenchPath = `teams/${teamId}/apps/media/workbench`;

const people = [];
/** 真的账号：经账号服务建好并登录。`confirmed: false` 时邮箱没验证，登录不了。 */
export async function account(name, { confirmed = true } = {}) {
  const email = `${name}-${randomUUID().slice(0, 8)}@example.test`;
  const password = randomUUID();
  const created = await serviceRole.auth.admin.createUser({ email, password, email_confirm: confirmed });
  assert.ifError(created.error);
  const person = { name, id: created.data.user.id, email, password, client: createClient(url, env.ANON_KEY, options) };
  if (confirmed) {
    person.token = await signIn(person);
    people.push(person);
  }
  return person;
}
/** 用邮箱和密码登录，返回新的令牌。 */
export async function signIn({ client, email, password }) {
  const { data, error } = await client.auth.signInWithPassword({ email, password });
  assert.ifError(error);
  return data.session.access_token;
}
/** 停用或恢复一个账号对媒体的访问，和运营页改的是同一张表。 */
export const setDisabled = ({ id }, disabled) =>
  owner.query(
    `INSERT INTO public.media_accounts (user_id, disabled) VALUES ($1, $2)
     ON CONFLICT (user_id) DO UPDATE SET disabled = excluded.disabled`,
    [id, disabled]
  );

/** 调一个公开函数，返回结果；被拒绝时抛出 PostgREST 的错误，带上状态码。 */
export async function rpc({ client }, name, args = {}) {
  const { data, error, status } = await client.rpc(name, args);
  if (error) throw Object.assign(new Error(error.message), { ...error, status });
  return data;
}
/** 没有权限：数据库报 42501，PostgREST 对登录账号回 403。 */
export const denied = { code: '42501', status: 403 };
export async function setPermissions(caller, target, permissions, team = teamId) {
  const generation =
    (await value('SELECT generation FROM rx_team.members WHERE team_id = $1 AND user_id = $2', [team, target.id])) ?? 0;
  return rpc(caller, 'rx_team_set_permissions', {
    p_team_id: team,
    p_user_id: target.id,
    p_permissions: permissions,
    p_expected_generation: generation
  });
}
export const addMember = (caller, target, permissions) =>
  rpc(caller, 'media_console_add_member', { p_target: target.id, p_permissions: permissions });
export const adjustCredits = (caller, target = caller) =>
  rpc(caller, 'media_console_credit_adjust', {
    p_target: target.id,
    p_delta: 5,
    p_reason: '验收',
    p_request_id: randomUUID()
  });
export const isAdministrator = ({ id }) =>
  value('SELECT enabled FROM public.media_admin_memberships WHERE user_id = $1', [id]);

/** 能不能订阅团队的私有频道。 */
export async function canSubscribe({ client, token }) {
  await client.realtime.setAuth(token);
  const channel = client.channel(`rx:team:${teamId}`, { config: { private: true } });
  try {
    return await new Promise(done => {
      channel.subscribe(status => {
        if (status === 'SUBSCRIBED') done(true);
        else if (status !== 'CLOSED') done(false);
      });
    });
  } finally {
    await client.removeChannel(channel);
  }
}

/** 某个账号的编辑者，命令走真的命令服务，主干经 PostgREST 读。 */
export function editor({ id, token }, team = teamId) {
  const client = new EditorClient({ commands: current.service.base, teamId: team, userId: id, token });
  const reading = { supabaseUrl: url, supabaseKey: env.ANON_KEY, teamId: team, token };
  const trunk = () => readTrunk(reading);
  return {
    client,
    trunk,
    latest: async () => (await trunk()).at(-1),
    pullRevision: pullId => readPullRevision(reading, pullId),
    /** 从最新的主干开一条分支，按标识改几条模板并推送。值为 null 是删除。 */
    async edit(title, changes) {
      const branch = client.branch(title, (await trunk()).at(-1));
      const records = new Map(branch.records);
      const idOf = key => [...records].find(([, fields]) => fields.key === key)?.[0];
      // 先找好记录再改：互换标识时，改完第一条就分不清了
      for (const [record, fields] of Object.entries(changes).map(([key, fields]) => [
        idOf(key) ?? randomUUID(),
        fields
      ]))
        if (fields) records.set(record, { ...records.get(record), ...fields });
        else records.delete(record);
      await client.push(branch, records, title);
      return branch;
    }
  };
}

/** 去掉几个键，比较「别的都没变」时用。 */
export const without = (object, ...names) =>
  Object.fromEntries(Object.entries(object).filter(([name]) => !names.includes(name)));
/** 公开目录的内容，不看修订号和更新日期。 */
export const contentOf = templates =>
  Object.fromEntries(Object.entries(templates).map(([key, item]) => [key, without(item, 'revision', 'updatedAt')]));

/** 访客看到的模板：执行 API 自己的代码读 `/api/templates`。返回标识到 `{ revision, ...内容 }`。 */
export async function publicTemplates() {
  const response = await api.fetch(new Request('http://127.0.0.1:4300/api/templates'), {
    MEDIA_SUPABASE_URL: url,
    MEDIA_SUPABASE_ANON_KEY: env.ANON_KEY
  });
  assert.equal(response.status, 200);
  const { templates } = await response.json();
  return Object.fromEntries(templates.map(({ template, revision }) => [template.id, { revision, ...template }]));
}
