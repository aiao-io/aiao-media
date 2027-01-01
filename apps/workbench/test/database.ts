/**
 * 不用 Docker 的临时数据库：内存里的 PGlite 装好产品 SQL 和工作台，再按 PostgreSQL 的线路协议挂到本机端口上，
 * 服务和命令行因此跑的是真正的 `pg` 驱动、连接池和引擎。
 *
 * 它替代不了真正的 PostgreSQL：不校验口令（用户名只决定切到哪个角色），只有一个会话，事务一个接一个执行，
 * 看不出并发和锁的问题。
 */
import type { PGlite } from '@electric-sql/pglite';
import { createServer, type Socket } from 'node:net';

/** `scripts/supabase/workbench-fixture.mjs` 里用到的那几个函数。它是脚本，没有类型声明。 */
export interface Fixture {
  emptyProject(): Promise<PGlite>;
  mediaProject(): Promise<PGlite>;
  installedProject(): Promise<PGlite>;
  /** 联合部署：数据库里有登录平台的替身，权限函数是联合版本。 */
  jointProject(): Promise<PGlite>;
  account(
    db: PGlite,
    name: string,
    state?: { verified?: boolean; disabled?: boolean; admin?: boolean }
  ): Promise<string>;
  addMember(db: PGlite, user: string, permissions: readonly string[], team?: string): Promise<void>;
  as<T>(db: PGlite, user: string | null, work: () => Promise<T>, role?: string): Promise<T>;
  rows(db: PGlite, sql: string, params?: unknown[]): Promise<Record<string, unknown>[]>;
  value(db: PGlite, sql: string, params?: unknown[]): Promise<unknown>;
  catalogue(db: PGlite): Promise<Record<string, Record<string, unknown>>>;
  merge(
    db: PGlite,
    author: string,
    changes: Record<string, object | null> | readonly { entity: string; id: string; fields: object | null }[]
  ): Promise<string>;
  initialize(db: PGlite, admin: string, options?: { teamId?: string; environment?: string }): Promise<boolean>;
  template(key: string, fields?: Record<string, unknown>): Record<string, string | number | null>;
  resetCallerGrants(db: PGlite): Promise<void>;
  roles: Record<'admin' | 'merger' | 'editor' | 'reviewer' | 'viewer', string[]>;
}
export const fixture: Fixture = await import(
  new URL('../../../scripts/supabase/workbench-fixture.mjs', import.meta.url).href
);

/** 停在某个 schema 的库当时执行过的 SQL，同样没有类型声明。 */
export const { historicalSql }: { historicalSql(version: number): Promise<string> } = await import(
  new URL('../../../scripts/supabase/historical-database.mjs', import.meta.url).href
);

/** 挂在端口上的数据库。`exclusive` 里直接用 PGlite，期间别的连接都等着。 */
export interface TestDatabase {
  readonly db: PGlite;
  /** 某个角色的连接串。 */
  url(user: string): string;
  exclusive<T>(work: (db: PGlite) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

const startupCode = 196_608;

/** 前端消息的长度（含类型字节）；第一条启动消息没有类型字节。还没收全时返回 0。 */
function messageLength(buffer: Buffer, started: boolean): number {
  const header = started ? 5 : 4;
  if (buffer.length < header) return 0;
  const length = buffer.readInt32BE(header - 4) + (started ? 1 : 0);
  return buffer.length >= length ? length : 0;
}

/** 应答末尾是不是「可以接着发，且不在事务里」。 */
const idle = (reply: Uint8Array) =>
  reply.length >= 6 && Buffer.from(reply.slice(-6)).equals(Buffer.from([0x5a, 0, 0, 0, 5, 0x49]));

const loginRefused = (user: string) => {
  const fields = ['SFATAL', 'VFATAL', 'C28P01', `Mpassword authentication failed for user "${user}"`];
  const body = Buffer.from(`${fields.join('\0')}\0\0`);
  const header = Buffer.from([0x45, 0, 0, 0, 0]);
  header.writeInt32BE(body.length + 4, 1);
  return Buffer.concat([header, body]);
};

export async function serveDatabase(db: PGlite): Promise<TestDatabase> {
  let queue: Promise<unknown> = Promise.resolve();
  const sockets = new Set<Socket>();
  /** 排队独占数据库；返回的函数用来让给下一个。 */
  const acquire = async () => {
    const { promise, resolve } = Promise.withResolvers<void>();
    const before = queue;
    queue = promise;
    await before;
    return resolve;
  };
  const exclusive = async <T>(work: (database: PGlite) => Promise<T>) => {
    const release = await acquire();
    try {
      return await work(db);
    } finally {
      release();
    }
  };

  const serve = (socket: Socket) => {
    let buffer = Buffer.alloc(0);
    let user: string | undefined;
    let release: (() => void) | undefined;
    const leave = async () => {
      await db.exec('RESET ROLE');
      release?.();
      release = undefined;
    };
    const handle = async (message: Buffer) => {
      if (user === undefined) {
        if (message.readInt32BE(4) !== startupCode) return void socket.write('N');
        const parameters = message.subarray(8).toString().split('\0');
        user = parameters[parameters.indexOf('user') + 1]!;
        release = await acquire();
        const { rows } = await db.query('SELECT 1 FROM pg_roles WHERE rolname = $1 AND rolcanlogin', [user]);
        // 数据库对「没有这个账号」「不能登录」「口令不对」的回答是一样的
        if (rows.length > 0) socket.write(await db.execProtocolRaw(message));
        else socket.end(loginRefused(user));
        return leave();
      }
      if (!release) {
        release = await acquire();
        // 属主就是 PGlite 自己的超级用户；其他用户切到同名角色，权限检查照常生效
        await db.exec(user === 'postgres' ? 'RESET ROLE' : `SET ROLE "${user}"`);
      }
      const reply = await db.execProtocolRaw(message);
      if (reply.length > 0) socket.write(reply);
      if (idle(reply)) await leave();
    };
    let work = Promise.resolve();
    const drain = async () => {
      for (let length = messageLength(buffer, user !== undefined); length > 0;) {
        const message = Buffer.from(buffer.subarray(0, length));
        buffer = buffer.subarray(length);
        // 客户端道别时不交给数据库：那会把唯一的会话也结束掉
        if (user !== undefined && message[0] === 0x58) return void socket.end();
        await handle(message);
        length = messageLength(buffer, user !== undefined);
      }
    };
    sockets.add(socket);
    socket.on('data', (data: Buffer) => {
      buffer = Buffer.concat([buffer, data]);
      work = work.then(drain).catch(error => void socket.destroy(error as Error));
    });
    socket.on('error', () => undefined);
    socket.on('close', () => {
      sockets.delete(socket);
      // 连接断在事务中途时替它退掉，和真正的数据库一样
      void work.then(async () => {
        if (!release) return;
        await db.exec('ROLLBACK');
        await leave();
      });
    });
  };

  const server = createServer(serve);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('没有监听到端口');
  return {
    db,
    exclusive,
    url: user => `postgres://${user}:unused@127.0.0.1:${address.port}/postgres`,
    async close() {
      for (const socket of sockets) socket.destroy();
      await new Promise(resolve => server.close(resolve));
      await db.close();
    }
  };
}
