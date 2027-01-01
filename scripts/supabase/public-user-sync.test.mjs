/**
 * 普通用户用真的同步客户端连一遍：连接、订阅、拉取、推送、看待拉数，第二台设备订阅以后先算待拉数，再拉一遍。
 * 客户端直接调到的函数要正好是 public-user-access.json 里写的那几个。推送内部再调的，见 workbench-public-users.test.mjs。
 *
 * 接口是假的，只认客户端真的会发的几种查询，实时连接只答复加入频道和心跳；登录平台是替身。需要先构建 aiao-media-api 的 build-node。
 */
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import test from 'node:test';
import { filter, firstValueFrom, of, timeout } from 'rxjs';
import { MediaSyncRecord, openBackendAiaoRx } from '../../apps/api/dist-node/backend-rx.mjs';
import { customerClaims, openToCustomers, registerCustomer } from './platform-standin.mjs';
import { withdrawPublicExecution } from './public-user-access.mjs';
import { jointProject, rows, value } from './workbench-fixture.mjs';

const listed = JSON.parse(
  await readFile(new URL('../../deploy/self-sso-hosted/public-user-access.json', import.meta.url), 'utf8')
);
/** 客户端直接调的。其余的由 rx_mutations 在数据库里调，理由里写着「按本人权限调用」。 */
const direct = Object.entries(listed)
  .map(([item, reason]) => ({ name: /EXECUTE public\.(rx_\w+)\(/.exec(item)?.[1], reason }))
  .filter(({ name, reason }) => name && !reason.includes('按本人权限调用'))
  .map(({ name }) => name);

const operators = { eq: '=', gt: '>' };
/** 表的查询：客户端只用相等、大于、为空，加排序和条数。 */
function selection(table, query) {
  const params = [];
  const where = [];
  for (const [column, filter] of query) {
    if (['select', 'order', 'limit'].includes(column)) continue;
    const [, operator, operand] = /^(\w+)\.(.*)$/.exec(filter);
    if (filter === 'is.null') where.push(`"${column}" IS NULL`);
    else where.push(`"${column}" ${operators[operator]} $${params.push(operand)}`);
  }
  const [column, direction] = query.get('order').split('.');
  const filtered = `FROM public.${table} WHERE ${where.join(' AND ')}`;
  return {
    sql: `SELECT ${query.get('select')} ${filtered} ORDER BY "${column}" ${direction} LIMIT ${Number(query.get('limit'))}`,
    total: `SELECT count(*)::int ${filtered}`,
    params
  };
}

/** 客户端发来的一帧，没收全时没有。客户端发的都带掩码；同步只发短消息，不会用到 64 位长度。 */
function readFrame(received) {
  const short = received[1] & 0x7f;
  const start = short === 126 ? 8 : 6;
  if (received.length < start) return undefined;
  const size = start + (short === 126 ? received.readUInt16BE(2) : short);
  if (received.length < size) return undefined;
  const mask = received.subarray(start - 4, start);
  const payload = Buffer.from(received.subarray(start, size)).map((byte, n) => byte ^ mask[n % 4]);
  return { size, closing: (received[0] & 0x0f) === 8, payload };
}
const textFrame = text => {
  const payload = Buffer.from(text);
  const length = payload.length < 126 ? [payload.length] : [126, payload.length >> 8, payload.length & 0xff];
  return Buffer.concat([Buffer.from([0x81, ...length]), payload]);
};
/**
 * 假的 Realtime：频道一律让加入，客户端才会走到订阅成功以后的那几步。谁能加入哪个频道由数据库用例核对。
 */
function acceptRealtime(request, socket) {
  const key = `${request.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`;
  const accept = createHash('sha1').update(key).digest('base64');
  const reply = ({ closing, payload }) => {
    if (closing) return socket.end(Buffer.from([0x88, 0]));
    const [join, ref, topic] = JSON.parse(payload.toString());
    return socket.write(textFrame(JSON.stringify([join, ref, topic, 'phx_reply', { status: 'ok', response: {} }])));
  };
  let received = Buffer.alloc(0);
  socket.on('data', chunk => {
    received = Buffer.concat([received, chunk]);
    for (let frame = readFrame(received); frame; frame = readFrame(received)) {
      received = received.subarray(frame.size);
      reply(frame);
    }
  });
  const headers = ['Upgrade: websocket', 'Connection: Upgrade', `Sec-WebSocket-Accept: ${accept}`];
  socket.write(['HTTP/1.1 101 Switching Protocols', ...headers, '', ''].join('\r\n'));
}

/** 假的 PostgREST：每个请求都以这个普通用户的身份执行。记下调过的函数和失败的请求。 */
async function serve(db, user) {
  const called = new Set();
  const failures = [];
  const signatures = new Map(
    (
      await rows(
        db,
        `SELECT proname, proargnames AS names, proargtypes::regtype[]::text[] AS types FROM pg_proc
         WHERE pronamespace = 'public'::regnamespace AND proname ~ '^rx_'`
      )
    ).map(({ proname, names, types }) => [proname, new Map(types.map((type, n) => [names[n], type]))])
  );
  let turn = Promise.resolve();
  const asCustomer = work => {
    const result = turn.then(async () => {
      await db.query("SELECT set_config('request.jwt.claims', $1, false)", [JSON.stringify(customerClaims({ user }))]);
      await db.exec('SET ROLE platform_customer');
      try {
        return await work();
      } finally {
        await db.exec('RESET ROLE');
      }
    });
    turn = result.catch(() => undefined);
    return result;
  };
  const invoke = (name, input) => {
    called.add(name);
    const names = Object.keys(input);
    const types = signatures.get(name);
    return value(
      db,
      `SELECT public.${name}(${names.map((key, n) => `${key} => $${n + 1}`).join(', ')})`,
      names.map(key => (types.get(key) === 'jsonb' ? JSON.stringify(input[key]) : input[key]))
    );
  };
  const answer = async request => {
    const url = new URL(request.url, 'http://rest');
    const path = url.pathname.replace('/rest/v1/', '');
    const body = Buffer.concat(await Array.fromAsync(request)).toString();
    if (path.startsWith('rpc/'))
      return { body: await asCustomer(() => invoke(path.slice(4), JSON.parse(body || '{}'))) };
    const { sql, total, params } = selection(path, url.searchParams);
    return asCustomer(async () => ({ body: await rows(db, sql, params), total: await value(db, total, params) }));
  };
  const server = createServer(async (request, response) => {
    const { status, body, total } = await answer(request).then(
      result => ({ status: 200, ...result }),
      ({ code, message }) => {
        failures.push(`${request.url} ${code} ${message}`);
        return { status: 403, body: { code, message } };
      }
    );
    const range = total === undefined ? {} : { 'content-range': `*/${total}` };
    response.writeHead(status, { 'content-type': 'application/json', ...range }).end(JSON.stringify(body ?? null));
  });
  server.on('upgrade', acceptRealtime);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return { url: `http://127.0.0.1:${server.address().port}`, called, failures, asCustomer, server };
}

const part = content => Buffer.from(JSON.stringify(content)).toString('base64url');
const token = claims => `${part({ alg: 'HS256' })}.${part(claims)}.signature`;
const draft = text =>
  JSON.stringify({
    version: 1,
    state: {
      document: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] },
      fields: [],
      values: {}
    }
  });

