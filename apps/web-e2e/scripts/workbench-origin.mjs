/**
 * 浏览器验收用的入口：和独立部署一样，一个来源提供用户端（`/`）、管理端（`/admin/`）、API（`/api/*`）、
 * 命令服务（`/collaboration-api/*`）和 Supabase（`/auth/v1/*` 等）。
 *
 * 响应头和转发范围照 deploy/self-hosted/Caddyfile：两份内容安全策略和公共响应头从那个文件里读，改了部署配置这里跟着变。
 * 证书、压缩和请求体上限不在这里，由 scripts/release/self-hosted-caddy.test.mjs 用真的 Caddy 核对。
 */
import { once } from 'node:events';
import { createReadStream } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { createServer, request as forward } from 'node:http';
import { extname, join, normalize, resolve, sep } from 'node:path';

const caddyfile = resolve(import.meta.dirname, '../../../deploy/self-hosted/Caddyfile');
const types = {
  '.css': 'text/css; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.ico': 'image/x-icon',
  '.jpg': 'image/jpeg',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json',
  '.mjs': 'text/javascript; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.wasm': 'application/wasm',
  '.webp': 'image/webp',
  '.woff2': 'font/woff2'
};
// 与 Caddyfile 里同名的几条规则一致
const hashed = /^\/(media\/)?[^/]+-[A-Za-z0-9_-]{8}\.(?!sql$)[a-z0-9]+$/;
const code = /\.(js|mjs|css|wasm|map)$/;
const offline = /^\/(offline-worker\.js|offline-shell\.html|offline-manifest\.json|app-config[^/]*\.js)$/;
const supabasePaths = /^\/(auth|rest|realtime|storage)\/v1\//;
const commandPaths = /^\/collaboration-api\/(config|teams|workspaces)(\/|$)/;

async function deployedHeaders(host) {
  const text = await readFile(caddyfile, 'utf8');
  const [admin, web, ...rest] = [...text.matchAll(/Content-Security-Policy "([^"]+)"/g)].map(match => match[1]);
  const common = /\n\theader \{\n([\s\S]*?)\n\t\}/.exec(text)?.[1];
  if (!admin || !web || rest.length || !common) throw new Error('Caddyfile 的响应头换了写法，请同步改验收用的入口。');
  return {
    common: Object.fromEntries(
      common
        .split('\n')
        .map(line => line.trim().split(/\s+/))
        .filter(([name]) => !name.startsWith('-'))
    ),
    admin,
    web: web.replace('{$MEDIA_PUBLIC_HOST}', host)
  };
}

const listen = async (server, port = 0) => {
  server.listen(port, '127.0.0.1');
  await once(server, 'listening');
  return server.address().port;
};

/** 把请求和 WebSocket 升级原样转给 `target()`；它返回 undefined 时按上游不通处理。 */
function proxy(target) {
  const options = (incoming, base) => ({
    host: base.hostname,
    port: base.port,
    path: incoming.url,
    method: incoming.method,
    headers: incoming.headers
  });
  return {
    request(incoming, outgoing) {
      const unreachable = () => {
        if (!outgoing.headersSent) outgoing.writeHead(502, { 'cache-control': 'no-store' });
        outgoing.end();
      };
      const base = target();
      if (!base) return unreachable();
      const upstream = forward(options(incoming, new URL(base)), response => {
        outgoing.writeHead(response.statusCode, response.headers);
        response.pipe(outgoing);
      });
      upstream.on('error', unreachable);
      outgoing.on('close', () => upstream.destroy());
      incoming.pipe(upstream);
    },
    upgrade(incoming, socket, head) {
      const base = target();
      if (!base) return socket.destroy();
      const upstream = forward(options(incoming, new URL(base)));
      upstream.on('upgrade', (response, remote, rest) => {
        const lines = response.rawHeaders.flatMap((name, index, all) =>
          index % 2 ? [] : [`${name}: ${all[index + 1]}`]
        );
        socket.write(['HTTP/1.1 101 Switching Protocols', ...lines, '', ''].join('\r\n'));
        if (rest.length) socket.write(rest);
        if (head.length) remote.write(head);
        remote.pipe(socket).pipe(remote);
        for (const end of [socket, remote]) end.on('error', () => (socket.destroy(), remote.destroy()));
      });
      upstream.on('response', () => socket.destroy());
      upstream.on('error', () => socket.destroy());
      socket.on('error', () => upstream.destroy());
      upstream.end();
    }
  };
}

const close = server => {
  server.closeAllConnections();
  return new Promise(done => server.close(done));
};

