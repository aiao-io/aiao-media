import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { cp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { createServer, request } from 'node:http';
import { resolve } from 'node:path';
import { startNodeServer } from '../../apps/api/dist-node/server.mjs';
import { prepareMediaRuntimeRole } from '../../apps/api/dist-node/sso-role.mjs';
import { savedTask } from './task-rehearsal.mjs';

/** 只在隔离测试栈把 fixture publishable key 映射为旧版测试网关的匿名 Key。 */
function gateway(env) {
  const server = createServer((parent, output) => {
    if (parent.headers.apikey !== 'sb_publishable_fixture') return output.writeHead(403).end('{}');
    const upstream = new URL(parent.url, env.url);
    const headers = { ...parent.headers, host: upstream.host, apikey: env.env.ANON_KEY };
    if (headers.authorization === 'Bearer sb_publishable_fixture') headers.authorization = `Bearer ${env.env.ANON_KEY}`;
    const proxy = request(upstream, { method: parent.method, headers }, reply => {
      output.writeHead(reply.statusCode, reply.headers);
      reply.pipe(output);
    });
    proxy.on('error', () => output.writeHead(502).end('{}'));
    parent.pipe(proxy);
  });
  server.listen(0, '127.0.0.1');
  return server;
}

export async function verifyMediaRuntime({
  env,
  db,
  app,
  client,
  publicOrigin,
  media,
  resumed,
  other,
  central,
  outsider,
  user,
  task,
  deviceToken
}) {
  const server = gateway(env);
  await once(server, 'listening');
  let runtime;
  try {
    const root = resolve(env.directory, 'runtime');
    await mkdir(root, { recursive: true, mode: 0o700 });
    const config = resolve(root, 'sso.json');
    const adminDatabase = resolve(root, 'admin-db-url');
    const database = resolve(root, 'db-url');
    await writeFile(
      adminDatabase,
      `postgresql://supabase_admin:${env.env.POSTGRES_PASSWORD}@127.0.0.1:${env.env.DB_PORT}/postgres`,
      { mode: 0o600 }
    );
    const provision = {
      MEDIA_SSO_ADMIN_DATABASE_FILE: adminDatabase,
      MEDIA_SSO_DATABASE_FILE: database,
      MEDIA_PLATFORM_APP_ID: app,
      MEDIA_OAUTH_CLIENT_ID: client
    };
    await assert.rejects(prepareMediaRuntimeRole({ ...provision, MEDIA_OAUTH_CLIENT_ID: undefined }), /OAuth client/);
    await assert.rejects(
      prepareMediaRuntimeRole({ ...provision, MEDIA_OAUTH_CLIENT_ID: randomUUID() }),
      /active registered app/
    );
    assert.equal((await db.query("SELECT 1 FROM pg_roles WHERE rolname='media_sso_login'")).rowCount, 0);
    await assert.rejects(readFile(database), { code: 'ENOENT' });
    const role = await prepareMediaRuntimeRole(provision);
    const original = await readFile(role.databaseFile, 'utf8');
    await prepareMediaRuntimeRole(provision);
    assert.equal(await readFile(role.databaseFile, 'utf8'), original);
    await writeFile(
      config,
      JSON.stringify({
        mode: 'platform-sso',
        appId: app,
        url: 'https://identity.example.test',
        anonKey: 'sb_publishable_fixture',
        oauthClientId: client,
        loginUrl: 'https://login.example.test/',
        exchangeUrl: `https://api.example.test/v1/apps/${app}/exchange`,
        redirectUris: [`${publicOrigin}/auth/callback`, `${publicOrigin}/admin/auth/callback`]
      }),
      { mode: 0o600 }
    );
    const settings = {
      MEDIA_PUBLIC_ORIGIN: publicOrigin,
      MEDIA_SSO_CONFIG: config,
      MEDIA_SSO_DATABASE_FILE: database,
      MEDIA_SSO_GATEWAY_URL: `http://127.0.0.1:${server.address().port}`,
      MEDIA_DATA_DIRECTORY: resolve(root, 'tasks'),
      PORT: '0'
    };
    await assert.rejects(startNodeServer({ ...settings, MEDIA_SUPABASE_SERVICE_ROLE_KEY: 'not-allowed' }), /forbids/);
    await assert.rejects(startNodeServer({ ...settings, MEDIA_SSO_ADMIN_DATABASE_FILE: adminDatabase }), /forbids/);
    const persisted = await savedTask(settings.MEDIA_DATA_DIRECTORY, task, user, deviceToken);
    runtime = await startNodeServer(settings);
    if (!runtime.server.listening) await once(runtime.server, 'listening');
    const local = `http://127.0.0.1:${runtime.server.address().port}`;
    assert.equal((await fetch(`${local}/api/health`)).status, 200);
    const installation = await (await fetch(`${local}/api/installation`)).json();
    assert.equal(installation.business, true);
    assert.equal(installation.auth.url, 'https://identity.example.test');
    assert.equal((await fetch(`${local}/api/admin/login`, { method: 'POST' })).status, 404);
    assert.equal((await fetch(`${local}/api/installation`, { method: 'POST' })).status, 405);
    for (const token of [central, other])
      assert.equal(
        (await fetch(`${local}/api/credits`, { headers: { authorization: `Bearer ${token}` } })).status,
        403
      );
    const credits = await fetch(`${local}/api/credits`, { headers: { authorization: `Bearer ${media}` } });
    assert.equal(credits.status, 200);
    assert.equal((await credits.json()).account.balance, 22);
    await persisted.verify(local, publicOrigin, media, outsider, other);
    await runtime.close();
    runtime = undefined;
    const restored = resolve(root, 'restored-tasks');
    await cp(settings.MEDIA_DATA_DIRECTORY, restored, { recursive: true, errorOnExist: true, force: false });
    runtime = await startNodeServer({ ...settings, MEDIA_DATA_DIRECTORY: restored });
    if (!runtime.server.listening) await once(runtime.server, 'listening');
    await persisted.verify(`http://127.0.0.1:${runtime.server.address().port}`, publicOrigin, resumed, outsider, other);
    console.log('隔离任务冷恢复：两次独立 OAuth 会话续接、结果一致、缺少任一凭据或非所有者拒绝');
    const ledger = (await db.query('select balance from public.media_credit_accounts where user_id=$1', [user]))
      .rows[0];
    assert.equal(ledger.balance, 22);
    assert.equal(
      (await db.query('select state from public.media_credit_reservations where task_id=$1', [task])).rows[0].state,
      'charged'
    );
    await assert.rejects(readFile(resolve(settings.MEDIA_DATA_DIRECTORY, 'installation.sqlite')), { code: 'ENOENT' });
    console.log('Media 业务进程：专用数据库角色准备、启动、积分隔离及旧管理路径拒绝通过');
  } finally {
    try {
      await runtime?.close();
    } finally {
      server.close();
    }
  }
}
