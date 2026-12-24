import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseError } from 'pg';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { prepareMediaRuntimeRole } from './sso-role';

/** 只记住账号在不在和它的口令，够看清「先写文件还是先建账号」。 */
const database = vi.hoisted(() => ({ password: null as string | null, failure: null as Error | null }));
vi.mock('pg', async original => {
  const actual = await original<typeof import('pg')>();
  class Pool {
    private readonly options: { connectionString: string };
    constructor(options: { connectionString: string }) {
      this.options = options;
    }
    async query(sql: string, values: string[] = []) {
      if (sql.includes('sso_runtime_target_ready')) return { rows: [{ ready: true }] };
      if (sql.includes('FROM pg_roles'))
        return database.password ? { rowCount: 1, rows: [{ rolcanlogin: true }] } : { rowCount: 0, rows: [] };
      if (sql.includes('quote_literal')) return { rows: [{ value: `'${values[0]}'` }] };
      if (sql.includes('sso_runtime_ready'))
        return { rows: [{ ready: new URL(this.options.connectionString).password === database.password }] };
      if (!sql.includes('CREATE ROLE')) throw new Error(`Unexpected query: ${sql}`);
      if (database.failure) throw database.failure;
      database.password = /PASSWORD '([^']+)'/.exec(sql)![1];
      return { rows: [] };
    }
    end() {
      return Promise.resolve();
    }
  }
  return { ...actual, default: { ...actual.default, Pool } };
});

let root: string;
let environment: NodeJS.ProcessEnv;
let output: string;
beforeEach(async () => {
  Object.assign(database, { password: null, failure: null });
  root = await mkdtemp(join(tmpdir(), 'aiao-sso-role-'));
  const administrator = join(root, 'dba-url');
  await writeFile(administrator, 'postgresql://postgres:fixture@127.0.0.1:5432/postgres\n', { mode: 0o600 });
  output = join(root, 'private', 'media-db-url');
  environment = {
    MEDIA_PLATFORM_APP_ID: 'aiao-media',
    MEDIA_OAUTH_CLIENT_ID: '00000000-0000-4000-8000-000000000010',
    MEDIA_SSO_ADMIN_DATABASE_FILE: administrator,
    MEDIA_SSO_DATABASE_FILE: output
  };
});
afterEach(() => rm(root, { recursive: true, force: true }));

it('建好账号和 0600 连接文件，重跑时两样都不变', async () => {
  await expect(prepareMediaRuntimeRole(environment)).resolves.toEqual({ databaseFile: output });
  const url = new URL((await readFile(output, 'utf8')).trim());
  expect([url.username, url.password]).toEqual(['media_sso_login', database.password]);
  expect((await stat(output)).mode & 0o777).toBe(0o600);
  await prepareMediaRuntimeRole(environment);
  expect((await readFile(output, 'utf8')).trim()).toBe(url.href);
});

it('连接文件写不成时不建账号，改好权限后重跑就行', async () => {
  await mkdir(join(root, 'private'), { mode: 0o500 });
  await expect(prepareMediaRuntimeRole(environment)).rejects.toMatchObject({ code: 'EACCES' });
  expect(database.password).toBeNull();
  await chmod(join(root, 'private'), 0o700);
  await expect(prepareMediaRuntimeRole(environment)).resolves.toEqual({ databaseFile: output });
});

it('已有一个空文件时先报错，不建账号，也不动那个文件', async () => {
  await mkdir(join(root, 'private'));
  await writeFile(output, '', { mode: 0o600 });
  await expect(prepareMediaRuntimeRole(environment)).rejects.toMatchObject({ code: 'EEXIST' });
  expect(database.password).toBeNull();
  expect(await readFile(output, 'utf8')).toBe('');
});

it('数据库拒绝建账号时收回刚写的文件，重跑不受影响', async () => {
  database.failure = new DatabaseError('permission denied to create role', 0, 'error');
  await expect(prepareMediaRuntimeRole(environment)).rejects.toThrow('permission denied');
  await expect(stat(output)).rejects.toMatchObject({ code: 'ENOENT' });
  database.failure = null;
  await expect(prepareMediaRuntimeRole(environment)).resolves.toEqual({ databaseFile: output });
});

it.each([
  new Error('Connection terminated unexpectedly'),
  // 连接被重置时 pg 原样交出系统错误，它也带 syscall
  Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET', syscall: 'read' })
])('建账号时断线（$message），不知道成没成，文件要留着：里面是唯一一份口令', async failure => {
  database.failure = failure;
  await expect(prepareMediaRuntimeRole(environment)).rejects.toThrow(failure.message);
  const { password } = new URL((await readFile(output, 'utf8')).trim());
  // 其实已经建成了：重跑直接可用
  Object.assign(database, { password, failure: null });
  await expect(prepareMediaRuntimeRole(environment)).resolves.toEqual({ databaseFile: output });
});
