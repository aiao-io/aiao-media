import { TokenRejection } from '@rx-admin-template/collaboration/server';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import { consoleVerifier } from './identity-verifier.ts';

const identity = { userId: '3f0e6a5e-6a0f-4c0a-9d5a-0c6a5b1f2e3d', email: 'admin@example.test', emailVerified: true };
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });

function verifier(answer: () => Response) {
  const requests: Request[] = [];
  const lines: string[] = [];
  const { verify } = consoleVerifier({
    supabaseUrl: 'http://gateway:8000/',
    supabaseKey: 'public-key',
    fetch: async (input, init) => {
      const request = new Request(input, init);
      requests.push(request);
      return answer();
    },
    log: line => lines.push(line)
  });
  return { verify, requests, lines };
}
const rejectedAs = (reason: string) => (error: unknown) => {
  assert.ok(error instanceof TokenRejection);
  assert.equal(error.reason, reason);
  return true;
};

test('令牌原样交给 PostgREST 判断，公开 key 只用来过网关', async () => {
  const { verify, requests } = verifier(() => json(200, identity));
  assert.deepEqual(await verify('user-token'), { sub: identity.userId, email: identity.email });
  assert.equal(requests.length, 1);
  const [request] = requests;
  assert.equal(request!.url, 'http://gateway:8000/rest/v1/rpc/media_console_identity');
  assert.equal(request!.method, 'POST');
  assert.equal(request!.headers.get('authorization'), 'Bearer user-token');
  assert.equal(request!.headers.get('apikey'), 'public-key');
});

test('令牌过期、签名不对、拿公开 key 当令牌，都算令牌无效', async () => {
  for (const code of ['PGRST301', 'PGRST303', '42501']) {
    const { verify } = verifier(() => json(401, { code, message: 'no', details: null, hint: null }));
    await assert.rejects(verify('token'), rejectedAs('invalid'));
  }
});

test('令牌有效但没有后台资格，不算令牌无效', async () => {
  const { verify } = verifier(() => json(403, { code: '42501', message: '没有后台资格' }));
  await assert.rejects(verify('token'), rejectedAs('forbidden'));
});

test('PostgREST 连不上、报错、应答不对，都算暂时判断不了，并记下原因', async () => {
  const answers: Record<string, () => Response> = {
    连不上: () => {
      throw new TypeError('fetch failed');
    },
    数据库断开: () => json(503, { code: 'PGRST000', message: 'no connection' }),
    函数还没装: () => json(404, { code: 'PGRST202', message: 'not found' }),
    网关不认公开key: () => json(401, { message: 'Invalid authentication credentials' }),
    网关回了网页: () => new Response('<html></html>', { status: 200 }),
    没有账号标识: () => json(200, null)
  };
  for (const [name, answer] of Object.entries(answers)) {
    const { verify, lines } = verifier(answer);
    await assert.rejects(verify('secret-token'), rejectedAs('unavailable'), name);
    assert.equal(lines.length, 1, name);
    assert.doesNotMatch(lines[0]!, /secret-token|public-key/);
  }
});

test('PostgREST 一直不应答时到点就放弃', { timeout: 5000 }, async context => {
  // 真的连一个收了请求不回话的服务：超时要能中断正在等的连接
  const silent = createServer(() => undefined);
  await new Promise<void>(resolve => silent.listen(0, '127.0.0.1', resolve));
  context.after(() => {
    silent.closeAllConnections();
    silent.close();
  });
  const lines: string[] = [];
  const { verify } = consoleVerifier({
    supabaseUrl: `http://127.0.0.1:${(silent.address() as AddressInfo).port}`,
    supabaseKey: 'public-key',
    timeoutMs: 50,
    log: line => lines.push(line)
  });
  await assert.rejects(verify('token'), rejectedAs('unavailable'));
  assert.deepEqual(lines, ['暂时无法校验令牌：等应答超时']);
});
