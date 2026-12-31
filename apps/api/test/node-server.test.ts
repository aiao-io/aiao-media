import { createRelayTaskToken, relayTaskTokenHash } from '@aiao-media/api-contracts';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { startNodeServer } from '../src/node-server.ts';
import { startSsoPreview } from '../src/sso-preview.ts';

test('HTTP 桥接保留任务响应，优雅退出等待长轮询后才关闭数据库', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'aiao-node-http-'));
  await mkdir(join(directory, 'tasks'));
  const id = crypto.randomUUID();
  const token = createRelayTaskToken();
  const db = new DatabaseSync(join(directory, 'tasks', `${id}.sqlite`));
  db.exec(
    'CREATE TABLE relay_task (task_id TEXT PRIMARY KEY, token_hash TEXT, fingerprint TEXT, status TEXT, upstream_status INTEGER, created_at INTEGER, updated_at INTEGER)'
  );
  db.prepare('INSERT INTO relay_task VALUES (?,?,?,?,NULL,?,?)').run(
    id,
    await relayTaskTokenHash(token),
    'fingerprint',
    'dispatched',
    Date.now(),
    Date.now()
  );
  db.exec('CREATE TABLE relay_alarm (id INTEGER PRIMARY KEY, at INTEGER)');
  db.prepare('INSERT INTO relay_alarm VALUES (1,?)').run(Date.now() + 210_000);
  db.close();
  const app = await startNodeServer({
    MEDIA_DATA_DIRECTORY: directory,
    MEDIA_PUBLIC_ORIGIN: 'https://media.example.test',
    PORT: '0'
  });
  try {
    if (!app.server.listening) await once(app.server, 'listening');
    const address = app.server.address();
    assert.ok(address && typeof address !== 'string');
    const origin = `http://127.0.0.1:${address.port}`;
    assert.deepEqual(await (await fetch(`${origin}/api/health`)).json(), { ok: true });
    assert.equal((await fetch(`${origin}/api/admin/session`)).status, 401);
    const incoming = once(app.server, 'request');
    const waiting = fetch(`${origin}/api/relay/tasks/${id}?wait=25`, { headers: { 'x-relay-task-token': token } });
    await incoming;
    // 换版本时先等生成任务做完；这段时间查询照常，不能把端口先关了
    const drain = app.runtime.drain.bind(app.runtime);
    let served = 0;
    app.runtime.drain = async () => {
      if (!served) served = (await fetch(`${origin}/api/health`)).status;
      await drain();
    };
    const started = Date.now();
    await app.close();
    assert.equal(served, 200);
    // 长轮询最多等 25 秒，退出时马上回它现状，不拖着新版本
    assert.ok(Date.now() - started < 5000);
    const response = await waiting;
    assert.equal(response.status, 200);
    assert.equal(((await response.json()) as { status: string }).status, 'dispatched');
  } finally {
    if (app.server.listening) await app.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('整台服务器同时接几个任务由部署配置决定，填错了不启动', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'aiao-node-total-'));
  const environment = { MEDIA_DATA_DIRECTORY: directory, MEDIA_PUBLIC_ORIGIN: 'https://media.example.test', PORT: '0' };
  /** 正文一直不结束的接单请求：占着一个位置，不用真的生成。 */
  const accepted = async (value: string | undefined, requests: number) => {
    const app = await startNodeServer({ ...environment, MEDIA_MAX_CONCURRENT_TASKS: value });
    const bodies: ReadableStreamDefaultController[] = [];
    const answers = Array.from({ length: requests }, () => {
      const init = {
        method: 'PUT',
        headers: { authorization: 'Bearer fixture', 'x-media-result-bytes': '1' },
        body: new ReadableStream({ start: controller => void bodies.push(controller) }),
        duplex: 'half'
      };
      return app.runtime.fetch(crypto.randomUUID(), new Request('https://relay-task.internal/', init)).then(
        response => response.status,
        () => 0
      );
    });
    await new Promise(resolve => setTimeout(resolve, 20));
    for (const body of bodies) body.error(new Error('fixture stopped'));
    const refused = (await Promise.all(answers)).filter(status => status === 429).length;
    await app.close();
    return requests - refused;
  };
  try {
    for (const value of ['0', '-1', '1.5', 'many', '1e3', ' 3', '9'.repeat(20)])
      await assert.rejects(
        startNodeServer({ ...environment, MEDIA_MAX_CONCURRENT_TASKS: value }),
        /MEDIA_MAX_CONCURRENT_TASKS must be a positive integer/,
        value
      );
    assert.equal(await accepted('5', 7), 5);
    assert.equal(await accepted('10000', 7), 7);
    // Compose 里没有填的变量传进来是空的
    const standard = await accepted(undefined, 7);
    assert.ok(standard > 0 && standard < 7);
    assert.equal(await accepted('', 7), standard);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('自托管首次安装持久化配置，服务重启后只能登录且公开地址不泄露内部 Supabase 地址', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'aiao-node-installation-'));
  const origin = 'https://media.example.test';
  const actor = crypto.randomUUID();
  const actualFetch = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', async (url: string | URL | Request, init?: RequestInit) => {
    const target = new URL(url instanceof Request ? url.url : url);
    if (target.origin !== 'https://supabase.example.test') return actualFetch(url, init);
    const path = target.pathname;
    if (path.endsWith('/settings')) return Response.json({});
    if (path.endsWith('/media_installation_state')) return Response.json([]);
    if (path.endsWith('/media_admin_memberships')) return Response.json([]);
    if (path.endsWith('/admin/users') || path.endsWith('/user')) return Response.json({ id: actor });
    if (path.endsWith('/token'))
      return Response.json({ access_token: 'session-token', expires_in: 3600, user: { id: actor } });
    if (path.endsWith('/media_bootstrap_admin')) return Response.json(actor);
    if (path.endsWith('/media_admin_authorized')) return Response.json(true);
    throw new Error('Unexpected upstream request');
  });
  const environment = {
    MEDIA_DATA_DIRECTORY: directory,
    MEDIA_PUBLIC_ORIGIN: origin,
    PORT: '0',
    MEDIA_SUPABASE_URL: 'https://supabase.example.test',
    MEDIA_SUPABASE_ANON_KEY: 'sb_publishable_fixture',
    MEDIA_SUPABASE_SERVICE_ROLE_KEY: 'private-service-key',
    MEDIA_INSTALLATION_BOOTSTRAP_SECRET: 'bootstrap-secret-fixture-32-chars!!'
  };
  let app = await startNodeServer(environment);
  const address = async () => {
    if (!app.server.listening) await once(app.server, 'listening');
    const current = app.server.address();
    assert.ok(current && typeof current !== 'string');
    return `http://127.0.0.1:${current.port}`;
  };
  const setup = (base: string) =>
    actualFetch(`${base}/api/installation`, {
      method: 'POST',
      headers: { origin, 'content-type': 'application/json' },
      body: JSON.stringify({
        email: 'owner@example.test',
        password: 'a-long-owner-password',
        bootstrapSecret: environment.MEDIA_INSTALLATION_BOOTSTRAP_SECRET
      })
    });
  try {
    assert.equal(
      ((await (await actualFetch(`${await address()}/api/installation`)).json()) as { initialized: boolean })
        .initialized,
      false
    );
    assert.equal((await setup(await address())).status, 200);
    await app.close();
    app = await startNodeServer(environment);
    const base = await address();
    const state = (await (await actualFetch(`${base}/api/installation`)).json()) as {
      initialized: boolean;
      auth: { url: string };
    };
    assert.equal(state.initialized, true);
    assert.equal(state.auth.url, origin);
    assert.equal((await setup(base)).status, 409);
    const signedIn = await fetch(`${environment.MEDIA_SUPABASE_URL}/auth/v1/token?grant_type=password`, {
      method: 'POST',
      headers: { apikey: environment.MEDIA_SUPABASE_ANON_KEY, 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'owner@example.test', password: 'a-long-owner-password' })
    });
    const { access_token: token } = (await signedIn.json()) as { access_token: string };
    const session = await actualFetch(`${base}/api/admin/session`, { headers: { authorization: `Bearer ${token}` } });
    assert.equal(session.status, 200);
    assert.deepEqual(await session.json(), { actorId: actor });
    assert.equal((await stat(join(directory, 'installation.sqlite'))).mode & 0o777, 0o600);
  } finally {
    await app.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('SSO 预发只公开动态身份配置，不初始化旧账号服务或处理旧业务请求', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'aiao-platform-preview-'));
  const origin = 'https://media.example.test';
  const configPath = join(directory, 'sso.json');
  const sso = {
    mode: 'platform-sso',
    appId: 'aiao-media',
    url: 'https://identity.example.test',
    anonKey: 'sb_publishable_fixture',
    loginUrl: 'https://login.example.test/',
    exchangeUrl: 'https://api.example.test/v1/apps/aiao-media/exchange',
    oauthClientId: '00000000-0000-4000-8000-000000000001',
    redirectUris: [`${origin}/auth/callback`, `${origin}/admin/auth/callback`]
  };
  await writeFile(configPath, JSON.stringify({ ...sso, icpFiling: '京ICP备12345678号-1' }));
  const env = { MEDIA_SSO_PREVIEW_CONFIG: configPath, MEDIA_PUBLIC_ORIGIN: origin, PORT: '0' };
  try {
    await assert.rejects(
      startSsoPreview({ ...env, MEDIA_SUPABASE_SERVICE_ROLE_KEY: 'old-privileged-key' }),
      /privileged/
    );
    await assert.rejects(startSsoPreview({ ...env, MEDIA_PUBLIC_ORIGIN: 'https://other.example.test' }), /origin/);
    await assert.rejects(startSsoPreview({ ...env, MEDIA_API_UID: '0' }), /non-root/);
    const server = await startSsoPreview(env);
    try {
      if (!server.listening) await once(server, 'listening');
      const address = server.address();
      assert.ok(address && typeof address !== 'string');
      const local = `http://127.0.0.1:${address.port}`;
      const response = await fetch(`${local}/api/installation`);
      assert.equal(response.headers.get('cache-control'), 'no-store');
      assert.deepEqual(await response.json(), {
        initialized: true,
        managed: true,
        bootstrapRequired: false,
        auth: sso,
        icpFiling: '京ICP备12345678号-1'
      });
      assert.equal((await fetch(`${local}/api/installation`, { method: 'POST' })).status, 405);
      assert.equal((await fetch(`${local}/api/admin/login`, { method: 'POST' })).status, 404);
      assert.equal((await fetch(`${local}/api/relay/tasks`, { method: 'POST' })).status, 404);
      assert.equal((await fetch(`${local}/api/health`)).status, 200);
    } finally {
      server.close();
      await once(server, 'close');
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