/**
 * 命令服务访问 Supabase 走的一道门。`open` 设成 false 就像 PostgREST 断开了，浏览器那边不受影响。
 */
export async function startGate(supabaseUrl) {
  const gate = { open: true, url: '', close: () => close(server) };
  const { request } = proxy(() => (gate.open ? supabaseUrl : undefined));
  const server = createServer(request);
  gate.url = `http://127.0.0.1:${await listen(server)}`;
  return gate;
}

/**
 * @param upstreams.web - 用户端静态文件的目录，管理端在它的 `admin/` 下
 * @param upstreams.supabaseUrl - Supabase 网关的地址
 * @param upstreams.api - 返回 API 的地址
 * @param upstreams.commands - 返回命令服务的地址；没有启动时返回 undefined
 * @param upstreams.port - 固定端口，不给就由系统分
 */
export async function startOrigin({ web, supabaseUrl, api, commands, port: fixedPort }) {
  // 内容安全策略里写着入口自己的地址，知道端口之后才填
  const headers = {};
  const supabaseProxy = proxy(() => supabaseUrl);
  const apiProxy = proxy(api);
  const commandProxy = proxy(commands);

  async function send(outgoing, directory, path, extra, fallback) {
    const file = normalize(join(directory, decodeURIComponent(path)));
    const inside = file.startsWith(directory + sep);
    const found = inside && (await stat(file).catch(() => undefined))?.isFile() ? file : undefined;
    const target = found ?? (fallback ? join(directory, 'index.html') : undefined);
    if (!target) return outgoing.writeHead(404, { ...headers.common, ...extra }).end();
    outgoing.writeHead(200, {
      ...headers.common,
      ...extra,
      'Content-Type': types[extname(target)] ?? 'application/octet-stream'
    });
    createReadStream(target).pipe(outgoing);
  }

  async function handle(incoming, outgoing) {
    const { pathname } = new URL(incoming.url, 'http://127.0.0.1');
    if (supabasePaths.test(pathname)) return supabaseProxy.request(incoming, outgoing);
    if (pathname === '/admin') return outgoing.writeHead(302, { ...headers.common, Location: '/admin/' }).end();
    if (pathname.startsWith('/admin/')) {
      const path = pathname.slice('/admin'.length);
      const policy = { 'Content-Security-Policy': headers.admin };
      const directory = join(web, 'admin');
      if (hashed.test(path) && (await stat(join(directory, path)).catch(() => undefined)))
        return send(outgoing, directory, path, { ...policy, 'Cache-Control': 'public, max-age=31536000, immutable' });
      return send(outgoing, directory, path, { ...policy, 'Cache-Control': 'no-store' }, !code.test(path));
    }
    if (pathname.startsWith('/collaboration-api/'))
      return commandPaths.test(pathname) ?
          commandProxy.request(incoming, outgoing)
        : outgoing.writeHead(404, headers.common).end();
    if (pathname.startsWith('/api/')) return apiProxy.request(incoming, outgoing);
    const cache = offline.test(pathname) ? { 'Cache-Control': 'no-cache' } : {};
    return send(outgoing, web, pathname, { ...cache, 'Content-Security-Policy': headers.web }, true);
  }

  const server = createServer((incoming, outgoing) => {
    void handle(incoming, outgoing).catch(() => {
      if (!outgoing.headersSent) outgoing.writeHead(500);
      outgoing.end();
    });
  });
  server.on('upgrade', (incoming, socket, head) => {
    if (supabasePaths.test(incoming.url)) supabaseProxy.upgrade(incoming, socket, head);
    else socket.destroy();
  });
  const port = await listen(server, fixedPort);
  Object.assign(headers, await deployedHeaders(`127.0.0.1:${port}`));
  return { url: `http://127.0.0.1:${port}`, close: () => close(server) };
}

/** 只给用例用的开关：停掉或启动命令服务、断开 PostgREST。密钥在地址里，别的进程猜不到。 */
export async function startControls(secret, actions) {
  const server = createServer(async (incoming, outgoing) => {
    const action = incoming.url.startsWith(`/${secret}/`) ? incoming.url.slice(secret.length + 2) : '';
    if (incoming.method !== 'POST' || !Object.hasOwn(actions, action)) return outgoing.writeHead(404).end();
    try {
      await actions[action]();
      outgoing.writeHead(204).end();
    } catch (error) {
      outgoing.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' }).end(String(error?.message ?? error));
    }
  });
  const port = await listen(server);
  return { url: `http://127.0.0.1:${port}/${secret}`, close: () => close(server) };
}
