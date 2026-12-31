import { createClient } from '@supabase/supabase-js';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import pg from 'pg';
import { createRelayTaskToken, relayTaskTokenHash } from '../../packages/api-contracts/src/contracts/relay-task.ts';
import { storageAcceptanceEnvironment } from '../../scripts/supabase/storage-acceptance-environment.mjs';
import { rehearseBoundary } from './rehearsal.mjs';
import { verifyData } from './verify-data.mjs';
import { verifyMediaRuntime } from './verify-runtime.mjs';
import { verifyWorkbench } from './verify-workbench.mjs';

const root = resolve(import.meta.dirname, '../..');
const platform = process.env.AIAO_PLATFORM_CHECKOUT;
if (!platform) throw new Error('Set AIAO_PLATFORM_CHECKOUT to the platform source tree');
const publicOrigin = 'https://studio.example.test';
const redirect = `${publicOrigin}/auth/callback`;
const alternateRedirect = 'https://other.example.test/auth/callback';
const env = await storageAcceptanceEnvironment(publicOrigin, {
  directRealtime: true,
  auth: {
    GOTRUE_OAUTH_SERVER_ENABLED: 'true',
    GOTRUE_OAUTH_SERVER_AUTHORIZATION_PATH: '/oauth/consent',
    GOTRUE_HOOK_CUSTOM_ACCESS_TOKEN_ENABLED: 'true',
    GOTRUE_HOOK_CUSTOM_ACCESS_TOKEN_URI: 'pg-functions://postgres/public/platform_access_token_hook'
  }
});
const db = new pg.Pool({
  host: '127.0.0.1',
  port: Number(env.env.DB_PORT),
  database: 'postgres',
  user: 'supabase_admin',
  password: env.env.POSTGRES_PASSWORD
});
const secret = env.env.SERVICE_ROLE_KEY;
const anon = env.env.ANON_KEY;
const rpc = async (path, token, body) =>
  fetch(`${env.url}/rest/v1/rpc/${path}`, {
    method: 'POST',
    headers: { apikey: anon, authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify(body ?? {})
  });
async function oauthClient(callback) {
  const result = await fetch(`${env.url}/auth/v1/admin/oauth/clients`, {
    method: 'POST',
    headers: { apikey: secret, authorization: `Bearer ${secret}`, 'content-type': 'application/json' },
    body: JSON.stringify({ client_name: 'Media SSO fixture', client_type: 'public', redirect_uris: [callback] })
  });
  const data = await result.json();
  assert.ok(result.ok, `OAuth client creation: ${result.status} ${data.error ?? data.msg ?? ''}`);
  return data.client_id;
}

/**
 * 用中央会话登录一个应用，返回这个应用的令牌。
 *
 * 平台接口换票时先向账号服务拿令牌，再用 `platform_finalize_shared_login` 登记这次登录，这里照着做一遍：
 * 登记过的会话平台才认。
 */
async function authorize(appId, clientId, callback, token) {
  const auth = `${env.url}/auth/v1`;
  const { createHash, randomBytes } = await import('node:crypto');
  const verifier = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  const endpoint = `${auth}/oauth/authorize?${new URLSearchParams({ client_id: clientId, redirect_uri: callback, response_type: 'code', code_challenge: challenge, code_challenge_method: 'S256', state: 'fixture-state', scope: 'email' })}`;
  const prepared = await fetch(endpoint, { headers: { apikey: anon }, redirect: 'manual' });
  assert.equal(prepared.status, 302);
  const invitation = new URL(prepared.headers.get('location'));
  const id = invitation.searchParams.get('authorization_id');
  assert.ok(id);
  const authorization = `${auth}/oauth/authorizations/${id}`;
  const headers = { apikey: anon, authorization: `Bearer ${token}`, 'content-type': 'application/json' };
  const detail = await fetch(authorization, { headers });
  assert.equal(detail.status, 200, `OAuth details ${detail.status} ${await detail.clone().text()}`);
  const metadata = await detail.json();
  const approved =
    metadata.redirect_url ? metadata : (
      await fetch(`${authorization}/consent`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ action: 'approve' })
      }).then(async reply => {
        assert.equal(reply.status, 200, `OAuth consent ${reply.status} ${await reply.clone().text()}`);
        return reply.json();
      })
    );
  const code = new URL(approved.redirect_url).searchParams.get('code');
  const exchanged = await fetch(`${auth}/oauth/token`, {
    method: 'POST',
    headers: { apikey: anon },
    body: new URLSearchParams({
      client_id: clientId,
      redirect_uri: callback,
      grant_type: 'authorization_code',
      code_verifier: verifier,
      code
    })
  });
  assert.equal(exchanged.status, 200);
  const session = (await exchanged.json()).access_token;
  const claims = JSON.parse(Buffer.from(session.split('.')[1], 'base64url').toString());
  const finalized = await rpc('platform_finalize_shared_login', secret, {
    app_id: appId,
    redirect_rule: callback,
    origin_rule: new URL(callback).origin,
    oauth_client_id: clientId,
    user_id: claims.sub,
    version: claims.platform_auth_version,
    session_id: claims.session_id,
    trace_id: randomUUID()
  });
  assert.equal(await finalized.json(), 'exchanged');
  return session;
}

