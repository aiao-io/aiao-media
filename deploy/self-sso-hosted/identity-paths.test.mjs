/**
 * 平台身份入口的放行清单，和浏览器代码真的会用到的名字比对（MEDIA-US-009 AC21、MEDIA-US-310 AC19）。
 *
 * 浏览器代码：两端应用、私有包，以及协作包、团队插件、Supabase 适配器里在浏览器运行的部分。
 * 数据库：装好工作台的联合部署，平台的部分是替身。
 */
import { transform } from 'esbuild';
import assert from 'node:assert/strict';
import { glob, readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { before, test } from 'node:test';
import { jointProject, rows } from '../../scripts/supabase/workbench-fixture.mjs';
import { procedures, tables } from './identity-paths.mjs';

const root = resolve(import.meta.dirname, '../..');

/** 浏览器代码里有、登录用户也能用，但不放行的。每一项写明原因。 */
const invitations = '媒体不用邀请，成员由管理员直接添加';
const closed = {
  admin_invitations: invitations,
  admin_invitation_preview: invitations,
  rx_team_invitations: invitations,
  rx_team_invite: invitations,
  rx_team_invitation_accept: invitations,
  rx_team_invitation_decline: invitations,
  rx_team_invitation_preview: invitations,
  rx_team_invitation_revoke: invitations,
  platform_has_shared_app_permission: '平台的函数，在平台入口自己的清单里'
};

/** 在浏览器里运行的源文件，注释已经去掉：注释里提到的名字不算用到。 */
async function browserSources() {
  const fromAdmin = createRequire(join(root, 'apps/admin/package.json'));
  const packages = [
    '@rx-admin-template/collaboration/package.json',
    '@aiao/rx-plugin-team',
    '@aiao/rx-adapter-supabase'
  ];
  const patterns = [
    'apps/admin/src/**/*.ts',
    'apps/web/src/**/*.ts',
    'packages/*/src/**/*.ts',
    ...packages.map(name => join(dirname(fromAdmin.resolve(name)).replace(/\/dist$/, ''), 'dist/**/*.js'))
  ];
  const sources = [];
  for await (const file of glob(patterns, { cwd: root })) {
    if (/\/dist\/(server|testing)\b|\.d\.ts$|\.(spec|test|testing|fixture)\.ts$|\/(testing|test-setup)\.ts$/.test(file))
      continue;
    const code = await readFile(resolve(root, file), 'utf8');
    const loader = file.endsWith('.ts') ? 'ts' : 'js';
    sources.push({
      file,
      code: (await transform(code, { loader, minifyWhitespace: true, legalComments: 'none' })).code
    });
  }
  return sources;
}

let sources;
/** `public` 里登录用户能用的表、视图和函数。 */
const usable = { tables: new Set(), procedures: new Set() };
before(async () => {
  sources = await browserSources();
  const db = await jointProject();
  try {
    for (const { name } of await rows(
      db,
      `SELECT relname AS name FROM pg_class WHERE relnamespace = 'public'::regnamespace AND relkind IN ('r', 'p', 'v')
         AND has_any_column_privilege('authenticated', oid, 'SELECT, INSERT, UPDATE')`
    ))
      usable.tables.add(name);
    for (const { name } of await rows(
      db,
      `SELECT proname AS name FROM pg_proc WHERE pronamespace = 'public'::regnamespace
         AND has_function_privilege('authenticated', oid, 'EXECUTE')`
    ))
      usable.procedures.add(name);
  } finally {
    await db.close();
  }
});

test('浏览器用到的表、视图和函数都放行；不放行的都写明了原因，没有多写', () => {
  const words = new Set(sources.flatMap(({ code }) => code.match(/[a-z]+_[a-z0-9_]+/g) ?? []));
  const unlisted = (names, listed) => [...names].filter(name => words.has(name) && !listed.includes(name));
  assert.deepEqual(
    [...unlisted(usable.tables, tables), ...unlisted(usable.procedures, procedures)].sort(),
    Object.keys(closed).sort()
  );
  // 只有命令服务调它，走本机的私有网关
  assert.ok(usable.procedures.has('media_console_identity') && !procedures.includes('media_console_identity'));
});

test('放行的每个名字数据库里都有，登录用户能用，没有写重', () => {
  for (const [listed, names] of [
    [tables, usable.tables],
    [procedures, usable.procedures]
  ]) {
    assert.deepEqual(
      listed.filter(name => !names.has(name)),
      []
    );
    assert.equal(new Set(listed).size, listed.length);
  }
});

test('函数名在代码里都写全了：拼出来的名字上面那条查不到', () => {
  // 只有前缀、后面接着拼的，和前缀单独放在一处备用的，都算
  const composed = sources.flatMap(({ file, code }) =>
    (code.match(/\bmedia_(console|sso_admin)_?(?![a-z0-9_])|\b(admin|rx_team)_[a-z_]*\$\{/g) ?? []).map(
      name => `${file}：${name}`
    )
  );
  assert.deepEqual(composed, []);
});
