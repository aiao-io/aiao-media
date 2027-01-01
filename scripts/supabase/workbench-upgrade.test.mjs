/**
 * 启用着工作台的库执行编号升级，到重跑 `install` 为止命令服务能不能启动（deploy/supabase/workbench.md 的「升级」）。
 * 升级会把工作台用的授权函数换回平台默认，新旧两版的命令服务启动前都查它。
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { serveDatabase } from '../../apps/workbench/test/database.ts';
import { serviceSettings, withService } from '../../apps/workbench/test/stack.ts';
import { buildJointUpgrade, buildProductionUpgrade, productionUpgrades } from './build-production-supabase-bundle.mjs';
import { bindVariables, grant, joinTenant } from './platform-standin.mjs';
import {
  account,
  catalogue,
  initialize,
  install,
  installedProject,
  jointProject,
  merge,
  template
} from './workbench-fixture.mjs';

/** 启动一次命令服务就关掉；启动不了时返回它列出的问题。 */
const startupProblems = env =>
  withService(env, async () => undefined).then(
    () => [],
    error => error.problems
  );

async function jointAccount(db) {
  const user = await account(db, 'admin');
  await joinTenant(db, user);
  await grant(db, user, 'admin');
  return user;
}

for (const { name, open, admin, upgrade, lost } of [
  {
    name: '独立部署',
    open: installedProject,
    admin: db => account(db, 'admin'),
    upgrade: async () => (await buildProductionUpgrade(productionUpgrades.at(-1).name)).sql,
    lost: [/^public\.rx_caller_grants\(\) 不是协作包的版本/]
  },
  {
    name: '联合部署',
    open: jointProject,
    admin: jointAccount,
    upgrade: async () => bindVariables((await buildJointUpgrade()).sql),
    lost: [/^media_private\.console_role\(\) 不是媒体版本/, /^public\.rx_caller_grants\(\) 不是协作包的版本/]
  }
])
  test(`${name}：编号升级以后没有重跑安装，命令服务不启动；安装以后能启动，公开的模板不变`, async () => {
    const database = await serveDatabase(await open());
    const env = serviceSettings(database, 'http://127.0.0.1:1');
    try {
      const before = await database.exclusive(async db => {
        await db.exec('ALTER ROLE admin_collaboration LOGIN');
        const owner = await admin(db);
        await initialize(db, owner);
        await merge(db, owner, { one: template('cup') });
        return catalogue(db);
      });
      assert.deepEqual(await startupProblems(env), []);

      await database.exclusive(async db => db.exec(await upgrade()));
      const problems = await startupProblems(env);
      assert.equal(problems.length, lost.length, problems.join('\n'));
      for (const [index, pattern] of lost.entries()) assert.match(problems[index], pattern);

      await database.exclusive(install);
      assert.deepEqual(await startupProblems(env), []);
      assert.deepEqual(await database.exclusive(catalogue), before);
    } finally {
      await database.close();
    }
  });
