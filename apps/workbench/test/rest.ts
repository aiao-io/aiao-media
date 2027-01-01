/**
 * 假的 PostgREST，接在同一个临时数据库上：令牌就是账号标识，按它切到 `authenticated` 角色去调真的函数和视图。
 * 状态码照 PostgREST 的规则来：令牌不认识回 401，登录账号没有权限回 403，访客没有权限回 401。
 *
 * 真正的验签、错误码和行数上限要在真的 PostgREST 上验证。
 */
import { createServer, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { fixture, type TestDatabase } from './database.ts';

export interface TestRest {
  readonly url: string;
  close(): Promise<void>;
}

const uuid = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
/** 公开 key 当令牌用：PostgREST 会认它，只是角色是访客。 */
export const anonToken = 'anon-key';
/** 普通用户的令牌：同样有效，只是数据库角色是 `platform_customer`。 */
export const customerToken = (user: string) => `customer:${user}`;

async function answer(database: TestDatabase, request: IncomingMessage): Promise<{ status: number; body: unknown }> {
  const url = new URL(request.url ?? '/', 'http://rest');
  if (url.pathname === '/auth/v1/health') return { status: 200, body: {} };
  const bearer = request.headers.authorization?.replace(/^Bearer /, '') ?? '';
  const role = bearer.startsWith('customer:') ? 'platform_customer' : undefined;
  const token = role ? bearer.slice('customer:'.length) : bearer;
  if (token !== anonToken && !uuid.test(token)) return { status: 401, body: { code: 'PGRST301', message: 'JWT' } };
  const user = token === anonToken ? null : token;

  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk as Buffer);
  const path = url.pathname.replace('/rest/v1/', '');
  const { sql, params } =
    path.startsWith('rpc/') ?
      call(path.slice(4), JSON.parse(Buffer.concat(chunks).toString() || '{}') as Record<string, unknown>)
    : select(path, url.searchParams);
  try {
    const rows = await database.exclusive(db => fixture.as(db, user, () => fixture.rows(db, sql, params), role));
    return { status: 200, body: path.startsWith('rpc/') ? rows[0]?.['result'] : rows };
  } catch (error) {
    const { code, message } = error as { code?: string; message: string };
    return {
      status:
        code === '42501' ?
          user ? 403
          : 401
        : 400,
      body: { code, message }
    };
  }
}

/** 名字只会来自被测的代码，这里拼进语句没有注入的问题。 */
function call(name: string, input: Record<string, unknown>) {
  const names = Object.keys(input);
  return {
    sql: `SELECT public.${name}(${names.map((key, index) => `${key} => $${index + 1}`).join(', ')}) AS result`,
    params: Object.values(input)
  };
}
function select(table: string, query: URLSearchParams) {
  const filters = [...query].filter(([name]) => name !== 'select');
  return {
    sql: `SELECT ${query.get('select') ?? '*'} FROM public.${table} WHERE ${
      filters.map(([name], index) => `${name} = $${index + 1}`).join(' AND ') || 'true'
    }`,
    params: filters.map(([, value]) => value.replace(/^eq\./, ''))
  };
}

export async function serveRest(database: TestDatabase): Promise<TestRest> {
  const server = createServer((request, response) => {
    void answer(database, request).then(({ status, body }) =>
      response.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body ?? null))
    );
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    async close() {
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
    }
  };
}
