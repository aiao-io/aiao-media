import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { deploymentProblems, readAccountConfig, readBuiltAccountConfig } from './release-account.mjs';

const account = { url: 'https://project.supabase.co', anonKey: 'sb_publishable_release_account_test' };
const script = value => `globalThis.__AIAO_SUPABASE_CONFIG__ = ${JSON.stringify(value)};\n`;
const credentials = { CLOUDFLARE_API_TOKEN: 'token', CLOUDFLARE_ACCOUNT_ID: 'account' };

test('读出构建产物里的账号配置，null 表示构建时没有配置账号服务', () => {
  assert.equal(readAccountConfig(script(null)), null);
  assert.deepEqual(readAccountConfig(script(account)), account);
  assert.throws(() => readAccountConfig('window.x = 1;\n'), /账号配置脚本/);
});

test('从 index.html 引用的指纹文件读取账号配置', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'release-account-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await writeFile(join(directory, 'index.html'), '<script src="/app-config-0123456789abcdef.js"></script>');
  await writeFile(join(directory, 'app-config-0123456789abcdef.js'), script(account));
  assert.deepEqual(await readBuiltAccountConfig(directory), account);
  await writeFile(join(directory, 'index.html'), '<html></html>');
  await assert.rejects(readBuiltAccountConfig(directory), /app-config/);
});

test('正式部署缺 Cloudflare 凭据或账号配置时逐项报出，不能静默部署', () => {
  assert.deepEqual(deploymentProblems({ dryRun: false, env: credentials, account }), []);
  const problems = deploymentProblems({ dryRun: false, env: { CLOUDFLARE_API_TOKEN: ' ' }, account: null });
  assert.equal(problems.length, 3, problems.join('\n'));
  assert.ok(problems.some(problem => problem.includes('CLOUDFLARE_API_TOKEN')));
  assert.ok(problems.some(problem => problem.includes('CLOUDFLARE_ACCOUNT_ID')));
  assert.ok(problems.some(problem => problem.includes('AIAO_SUPABASE_URL')));
});

test('dry run 只校验产物：不要求 Cloudflare 凭据，也允许没有账号配置的产物', () => {
  assert.deepEqual(deploymentProblems({ dryRun: true, env: {}, account: null }), []);
});