test('普通用户用真的同步客户端走一遍：调到的函数正好是清单里给客户端的那几个，没有一次被拒绝', async t => {
  const db = await jointProject();
  t.after(() => db.close());
  await withdrawPublicExecution(db);
  await openToCustomers(db, ['use']);
  const user = randomUUID();
  await db.query('INSERT INTO auth.users (id, email, email_confirmed_at) VALUES ($1, $2, now())', [
    user,
    'ada@example.test'
  ]);
  await registerCustomer(db, user);
  const rest = await serve(db, user);
  t.after(() => rest.server.close());
  const workspace = await rest.asCustomer(() => value(db, 'SELECT public.media_ensure_workspace($1)', [randomUUID()]));

  const expiresAt = Date.now() + 3_600_000;
  const accessToken = token({ sub: user, role: 'platform_customer', exp: Math.floor(expiresAt / 1000) });
  const device = async () => {
    const session = await openBackendAiaoRx({
      dbName: `public-user-${randomUUID()}`,
      entities: [MediaSyncRecord],
      supabaseUrl: rest.url,
      supabaseAnonKey: token({ role: 'anon' }),
      auth: { accessToken, userId: user, expiresAt },
      enableWorkingTree: false,
      store: 'memory'
    });
    t.after(() => session.close());
    return session.db;
  };
  // 和网页一样，每次都指明只同步这一张表
  const only = { repositoryFilter: [{ namespace: 'public', entity: 'MediaSyncRecord' }] };
  const pull = async ({ syncManager }) =>
    assert.deepEqual((await syncManager.pull({ ...only, fetchAll: true })).failures, []);
  const push = async ({ syncManager }) => {
    const { pushed, failed, rejected, failures } = await syncManager.push(only);
    assert.deepEqual({ pushed, failed, rejected, failures }, { pushed: 1, failed: 0, rejected: 0, failures: [] });
  };

  const first = await device();
  await pull(first);
  const records = first.entityManager.getRepository(MediaSyncRecord);
  const id = randomUUID();
  const record = await records.create(
    first.entityManager.instantiate(MediaSyncRecord, {
      id,
      workspaceId: workspace.id,
      sourceId: id,
      kind: 'draft',
      payload: draft('第一稿'),
      revision: 1,
      deleted: false,
      baseRevision: 0,
      createdBy: user,
      updatedBy: user
    })
  );
  await push(first);
  await records.update(record, { payload: draft('第二稿'), revision: 2, baseRevision: 1 });
  await push(first);
  await pull(first);
  assert.equal((await first.syncManager.getRepositorySyncStatus('public', 'MediaSyncRecord')).pushableCount, 0);

  // 频道都加入以后客户端会重算待拉数：这台设备订阅之前别处推的两条，通知里听不到，要数得出来
  const second = await device();
  const pending = await firstValueFrom(
    second.versionManager.pullableCount$.pipe(filter(Boolean), timeout({ first: 30_000, with: () => of(0) }))
  );
  assert.deepEqual(rest.failures, []);
  assert.equal(pending, 2);
  await pull(second);
  const local = await firstValueFrom(
    second.entityManager.getRepository(MediaSyncRecord).findAll({ where: { combinator: 'and', rules: [] } })
  );
  assert.deepEqual(
    local.map(item => [item.payload, item.revision]),
    [[draft('第二稿'), 2]]
  );
  assert.deepEqual(rest.failures, []);
  assert.deepEqual([...rest.called].sort(), direct.sort());
});