try {
  await env.start();
  const migrations = resolve(platform, 'supabase/migrations');
  for (const file of (await readdir(migrations)).filter(file => file.endsWith('.sql')).sort())
    await db.query(await readFile(resolve(migrations, file), 'utf8'));
  const common = { auth: { persistSession: false, autoRefreshToken: false } };
  const system = createClient(env.url, secret, common);
  const client = createClient(env.url, anon, common);
  const password = randomUUID();
  const email = 'fixture@example.test';
  /** 平台把账号分成员工和普通用户以后，没有一次性凭证就建不出账号；以前的平台没有这个函数，照旧建。 */
  const createAccount = async (address, kind) => {
    const { rows } = await db.query(
      `SELECT to_regprocedure('platform_registry.open_account_ticket(text,text)') IS NOT NULL AS required`
    );
    const ticket =
      rows[0].required &&
      (await db.query('SELECT platform_registry.open_account_ticket($1,$2) AS ticket', [address, kind])).rows[0].ticket;
    return system.auth.admin.createUser({
      email: address,
      password,
      email_confirm: true,
      ...(ticket && { app_metadata: { platform_user_provisioning: ticket } })
    });
  };
  const created = await createAccount(email, 'staff');
  assert.ifError(created.error);
  const user = created.data.user.id;
  const tenant = randomUUID();
  const app = 'media-fixture';
  const one = await oauthClient(redirect);
  const two = await oauthClient(alternateRedirect);
  await db.query(`INSERT INTO public.tenants (id,name) VALUES ($1,'Media fixture')`, [tenant]);
  await db.query(`INSERT INTO platform_registry.tenant_memberships (tenant_id,user_id,role) VALUES ($1,$2,'member')`, [
    tenant,
    user
  ]);
  for (const [id, callback, cid] of [
    [app, redirect, one],
    ['other-fixture', alternateRedirect, two]
  ]) {
    await db.query(
      `INSERT INTO platform_registry.apps(app_id,app_name,owner,auth_mode,oauth_client_id,redirect_uris,allowed_origins)
      VALUES ($1,$1,'fixture','shared',$2,jsonb_build_array($3::text),jsonb_build_array($4::text))`,
      [id, cid, callback, new URL(callback).origin]
    );
  }
  const role = randomUUID();
  await db.query(`INSERT INTO platform_registry.roles(id,app_id,name) VALUES ($1,$2,'media-member')`, [role, app]);
  for (const action of ['use', 'admin'])
    await db.query(`INSERT INTO platform_registry.permissions(app_id,code) VALUES ($1,$2)`, [
      app,
      `${app}:workspace:${action}`
    ]);
  await db.query(`INSERT INTO platform_registry.role_permissions(role_id,permission_code) VALUES ($1,$2)`, [
    role,
    `${app}:workspace:use`
  ]);
  await db.query(`INSERT INTO platform_registry.user_roles(tenant_id,user_id,role_id) VALUES ($1,$2,$3)`, [
    tenant,
    user,
    role
  ]);
  // 平台不给没有应用角色的人发这个应用的令牌：另一个应用的角色要授上，下面才换得到它的令牌来证明读不到 Media
  const otherRole = randomUUID();
  await db.query(`INSERT INTO platform_registry.roles(id,app_id,name) VALUES ($1,'other-fixture','other-member')`, [
    otherRole
  ]);
  await db.query(`INSERT INTO platform_registry.user_roles(tenant_id,user_id,role_id) VALUES ($1,$2,$3)`, [
    tenant,
    user,
    otherRole
  ]);
  const signed = await client.auth.signInWithPassword({ email, password });
  assert.ifError(signed.error);
  const central = signed.data.session.access_token;
  const media = await authorize(app, one, redirect, central);
  const other = await authorize('other-fixture', two, alternateRedirect, central);
  const secondDevice = createClient(env.url, anon, common);
  const deviceLogin = await secondDevice.auth.signInWithPassword({ email, password });
  assert.ifError(deviceLogin.error);
  const resumed = await authorize(app, one, redirect, deviceLogin.data.session.access_token);
  assert.ok(resumed !== media, 'The fixture requires two independent OAuth sessions');
  await env.executeSso(await readFile(resolve(root, 'deploy/self-sso-hosted/media-sso.sql'), 'utf8'), app, tenant);
  for (let attempt = 0; attempt < 50; attempt++) {
    const probe = await rpc('media_sso_member_authorized', media);
    await probe.body?.cancel();
    if (probe.status !== 404) break;
    await new Promise(done => setTimeout(done, 100));
  }
  for (const token of [central, other]) {
    assert.equal(await (await rpc('media_sso_member_authorized', token)).json(), false);
    assert.equal((await rpc('media_ensure_workspace', token, { p_request_id: randomUUID() })).status, 403);
  }
  assert.equal(await (await rpc('media_sso_member_authorized', media)).json(), true);
  const workspace = await rpc('media_ensure_workspace', media, { p_request_id: randomUUID() });
  assert.equal(workspace.status, 200);
  const workspaceId = (await workspace.json()).id;
  assert.equal(
    (await db.query('SELECT owner_id FROM public.media_workspaces WHERE id=$1', [workspaceId])).rows[0].owner_id,
    user
  );
  const read = token =>
    fetch(`${env.url}/rest/v1/media_workspaces?select=id`, {
      headers: { apikey: anon, authorization: `Bearer ${token}` }
    }).then(r => r.json());
  assert.deepEqual(await read(media), [{ id: workspaceId }]);
  assert.deepEqual(await read(central), []);
  assert.deepEqual(await read(other), []);
  assert.equal(await (await rpc('media_admin_authorized', media)).json(), false);
  await db.query('INSERT INTO platform_registry.role_permissions(role_id,permission_code) VALUES ($1,$2)', [
    role,
    `${app}:workspace:admin`
  ]);
  assert.equal(await (await rpc('media_admin_authorized', media)).json(), true);
  const guestEmail = 'guest@example.test';
  const guest = await createAccount(guestEmail, 'staff');
  assert.ifError(guest.error);
  const guestId = guest.data.user.id;
  await db.query(`INSERT INTO platform_registry.tenant_memberships(tenant_id,user_id,role) VALUES ($1,$2,'member')`, [
    tenant,
    guestId
  ]);
  await db.query(`INSERT INTO platform_registry.user_roles(tenant_id,user_id,role_id) VALUES ($1,$2,$3)`, [
    tenant,
    guestId,
    role
  ]);
  const guestLogin = await client.auth.signInWithPassword({ email: guestEmail, password });
  assert.ifError(guestLogin.error);
  const outsider = await authorize(app, one, redirect, guestLogin.data.session.access_token);
  const knownHistory = randomUUID();
  await db.query(
    `INSERT INTO public.rx_change_history(namespace,entity,"entityId",type,"afterData",source)
    VALUES ('public','MediaSyncRecord',$1,'INSERT',jsonb_build_object('workspaceId',$2::text,'payload','owned'),'trigger')`,
    [knownHistory, workspaceId]
  );
  const history = async token => {
    const result = await rpc('rx_entity_history', token, {
      p_namespace: 'public',
      p_entity: 'MediaSyncRecord',
      p_entity_id: knownHistory
    });
    assert.equal(result.status, 200);
    return result.json();
  };
  assert.equal((await history(media)).length, 1);
  for (const token of [central, other, outsider]) assert.deepEqual(await history(token), []);
  const setPermission = active =>
    db.query('UPDATE platform_registry.permissions SET active=$2 WHERE code=$1', [`${app}:workspace:use`, active]);
  const image = await verifyData({
    env,
    db,
    workspaceId,
    user,
    media,
    central,
    other,
    outsider,
    rpc,
    disable: () => setPermission(false),
    enable: () => setPermission(true)
  });
  const operations = async (name, body, status = 200) => {
    const reply = await rpc(`media_sso_admin_${name}`, media, body);
    const value = await reply.json();
    assert.equal(reply.status, status, `${name} ${JSON.stringify(value)}`);
    return value;
  };
  // 旧页面只传前三个参数，新页面多传状态：同名函数只能有一份，否则 PostgREST 回 300
  assert.equal((await operations('users', { p_query: '', p_page: 1, p_limit: 25 })).total, 2);
  const active = await operations('users', { p_query: 'GUEST@', p_page: 1, p_limit: 25, p_status: 'active' });
  assert.deepEqual(
    active.users.map(row => [row.id, row.admin, row.balance, row.available]),
    [[guestId, true, 0, 0]]
  );
  await operations('users', { p_status: 'unknown' }, 400);
  const identity = await operations('account', {});
  assert.deepEqual([identity.userId, identity.role, identity.workbench], [user, 'admin', false]);
  // 账号库由多个应用共用：运营函数只收媒体的令牌，只看得到本组织的账号
  const day = { p_from: '2026-12-01T00:00:00Z', p_to: '2026-12-02T00:00:00Z', p_timezone: 'UTC' };
  const operating = [
    ['account', {}],
    ['users', {}],
    ['credit_read', { p_target: user }],
    ['tasks', {}],
    ['usage', day]
  ];
  for (const token of [central, other])
    for (const [name, body] of operating)
      assert.equal((await rpc(`media_console_${name}`, token, body)).status, 403, name);
  const seen = {};
  for (const [name, body] of operating) {
    const reply = await rpc(`media_console_${name}`, media, body);
    seen[name] = await reply.json();
    assert.equal(reply.status, 200, `${name} ${JSON.stringify(seen[name])}`);
  }
  assert.deepEqual([seen.account.role, seen.account.workbench, seen.users.total], ['admin', false, 2]);
  const stranger = await createAccount('stranger@example.test', 'customer');
  assert.ifError(stranger.error);
  for (const p_target of [stranger.data.user.id, randomUUID()]) {
    const reply = await rpc('media_console_credit_read', media, { p_target });
    assert.deepEqual([reply.status, (await reply.json()).code], [404, 'PT404']);
  }
  assert.equal(
    (
      await rpc('media_sso_admin_credit_adjust', central, {
        p_target: user,
        p_delta: 25,
        p_reason: 'fixture',
        p_request_id: randomUUID()
      })
    ).status,
    403
  );
  const credit = await rpc('media_sso_admin_credit_adjust', media, {
    p_target: user,
    p_delta: 25,
    p_reason: 'fixture',
    p_request_id: randomUUID()
  });
  assert.equal(credit.status, 200);
  assert.equal((await credit.json()).entry.balance_after, 25);
  const access = { p_revision: 0, p_request_id: randomUUID(), p_reason: '联合部署验收' };
  for (const p_target of [user, guestId])
    assert.equal((await operations('set_account', { ...access, p_target, p_disabled: true }, 400)).code, '23514');
  const enabled = await operations('set_account', { ...access, p_target: guestId, p_disabled: false });
  assert.deepEqual([enabled.account.disabled, 'reason' in enabled.account], [false, false]);
  const ledger = await operations('credit_read', { p_target: user, p_page: 1, p_limit: 10 });
  assert.deepEqual([ledger.account.balance, ledger.entries.length, ledger.total], [25, 1, 1]);
  assert.equal(ledger.people[user].email, email);
  const audit = await operations('audit', { p_page: 1, p_action: 'account-state', p_query: guestEmail });
  assert.deepEqual([audit.total, audit.entries[0].after_data.reason], [1, access.p_reason]);
  assert.deepEqual(Object.keys(audit.people).sort(), [user, guestId].sort());
  assert.deepEqual(Object.keys(await operations('audit', {})), ['entries']);
  await db.query(
    `CREATE ROLE media_test_login LOGIN INHERIT PASSWORD 'disposable-local-test'; GRANT media_sso_runtime TO media_test_login;`
  );
  const runtimeDb = new pg.Pool({
    host: '127.0.0.1',
    port: Number(env.env.DB_PORT),
    database: 'postgres',
    user: 'media_test_login',
    password: 'disposable-local-test'
  });
  const task = randomUUID();
  const deviceToken = createRelayTaskToken();
  try {
    assert.equal(
      (await runtimeDb.query('select media_private.sso_runtime_ready($1,$2) ready', [app, one])).rows[0].ready,
      true
    );
    await assert.rejects(runtimeDb.query('SELECT * FROM auth.users'), { code: '42501' });
    await assert.rejects(runtimeDb.query('SELECT * FROM public.media_credit_accounts'), { code: '42501' });
    const usage = ['text-to-image', 'fixture-model', '验收模型'];
    const reservation = await runtimeDb.query(
      'SELECT public.media_reserve_generation($1,$2,$3,$4,$5,$6,$7,$8) receipt',
      [user, task, 3, 'a'.repeat(64), await relayTaskTokenHash(deviceToken), ...usage]
    );
    assert.deepEqual(reservation.rows[0].receipt, { state: 'reserved' });
    const finished = await runtimeDb.query('SELECT public.media_finish_generation($1) receipt', [task]);
    assert.deepEqual(finished.rows[0].receipt, { state: 'reserved' });
    const limits = await runtimeDb.query('SELECT public.media_generation_limits() limits');
    assert.deepEqual(limits.rows[0].limits, { imageLimit: 3 });
    const sealed = await runtimeDb.query('SELECT public.media_abort_task($1,$2,$3,$4,$5,$6,$7,$8) receipt', [
      user,
      randomUUID(),
      3,
      'a'.repeat(64),
      'b'.repeat(64),
      ...usage
    ]);
    assert.deepEqual(sealed.rows[0].receipt, { state: 'released' });
    const settlement = await runtimeDb.query('SELECT public.media_settle_credits($1,true) receipt', [task]);
    assert.equal(settlement.rows[0].receipt.state, 'charged');
    assert.equal(
      (await db.query('SELECT balance FROM public.media_credit_accounts WHERE user_id=$1', [user])).rows[0].balance,
      22
    );
  } finally {
    await runtimeDb.end();
  }
  await rehearseBoundary({ env, db, app, tenant, user, objectName: image.name, workspaceId, task });
  await env.restoreOriginals();
  await image.verifyRestored();
  console.log('隔离原图卷恢复：通过真实 Storage 比较字节一致，仍拒绝其他所有者读取');
  await verifyMediaRuntime({
    env,
    db,
    app,
    client: one,
    publicOrigin,
    media,
    resumed,
    other,
    central,
    outsider,
    user,
    task,
    deviceToken
  });
  // 切到别的组织：先把人挪过去再登录，拿到的令牌属于那个组织，然后挪回来
  const elsewhere = randomUUID();
  await db.query(`INSERT INTO public.tenants (id,name) VALUES ($1,'Another fixture')`, [elsewhere]);
  const move = async (from, to) => {
    await db.query(`INSERT INTO platform_registry.tenant_memberships(tenant_id,user_id,role) VALUES ($1,$2,'member')`, [
      to,
      user
    ]);
    // 他的角色全部跟着走，挪回来以后两个应用都还有角色
    await db.query(
      `INSERT INTO platform_registry.user_roles(tenant_id,user_id,role_id)
      SELECT $1,user_id,role_id FROM platform_registry.user_roles WHERE tenant_id=$2 AND user_id=$3`,
      [to, from, user]
    );
    for (const table of ['user_roles', 'tenant_memberships'])
      await db.query(`DELETE FROM platform_registry.${table} WHERE tenant_id=$1 AND user_id=$2`, [from, user]);
  };
  await move(tenant, elsewhere);
  const moved = await client.auth.signInWithPassword({ email, password });
  assert.ifError(moved.error);
  const switched = await authorize(app, one, redirect, moved.data.session.access_token);
  await move(elsewhere, tenant);
  const setAdmin = active =>
    db.query('UPDATE platform_registry.permissions SET active=$2 WHERE code=$1', [`${app}:workspace:admin`, active]);
  await verifyWorkbench({
    env,
    db,
    user,
    media,
    refused: { 中央登录: central, 别的应用: other, 别的组织: switched },
    colleague: outsider,
    disable: () => setAdmin(false),
    enable: () => setAdmin(true)
  });
  await setPermission(false);
  assert.deepEqual(await read(media), []);
  assert.equal((await rpc('media_ensure_workspace', media, { p_request_id: randomUUID() })).status, 403);
  // 用户端凭这两个答复断开实时连接
  assert.equal(await (await rpc('media_sso_member_authorized', media)).json(), false);
  assert.equal((await rpc('media_sync_capabilities', media)).status, 403);
  await setPermission(true);
  // 用户端每分钟只问同步能力，另外三种撤权也要靠它发现
  const capability = async () => (await rpc('media_sync_capabilities', resumed)).status;
  const session = JSON.parse(Buffer.from(resumed.split('.')[1], 'base64url').toString()).session_id;
  const account = disabled =>
    db.query('UPDATE public.media_accounts SET disabled=$2 WHERE user_id=$1', [user, disabled]);
  const application = status => db.query('UPDATE platform_registry.apps SET status=$2 WHERE app_id=$1', [app, status]);
  assert.equal(await capability(), 200);
  await account(true);
  assert.equal(await capability(), 403, '停用 Media 账号');
  await account(false);
  await application('disabled');
  assert.equal(await capability(), 403, '停用应用');
  await application('active');
  assert.equal(await capability(), 200);
  await db.query('DELETE FROM auth.sessions WHERE id=$1', [session]);
  assert.equal(await capability(), 403, '撤销会话');
  console.log('真实 GoTrue / PostgREST / PostgreSQL：应用、中央会话、租户与撤权隔离通过');
} finally {
  await db.end();
  await env.close();
}
