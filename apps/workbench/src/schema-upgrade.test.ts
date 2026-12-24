import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fixture, serveDatabase } from '../test/database.ts';
import { openInstalled } from '../test/stack.ts';
import { runCommand } from './commands.ts';
import { installFiles } from './install-files.ts';
import type { Environment } from './settings.ts';

/**
 * 只登记过提示词模板的工作台升到编号 2（MEDIA-US-310 AC1）。编号 1 的清单从现在这份里取第一个实体得到：
 * `scripts/schema-manifest.spec.mjs` 保证它和编号 1 登记时一个字节都不差。
 */
test('从编号 1 升到 2：先演练不改数据，登记后多出五个实体，已有模板和公开目录不变', async () => {
  const database = await serveDatabase(await openInstalled());
  const directory = await mkdtemp(join(tmpdir(), 'aiao-media-workbench-upgrade-'));
  const run = async (command: string, env: Environment = {}) => {
    const lines: string[] = [];
    const base: Environment = {
      ADMIN_OWNER_DATABASE_URL: database.url('postgres'),
      ADMIN_DATABASE_URL: database.url('admin_collaboration'),
      ADMIN_TEAM_ID: 'aiao-media',
      MEDIA_WORKBENCH_ENVIRONMENT: 'test'
    };
    await runCommand(command.split(' '), { env: { ...base, ...env }, log: line => lines.push(line) });
    return lines.join('\n');
  };
  const versions = () =>
    database.exclusive(async db => [
      await fixture.value(db, 'SELECT schema_version FROM rx_team.workbenches'),
      await fixture.value(db, 'SELECT schema_version FROM media_private.workbench')
    ]);
  const content = () =>
    database.exclusive(async db => ({
      records: await fixture.rows(db, 'SELECT entity, entity_id, fields FROM rx_team.records ORDER BY entity_id'),
      catalogue: await fixture.catalogue(db)
    }));
  try {
    const current = JSON.parse(await readFile((await installFiles()).schema, 'utf8')) as {
      schemaVersion: number;
      entities: { entity: string }[];
    };
    assert.equal(current.schemaVersion, 2);
    assert.deepEqual(
      current.entities.map(({ entity }) => entity),
      ['PromptTemplate', 'ProviderConnection', 'ImageModel', 'ImageModelOption', 'MediaCapability', 'CapabilityVoice']
    );
    const first = join(directory, 'version-1.json');
    await writeFile(first, JSON.stringify({ schemaVersion: 1, entities: current.entities.slice(0, 1) }));

    const admin = await database.exclusive(db => fixture.account(db, 'admin'));
    await run('init', { ADMIN_INITIAL_USER_ID: admin, ADMIN_SCHEMA_FILE: first });
    assert.deepEqual(await versions(), [1, 1]);
    const before = await content();
    assert.equal(before.records.length, 11);

    const release = { ADMIN_RELEASE_ID: 'release-2' };
    assert.match(await run('register-schema --dry-run', release), /可以登记数据模式 2/);
    assert.deepEqual(await versions(), [1, 1]);
    assert.match(await run('register-schema', release), /已登记数据模式 2/);
    assert.deepEqual(await versions(), [2, 2]);
    assert.deepEqual(await content(), before);
  } finally {
    await database.close();
    await rm(directory, { recursive: true, force: true });
  }
});
