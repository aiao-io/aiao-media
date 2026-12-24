import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { assertAdminSupabaseBoundary, scanAdminSupabaseBoundary } from './verify-admin-supabase-boundary.mjs';

async function fixture(bundle, source = 'export const auth = true;') {
  const root = await mkdtemp(join(tmpdir(), 'aiao-media-admin-boundary-'));
  const bundleRoot = join(root, 'bundle');
  const sourceRoot = join(root, 'source');
  await writeFile(join(root, 'placeholder'), '');
  await mkdir(bundleRoot);
  await mkdir(sourceRoot);
  await writeFile(join(bundleRoot, 'main.js'), bundle);
  await writeFile(join(sourceRoot, 'app.ts'), source);
  return { root, bundleRoot, sourceRoot };
}

test('允许 publishable key 和 Supabase Auth 调用，拒绝旧登录代理和旧 Edge Function 的调用方', async () => {
  const fixtureRoot = await fixture('const key = "sb_publishable_fixture";');
  try {
    await assertAdminSupabaseBoundary(fixtureRoot);
  } finally {
    await rm(fixtureRoot.root, { recursive: true, force: true });
  }

  for (const call of ['fetch("/api/admin/login")', 'client.functions.invoke("admin-api")']) {
    for (const [bundle, source] of [
      ['export {};', call],
      [call, 'export {};']
    ]) {
      const legacy = await fixture(bundle, source);
      try {
        await assert.rejects(assertAdminSupabaseBoundary(legacy), /旧的管理入口|legacy admin caller/, call);
      } finally {
        await rm(legacy.root, { recursive: true, force: true });
      }
    }
  }
});

test('拒绝 secret key 出现在生产 bundle', async () => {
  const fixtureRoot = await fixture('const key = "sb_secret_123456789012345678901234";');
  try {
    const report = await scanAdminSupabaseBoundary(fixtureRoot);
    assert.equal(report.bundleFindings.length, 1);
    await assert.rejects(assertAdminSupabaseBoundary(fixtureRoot), /service-role key value/);
  } finally {
    await rm(fixtureRoot.root, { recursive: true, force: true });
  }
});

/** 现造的假令牌：签名是固定文字，不能通过任何验签。 */
const token = (header, payload) =>
  [header, payload].map(part => Buffer.from(JSON.stringify(part)).toString('base64url')).join('.') +
  '.c2lnbmF0dXJlLWZpeHR1cmU';

test('拒绝静态 JWT：自建环境的 HS256 与托管环境的 ES256，anon 公开 key 除外', async () => {
  const hs256 = { alg: 'HS256', typ: 'JWT' };
  const es256 = { alg: 'ES256', kid: 'fixture-key-id-0001', typ: 'JWT' };
  for (const [name, value] of [
    ['HS256 service_role', token(hs256, { iss: 'supabase', role: 'service_role', exp: 4102444800 })],
    ['ES256 service_role', token(es256, { iss: 'supabase', role: 'service_role', exp: 4102444800 })],
    ['登录用户的令牌', token(hs256, { sub: '00000000-0000-4000-8000-000000000001', role: 'authenticated' })],
    ['没有角色的令牌', token(hs256, { iss: 'supabase' })]
  ]) {
    const fixtureRoot = await fixture(`const key = "${value}";`);
    try {
      const report = await scanAdminSupabaseBoundary(fixtureRoot);
      assert.deepEqual(
        report.bundleFindings.map(finding => finding.name),
        ['JWT secret value'],
        name
      );
    } finally {
      await rm(fixtureRoot.root, { recursive: true, force: true });
    }
  }
  const anon = await fixture(`const key = "${token(hs256, { iss: 'supabase', role: 'anon', exp: 4102444800 })}";`);
  try {
    await assertAdminSupabaseBoundary(anon);
  } finally {
    await rm(anon.root, { recursive: true, force: true });
  }
});

test('报告不带出命中的密钥', async () => {
  const value = token({ alg: 'HS256', typ: 'JWT' }, { role: 'service_role' });
  const fixtureRoot = await fixture(`const key = "${value}";`);
  try {
    await assert.rejects(assertAdminSupabaseBoundary(fixtureRoot), error => {
      assert.match(error.message, /JWT secret value/);
      assert.ok(!error.message.includes(value.slice(0, 20)));
      return true;
    });
  } finally {
    await rm(fixtureRoot.root, { recursive: true, force: true });
  }
});
