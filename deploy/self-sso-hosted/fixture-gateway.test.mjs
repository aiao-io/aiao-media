import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer, request } from 'node:http';
import test from 'node:test';
import { gateway } from './fixture-gateway.mjs';

const apikey = 'sb_publishable_fixture';

/** 记下收到的请求。 */
async function upstream(t) {
  const received = [];
  const server = createServer((incoming, output) => {
    received.push({ path: incoming.url, host: incoming.headers.host, apikey: incoming.headers.apikey });
    output.end('ok');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  return { received, host: `127.0.0.1:${server.address().port}` };
}

/** `path` 原样写进请求行。 */
async function ask(server, path, headers = { apikey }) {
  const sent = request({ host: '127.0.0.1', port: server.address().port, path, headers }).end();
  const [reply] = await once(sent, 'response');
  reply.resume();
  await once(reply, 'end');
  return reply.statusCode;
}

test('测试网关只转给配置里的地址，请求行写什么主机都不会换', async t => {
  const target = await upstream(t);
  const elsewhere = await upstream(t);
  const server = gateway({ url: `http://${target.host}`, env: { ANON_KEY: 'anon-fixture' } });
  await once(server, 'listening');
  t.after(() => server.close());

  assert.equal(await ask(server, '/rest/v1/tasks?select=id'), 200);
  assert.equal(await ask(server, `//${elsewhere.host}/steal`), 200);
  assert.equal(await ask(server, `http://${elsewhere.host}/steal`), 400);
  assert.equal(await ask(server, '/rest/v1/tasks', {}), 403);
  const sent = { host: target.host, apikey: 'anon-fixture' };
  assert.deepEqual(target.received, [
    { path: '/rest/v1/tasks?select=id', ...sent },
    { path: `//${elsewhere.host}/steal`, ...sent }
  ]);
  assert.deepEqual(elsewhere.received, []);
});
