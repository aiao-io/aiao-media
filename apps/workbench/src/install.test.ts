import assert from 'node:assert/strict';
import test from 'node:test';
import { fixture, serveDatabase } from '../test/database.ts';
import { runCommand } from './commands.ts';
import { describe } from './refusal.ts';

test('别的应用占着工作台的名字时，安装在改动数据库之前就停下，并写出是哪些', async () => {
  const database = await serveDatabase(await fixture.mediaProject());
  try {
    await database.exclusive(db => db.exec('CREATE TABLE public.admin_tasks (id int)'));
    await assert.rejects(
      runCommand(['install'], {
        env: { ADMIN_OWNER_DATABASE_URL: database.url('postgres') },
        log: () => undefined
      }),
      error => {
        assert.match(describe(error), /^name-guard\.sql：[\s\S]*不安装：\n {2}- public\.admin_tasks/);
        return true;
      }
    );
    const created = await database.exclusive(db =>
      fixture.value(db, `SELECT count(*)::int FROM pg_namespace WHERE nspname IN ('rx_team', 'admin_private')`)
    );
    assert.equal(created, 0);
  } finally {
    await database.close();
  }
});
