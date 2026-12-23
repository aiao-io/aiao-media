import assert from 'node:assert/strict';
import { chmod, mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mock, test } from 'node:test';
import { parseEnv } from 'node:util';
import { devPorts } from './check-ports.mjs';
import { addDevelopmentMembers, serviceSettings, writeServiceSettings } from './prepare-workbench.mjs';
import proxy from './proxy.conf.mjs';

const local = {
  url: 'http://127.0.0.1:54321',
  env: {
    ANON_KEY: 'public-key',
    SERVICE_ROLE_KEY: 'private-key',
    JWT_SECRET: 'signing-key',
    POSTGRES_PASSWORD: 'owner'
  }
};

test('the command service listens on the checked port and never gets a signing key or the service role key', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'aiao-media-workbench-'));
  const file = join(directory, 'tmp/local-dev.env');
  try {
    const settings = serviceSettings(local, 'postgresql://admin_collaboration:secret@127.0.0.1:54322/postgres');
    await writeServiceSettings(file, settings);
    // 上次留下的文件权限更宽时也要收紧
    await chmod(file, 0o644);
    await writeServiceSettings(file, settings);
    assert.equal((await stat(file)).mode & 0o777, 0o600);
    const text = await readFile(file, 'utf8');
    assert.deepEqual({ ...parseEnv(text) }, settings);
    for (const name of ['SERVICE_ROLE_KEY', 'JWT_SECRET', 'POSTGRES_PASSWORD'])
      assert.ok(!text.includes(local.env[name]));

    const port = Number(settings.ADMIN_API_PORT);
    assert.deepEqual(
      devPorts.filter(([, used]) => used === port).map(([name]) => name),
      ['Workbench']
    );
    assert.equal(proxy['/collaboration-api/**'].target, `http://127.0.0.1:${port}`);
    const admin = devPorts.find(([name]) => name === 'Admin');
    assert.equal(settings.ADMIN_ALLOWED_ORIGINS, `http://localhost:${admin[1]}`);
    // 8088 是后台模板默认用的，两边常常同时开着
    assert.ok(devPorts.every(([, used]) => used !== 8088));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('only accounts that are not members yet are added, so roles changed by hand stay', async () => {
  const rpc = mock.fn(async name => ({
    data: name === 'rx_team_members' ? [{ user_id: 'editor-id' }] : {},
    error: null
  }));
  const accounts = [
    { id: 'editor-id', role: 'editor' },
    { id: 'reviewer-id', role: 'reviewer' }
  ];
  await addDevelopmentMembers({ client: { rpc } }, 'team', accounts);
  assert.deepEqual(
    rpc.mock.calls.map(({ arguments: args }) => args),
    [
      ['rx_team_members', { p_team_id: 'team' }],
      ['media_console_add_member', { p_target: 'reviewer-id', p_permissions: ['read', 'comment', 'review'] }]
    ]
  );
  rpc.mock.mockImplementation(async () => ({ data: null, error: new Error('refused') }));
  await assert.rejects(addDevelopmentMembers({ client: { rpc } }, 'team', accounts), /refused/);
});
