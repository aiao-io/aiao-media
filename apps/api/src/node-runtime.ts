import type { RelayRefusal } from '@aiao-media/api-contracts';
import { existsSync, mkdirSync, readdirSync, rmSync, statfsSync, statSync } from 'node:fs';
import { open, readFile, rename, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { nodeMediaInputs } from './node-media-inputs.ts';
import { uuid } from './product-http.ts';
import { missingRelayTask, relayResultBytesHeader, RelayTask, relayTaskLimits } from './relay-task.ts';
import type {
  RelayResultStore,
  RelayTaskContext,
  RelayTaskNamespace,
  WorkerEnv,
  WorkerRequest,
  WorkerSql
} from './worker-env.ts';

const missing = (error: unknown) => error instanceof Error && 'code' in error && error.code === 'ENOENT';
const identifier = (key: string) => {
  if (!uuid(key)) throw new Error('Invalid relay task identifier');
  return key;
};

/** 文件结果只存密文，完整落盘后才公布最终文件名。 */
class FileResults implements RelayResultStore {
  private readonly directory: string;
  constructor(directory: string) {
    this.directory = directory;
  }
  path(key: string) {
    return join(this.directory, `${identifier(key)}.bin`);
  }
  async put(key: string, value: Uint8Array<ArrayBuffer>) {
    const temporary = `${this.path(key)}.${crypto.randomUUID()}.pending`;
    try {
      const handle = await open(temporary, 'wx', 0o600);
      try {
        await handle.writeFile(value);
        await handle.sync();
      } finally {
        await handle.close();
      }
      await rename(temporary, this.path(key));
      const parent = await open(this.directory, 'r');
      try {
        await parent.sync();
      } finally {
        await parent.close();
      }
    } finally {
      await rm(temporary, { force: true });
    }
  }
  async get(key: string) {
    try {
      return { body: new Response(await readFile(this.path(key))).body! };
    } catch (error) {
      if (missing(error)) return null;
      throw error;
    }
  }
  async head(key: string) {
    try {
      return { size: (await stat(this.path(key))).size };
    } catch (error) {
      if (missing(error)) return null;
      throw error;
    }
  }
  async delete(key: string) {
    await rm(this.path(key), { force: true });
  }
}

// uses 是正在用它的请求、闹钟和生成；用完了才能关数据库、删文件
type Entry = { db: DatabaseSync; task: RelayTask; timer?: NodeJS.Timeout; uses: number; deleted: boolean };
/** 一个正在接单或生成的任务占着的名额：预留的暂存空间，和正在用它的提交与生成有几个。 */
type Slot = { bytes: number; uses: number };
/** 整台服务器同时接几个任务的默认值，由所有账号、所有类型共用。 */
const defaultMaxConcurrent = 2;
interface RuntimeOptions {
  directory: string;
  env?: WorkerEnv;
  request?: WorkerRequest;
  maxConcurrent?: number;
  maxResultBytes?: number;
}

/** 单进程生产适配：独占运行目录、持久任务和闹钟，复用既有任务状态机。 */
export class NodeRelayRuntime implements RelayTaskNamespace {
  private readonly options: RuntimeOptions;
  private readonly entries = new Map<string, Entry>();
  private readonly pending = new Set<Promise<unknown>>();
  // 正在接单或生成的任务，各自预留的暂存空间
  private readonly slots = new Map<string, Slot>();
  private readonly results: FileResults;
  private readonly inputs = nodeMediaInputs();
  private lease?: DatabaseSync;
  private closing = false;
  constructor(options: RuntimeOptions) {
    this.options = options;
    this.results = new FileResults(join(options.directory, 'results'));
  }
  async start() {
    mkdirSync(join(this.options.directory, 'tasks'), { recursive: true, mode: 0o700 });
    mkdirSync(join(this.options.directory, 'results'), { recursive: true, mode: 0o700 });
    this.lease = new DatabaseSync(join(this.options.directory, 'runtime.sqlite'));
    this.lease.exec('BEGIN EXCLUSIVE');
    for (const name of readdirSync(join(this.options.directory, 'results')))
      if (name.endsWith('.pending')) await rm(join(this.options.directory, 'results', name));
    const overdue: Promise<void>[] = [];
    for (const name of readdirSync(join(this.options.directory, 'tasks'))) {
      if (!name.endsWith('.sqlite')) continue;
      const id = identifier(name.slice(0, -7));
      const entry = this.activate(id);
      const at = this.alarmAt(entry.db);
      if (at === null) {
        await entry.task.ensureWatchdog();
        if (this.alarmAt(entry.db) === null) this.purge(id, entry);
      } else if (at > Date.now()) this.schedule(id, at);
      else
        overdue.push(
          this.alarm(id).catch(() => {
            console.error('Relay credit recovery will retry');
          })
        );
    }
    // 一起恢复：数据库没有回应时每个要等十几秒，一个个等会让服务很久起不来
    await Promise.all(overdue);
  }
  bindings(): { RELAY_TASKS: RelayTaskNamespace; RELAY_RESULTS: RelayResultStore; MEDIA_INPUTS: RelayResultStore } {
    return { RELAY_TASKS: this, RELAY_RESULTS: this.results, MEDIA_INPUTS: this.inputs.store };
  }
  idFromName(name: string) {
    return `relay-task:${identifier(name.replace(/^relay-task:/, ''))}`;
  }
  get(id: { toString(): string }) {
    const key = identifier(id.toString().replace(/^relay-task:/, ''));
    return { fetch: (input: RequestInfo | URL, init?: RequestInit) => this.fetch(key, new Request(input, init)) };
  }
  async fetch(id: string, request: Request) {
    const entry = this.entries.get(id);
    const known = entry ? !entry.deleted : existsSync(this.databasePath(id));
    const put = request.method === 'PUT';
    if (!known && !put && new URL(request.url).pathname !== '/abandon') return missingRelayTask();
    const bytes = Number(request.headers.get(relayResultBytesHeader)) || relayTaskLimits.mediaVideoBytes;
    // 同一个标识的第二次提交跟着第一次的名额：第一次被拒绝以后，它可能接着接单。它要的空间更大时，多出来的要另外算
    const held = this.slots.get(id);
    const creating = put && (!known || !!held);
    if (creating && bytes > (held?.bytes ?? 0) && !this.hasCapacity(bytes, held))
      return Response.json(
        { error: '服务器正忙，请稍后再提交；本次未扣积分。', reason: 'server_busy' satisfies RelayRefusal },
        { status: 429, headers: { 'cache-control': 'no-store' } }
      );
    if (!creating) return this.use(id, task => task.fetch(request));
    this.takeSlot(id, bytes);
    return this.track(this.use(id, task => task.fetch(request)).finally(() => this.leaveSlot(id)));
  }
  async settled() {
    while (this.pending.size) await Promise.allSettled([...this.pending]);
  }
  /** 退出前的收尾：不再接新任务，等在途任务做完；这段时间查询和取结果照常。 */
  async drain() {
    this.closing = true;
    await this.settled();
    for (const entry of this.entries.values()) entry.task.leave();
  }
  async close() {
    await this.drain();
    for (const entry of this.entries.values()) {
      clearTimeout(entry.timer);
      entry.db.close();
    }
    this.entries.clear();
    this.inputs.close();
    this.lease?.close();
    this.lease = undefined;
  }
  private databasePath(id: string) {
    return join(this.options.directory, 'tasks', `${identifier(id)}.sqlite`);
  }
  private alarmAt(db: DatabaseSync) {
    const row = db.prepare('SELECT at FROM relay_alarm WHERE id=1').get();
    return row ? Number(row.at) : null;
  }
  /** 退出前要等它结束。 */
  private track<T>(operation: Promise<T>) {
    const pending: Promise<unknown> = operation.catch(() => undefined).finally(() => this.pending.delete(pending));
    this.pending.add(pending);
    return operation;
  }
  /** 用着的时候不清理；用完了发现任务已经删掉，就连文件一起清掉。 */
  private async use<T>(id: string, operation: (task: RelayTask) => Promise<T>) {
    const entry = this.activate(id);
    entry.uses++;
    try {
      return await operation(entry.task);
    } finally {
      this.leave(id, entry);
    }
  }
  private leave(id: string, entry: Entry) {
    if (!--entry.uses && entry.deleted) this.purge(id, entry);
  }
  /** 不写 `bytes` 表示跟着已经占的名额；没有占过时不知道是哪种任务，按最大的算。 */
  private takeSlot(id: string, bytes?: number) {
    const slot = this.slots.get(id) ?? { bytes: bytes ?? relayTaskLimits.mediaVideoBytes, uses: 0 };
    slot.uses++;
    slot.bytes = Math.max(slot.bytes, bytes ?? 0);
    this.slots.set(id, slot);
  }
  private leaveSlot(id: string) {
    const slot = this.slots.get(id)!;
    if (!--slot.uses) this.slots.delete(id);
  }
  /** 放不放得下一个要占 `bytes` 的任务；`held` 是它已经占着的名额，不重复算。 */
  private hasCapacity(bytes: number, held?: Slot) {
    if (this.closing) return false;
    if (!held && this.slots.size >= (this.options.maxConcurrent ?? defaultMaxConcurrent)) return false;
    const directory = join(this.options.directory, 'results');
    const stored = readdirSync(directory).reduce((total, name) => total + statSync(join(directory, name)).size, 0);
    const others = [...this.slots.values()].filter(slot => slot !== held);
    const reserved = others.reduce((total, slot) => total + slot.bytes + 64, bytes + 64);
    const disk = statfsSync(directory);
    return (
      stored + reserved <= (this.options.maxResultBytes ?? 512 * 1024 * 1024) &&
      disk.bavail * disk.bsize - reserved >= 512 * 1024 * 1024
    );
  }
  private activate(id: string): Entry {
    const existing = this.entries.get(id);
    if (existing) return existing;
    const db = new DatabaseSync(this.databasePath(id));
    db.exec('PRAGMA synchronous=FULL; CREATE TABLE IF NOT EXISTS relay_alarm (id INTEGER PRIMARY KEY, at INTEGER)');
    const entry = { db, uses: 0, deleted: false } as Entry;
    const sql: WorkerSql = {
      exec: <Row extends Record<string, SqlStorageValue>>(query: string, ...values: SqlStorageValue[]) => {
        const statement = db.prepare(query);
        const bindings = values.map(value => (value instanceof ArrayBuffer ? new Uint8Array(value) : value));
        return statement.all(...bindings) as unknown as Row[];
      }
    };
    const context: RelayTaskContext = {
      storage: {
        sql,
        setAlarm: async time => {
          const at = Number(time);
          // 有任务就有闹钟：删掉以后又接了单，就不能再当成空的清掉
          entry.deleted = false;
          db.prepare('INSERT INTO relay_alarm VALUES (1,?) ON CONFLICT(id) DO UPDATE SET at=excluded.at').run(at);
          this.schedule(id, at);
        },
        getAlarm: async () => this.alarmAt(db),
        deleteAlarm: async () => {
          clearTimeout(entry.timer);
          db.exec('DELETE FROM relay_alarm');
        },
        deleteAll: async () => {
          db.exec('DROP TABLE IF EXISTS relay_task; DELETE FROM relay_alarm');
          entry.deleted = true;
        }
      },
      waitUntil: operation => {
        entry.uses++;
        this.takeSlot(id);
        void this.track(
          operation
            .catch(() => {
              console.error('Relay background operation failed');
            })
            .finally(() => {
              this.leaveSlot(id);
              this.leave(id, entry);
            })
        );
      }
    };
    entry.task = new RelayTask(context, { ...this.options.env, ...this.bindings() }, this.options.request);
    this.entries.set(id, entry);
    return entry;
  }
  private schedule(id: string, at: number) {
    const entry = this.entries.get(id)!;
    clearTimeout(entry.timer);
    entry.timer = setTimeout(
      () => {
        // 正在退出时不再开始新的收尾，不然数据库没有回应时会一直退不出去；闹钟留在任务文件里，下次启动接着做
        if (this.closing) return;
        void this.track(
          this.alarm(id).catch(() => {
            console.error('Relay expiry operation failed');
          })
        );
      },
      Math.max(0, at - Date.now())
    );
    entry.timer.unref();
  }
  private alarm(id: string) {
    return this.use(id, task => task.alarm());
  }
  /** 一步做完：中间没有等待，同一个标识这时再来提交，只会看到清理之前或者之后。 */
  private purge(id: string, entry: Entry) {
    clearTimeout(entry.timer);
    entry.db.close();
    rmSync(this.databasePath(id), { force: true });
    this.entries.delete(id);
  }
}
