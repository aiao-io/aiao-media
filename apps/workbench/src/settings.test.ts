import assert from 'node:assert/strict';
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { required, requiredAccount, secret } from './settings.ts';

test('没给或给了空串都算缺少，说明里写出变量名', () => {
  assert.throws(() => required({}, 'SUPABASE_URL'), { message: '缺少环境变量 SUPABASE_URL' });
  assert.throws(() => required({ SUPABASE_URL: '' }, 'SUPABASE_URL'), { message: '缺少环境变量 SUPABASE_URL' });
  assert.equal(required({ SUPABASE_URL: 'http://db' }, 'SUPABASE_URL'), 'http://db');
});

test('账号标识只收小写的 UUID', () => {
  const id = '3f0e6a5e-6a0f-4c0a-9d5a-0c6a5b1f2e3d';
  assert.equal(requiredAccount({ ADMIN_INITIAL_USER_ID: id }, 'ADMIN_INITIAL_USER_ID'), id);
  for (const value of ['someone@example.test', id.toUpperCase(), `${id} `])
    assert.throws(() => requiredAccount({ ADMIN_INITIAL_USER_ID: value }, 'ADMIN_INITIAL_USER_ID'), /要填账号的 UUID/);
});

test('口令可以来自环境变量或只有属主能读的文件，拒绝时不带出内容', async context => {
  const directory = await mkdtemp(join(tmpdir(), 'aiao-media-workbench-settings-'));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const file = async (name: string, content: string, mode: number) => {
    const path = join(directory, name);
    await writeFile(path, content);
    await chmod(path, mode);
    return path;
  };
  const from = (env: Record<string, string>) => secret(env, 'ADMIN_DATABASE_URL');

  assert.equal(await from({ ADMIN_DATABASE_URL: 'in-environment' }), 'in-environment');
  for (const mode of [0o400, 0o600])
    assert.equal(await from({ ADMIN_DATABASE_URL_FILE: await file(`ok-${mode}`, 'in-file\n', mode) }), 'in-file');

  const refused: [Record<string, string>, RegExp][] = [
    [{}, /缺少环境变量 ADMIN_DATABASE_URL，或者用 ADMIN_DATABASE_URL_FILE/],
    [{ ADMIN_DATABASE_URL: 'hidden', ADMIN_DATABASE_URL_FILE: await file('both', 'hidden', 0o600) }, /只能给一个/],
    [{ ADMIN_DATABASE_URL_FILE: await file('open', 'hidden', 0o644) }, /只有属主能读/],
    [{ ADMIN_DATABASE_URL_FILE: directory }, /要指向一个文件/],
    [{ ADMIN_DATABASE_URL_FILE: await file('empty', '\n', 0o600) }, /是空的/],
    [{ ADMIN_DATABASE_URL_FILE: join(directory, 'missing') }, /ENOENT/]
  ];
  for (const [env, reason] of refused)
    await assert.rejects(from(env), (error: Error) => {
      assert.match(error.message, reason);
      assert.doesNotMatch(error.message, /hidden/);
      return true;
    });
});
