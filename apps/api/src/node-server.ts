import { chmodSync, mkdirSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { ReadableStream as NodeReadableStream } from 'node:stream/web';
import { Installation } from './installation.ts';
import worker from './local-first-worker.ts';
import { NodeRelayRuntime } from './node-runtime.ts';
import { startSsoRuntime } from './sso-runtime.ts';
import type { WorkerEnv, WorkerSql } from './worker-env.ts';

/** 整台服务器同时接几个任务，由所有账号、所有类型共用。没有填就用默认值；填错了不启动，免得悄悄按别的数跑。 */
function maxConcurrentTasks(value: string | undefined) {
  if (!value) return undefined;
  if (!/^[1-9]\d*$/.test(value) || !Number.isSafeInteger(Number(value)))
    throw new Error('MEDIA_MAX_CONCURRENT_TASKS must be a positive integer');
  return Number(value);
}

/** 国内 HTTP 入口固定公开 origin，任务的上游请求独立于浏览器连接。 */
export async function startNodeServer(environment: NodeJS.ProcessEnv = process.env) {
  const origin = new URL(environment['MEDIA_PUBLIC_ORIGIN']!).origin;
  const directory = environment['MEDIA_DATA_DIRECTORY'];
  if (!directory) throw new Error('Media data directory is missing');
  const maxConcurrent = maxConcurrentTasks(environment['MEDIA_MAX_CONCURRENT_TASKS']);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const sso = environment['MEDIA_SSO_CONFIG'] === undefined ? undefined : await startSsoRuntime(environment, origin);
  const env: WorkerEnv = {
    ...Object.fromEntries(Object.entries(environment).filter(([name]) => name.startsWith('MEDIA_'))),
    MEDIA_SUPABASE_URL: sso?.upstream ?? environment['MEDIA_SUPABASE_URL'],
    MEDIA_SUPABASE_ANON_KEY: sso?.config.anonKey ?? environment['MEDIA_SUPABASE_ANON_KEY'],
    MEDIA_SUPABASE_SERVICE_ROLE_KEY: environment['MEDIA_SUPABASE_SERVICE_ROLE_KEY'],
    MEDIA_INSTALLATION_BOOTSTRAP_SECRET: environment['MEDIA_INSTALLATION_BOOTSTRAP_SECRET'],
    MEDIA_PUBLIC_SUPABASE_URL: origin,
    MEDIA_ALLOW_DESKTOP_ORIGIN: sso ? 'false' : 'true',
    MEDIA_BILLING_MODE:
      sso ? undefined
      : environment['MEDIA_BILLING_MODE'] === 'test' ? 'test'
      : undefined,
    MEDIA_PLATFORM_SSO: sso?.config,
    MEDIA_ICP_FILING: sso?.icpFiling,
    MEDIA_SSO_SERVICE: sso?.service
  };
  const database = sso ? undefined : legacyInstallation(directory, env);
  const runtime = new NodeRelayRuntime({ directory, env, maxConcurrent });
  Object.assign(env, runtime.bindings());
  try {
    await runtime.start();
  } catch (error) {
    await runtime.close();
    await sso?.close();
    database?.close();
    throw error;
  }
  const handle = async (incoming: IncomingMessage, outgoing: ServerResponse) => {
    const abort = new AbortController();
    outgoing.on('close', () => abort.abort());
    const method = incoming.method ?? 'GET';
    const url = new URL(incoming.url ?? '/', origin);
    if (url.origin !== origin) {
      outgoing.writeHead(400).end();
      return;
    }
    if (url.pathname === '/api/health') {
      const ready = !sso || (await sso.ready());
      outgoing
        .writeHead(ready ? 200 : 503, { 'content-type': 'application/json', 'cache-control': 'no-store' })
        .end(JSON.stringify({ ok: ready }));
      return;
    }
    const headers = new Headers();
    for (const [key, value] of Object.entries(incoming.headers)) if (value) headers.set(key, String(value));
    const init: RequestInit & { duplex: 'half' } = {
      method,
      headers,
      duplex: 'half',
      signal: abort.signal,
      ...(['GET', 'HEAD'].includes(method) ? {} : { body: Readable.toWeb(incoming) as ReadableStream<Uint8Array> })
    };
    const response = await worker.fetch(new Request(url, init), env);
    outgoing.writeHead(response.status, Object.fromEntries(response.headers));
    if (!response.body) {
      outgoing.end();
      return;
    }
    await pipeline(Readable.fromWeb(response.body as unknown as NodeReadableStream), outgoing);
  };
  const server = createServer((incoming, outgoing) => {
    void handle(incoming, outgoing).catch(() => {
      if (!outgoing.headersSent) outgoing.writeHead(502);
      outgoing.end();
    });
  });
  server.requestTimeout = 30_000;
  server.headersTimeout = 15_000;
  server.listen(Number(environment['PORT'] ?? 8787), sso ? '127.0.0.1' : (environment['LISTEN_HOST'] ?? '127.0.0.1'));
  // 先把在途任务做完再关端口：换版本时浏览器还在查进度，端口先关就会报错
  const close = async () => {
    await runtime.drain();
    const closed = new Promise<void>((resolve, reject) => server.close(error => (error ? reject(error) : resolve())));
    await closed;
    await runtime.close();
    database?.close();
    await sso?.close();
  };
  return { server, runtime, close };
}

function legacyInstallation(directory: string, env: WorkerEnv) {
  const databasePath = join(directory, 'installation.sqlite');
  const database = new DatabaseSync(databasePath);
  chmodSync(databasePath, 0o600);
  const sql: WorkerSql = {
    exec: <Row extends Record<string, SqlStorageValue>>(query: string, ...values: SqlStorageValue[]) =>
      database
        .prepare(query)
        .all(...values.map(value => (value instanceof ArrayBuffer ? new Uint8Array(value) : value))) as unknown as Row[]
  };
  const setup = new Installation({ storage: { sql } }, env);
  env.MEDIA_INSTALLATION = {
    idFromName: name => name,
    get: () => ({ fetch: (input, init) => setup.fetch(new Request(input, init)) })
  };
  return database;
}
