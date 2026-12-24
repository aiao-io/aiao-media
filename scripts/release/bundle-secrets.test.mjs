import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { assertNoSecrets, secretFindings } from './bundle-secrets.mjs';

const found = text => secretFindings([{ path: '/bundle/server.mjs', text }]).map(({ name }) => name);

test('数据库连接串、角色口令和写死的机密设置都拦下', () => {
  for (const [name, text] of [
    ['database connection string', 'connect("postgresql://admin_collaboration:fixture@db:5432/postgres")'],
    ['database connection string', "const url = 'postgres://supabase_admin:p%40ss@127.0.0.1/postgres'"],
    ['database role password', "ALTER ROLE admin_collaboration LOGIN PASSWORD 'fixture-password';"],
    ['secret setting value', 'process.env.ADMIN_SERVICE_PASSWORD = "fixture-password"'],
    ['secret setting value', 'define({"ADMIN_DATABASE_URL":"db.internal/postgres"})'],
    ['secret setting value', "SUPABASE_SERVICE_ROLE_KEY: 'fixture-service-role'"],
    ['secret setting value', 'JWT_SECRET = `0123456789abcdef`']
  ])
    assert.deepEqual(found(text), [name], text);
});

test('读环境变量、不带口令的地址和清空口令的 SQL 不算', () => {
  for (const text of [
    'const url = env["ADMIN_DATABASE_URL"] ?? "";',
    'throw new Error("缺少环境变量 ADMIN_SERVICE_PASSWORD");',
    'const usage = "postgresql://host:5432/postgres";',
    'const url = `postgresql://${user}:${password}@${host}/postgres`;',
    'ALTER ROLE admin_collaboration NOLOGIN PASSWORD NULL;',
    "return `ALTER ROLE ${role} WITH LOGIN PASSWORD '${verifier}'`;",
    'const key = "sb_publishable_fixture";'
  ])
    assert.deepEqual(found(text), [], text);
});

test('产物缺失或是空目录时失败，子目录也扫描，报错不带出原文', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'aiao-media-secrets-'));
  try {
    await assert.rejects(assertNoSecrets(join(directory, 'missing')), { code: 'ENOENT' });
    await assert.rejects(assertNoSecrets(directory), /产物是空的/);
    await writeFile(join(directory, 'server.mjs'), 'export {};');
    assert.equal(await assertNoSecrets(directory), 1);
    await mkdir(join(directory, 'sql/media'), { recursive: true });
    await writeFile(join(directory, 'sql/media/role.sql'), "CREATE ROLE a PASSWORD 'fixture-password';");
    await assert.rejects(assertNoSecrets(directory), error => {
      assert.match(error.message, /role\.sql: database role password/);
      assert.ok(!error.message.includes('fixture-password'));
      return true;
    });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
