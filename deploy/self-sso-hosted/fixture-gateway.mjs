import { createServer, request } from 'node:http';

/** 只在隔离测试栈把 fixture publishable key 映射为旧版测试网关的匿名 Key。请求只发给 `env.url`，不看请求行里的主机。 */
export function gateway(env) {
  const { host, hostname, port } = new URL(env.url);
  const server = createServer((parent, output) => {
    if (parent.headers.apikey !== 'sb_publishable_fixture') return output.writeHead(403).end('{}');
    if (!parent.url.startsWith('/')) return output.writeHead(400).end('{}');
    const headers = { ...parent.headers, host, apikey: env.env.ANON_KEY };
    if (headers.authorization === 'Bearer sb_publishable_fixture') headers.authorization = `Bearer ${env.env.ANON_KEY}`;
    const proxy = request({ hostname, port, path: parent.url, method: parent.method, headers }, reply => {
      output.writeHead(reply.statusCode, reply.headers);
      reply.pipe(output);
    });
    proxy.on('error', () => output.writeHead(502).end('{}'));
    parent.pipe(proxy);
  });
  server.listen(0, '127.0.0.1');
  return server;
}
