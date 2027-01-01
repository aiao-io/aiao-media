/**
 * 工作台 SQL 用例共用的临时库：按生产的顺序装产品 SQL、协作包（用它自己的安装命令，宿主模式）和 `infra/supabase/workbench/`，
 * 并按协作引擎的写入顺序模拟一次合并。只用内存里的 PGlite，不连任何服务。
 */
import { PGlite } from '@electric-sql/pglite';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { buildProductionBundle } from './build-production-supabase-bundle.mjs';
import { mediaSso, platformSchema, useClaims } from './platform-standin.mjs';

const application = resolve(import.meta.dirname, '../..');
const workbenchSql = join(application, 'infra/supabase/workbench');
const fromWorkbench = createRequire(join(application, 'apps/workbench/package.json'));
const packageDirectory = dirname(fromWorkbench.resolve('@aiao/rx-collaboration/package.json'));
const {
  CollaborationRepository,
  exampleMigrations,
  hostRefusalState,
  installAdmin,
  parseSchemaManifest,
  readMigrations,
  teamSqlDirectory,
  verifyInstallSet
} = await import(pathToFileURL(join(packageDirectory, 'dist/server/index.js')).href);
/** 协作包认的「宿主拒绝」错误码。 */
export { hostRefusalState };

export const team = 'aiao-media';
export const app = 'media';
export const roles = {
  admin: ['read', 'edit', 'comment', 'review', 'merge', 'manage'],
  merger: ['read', 'edit', 'comment', 'review', 'merge'],
  editor: ['read', 'edit', 'comment'],
  reviewer: ['read', 'comment', 'review'],
  viewer: ['read']
};

/** 产品自己的安装文件：带两位编号的，按文件名执行。 */
const workbenchSources = async () =>
  (await readdir(workbenchSql))
    .filter(name => /^\d\d-.*\.sql$/.test(name))
    .sort()
    .map(name => join(workbenchSql, name));
/** 平台的同步 SQL，协作包里带着同一份。 */
export const platformSource = name => join(packageDirectory, 'docker/sql', name);
/** 协作包写明自己往数据库里放了什么的那份清单。 */
export const installBaseline = async () =>
  JSON.parse(await readFile(join(packageDirectory, 'supabase/install-baseline-host.json'), 'utf8'));
/** 协作包装进别的应用时执行的全部 SQL：不含示例业务的迁移。 */
export async function hostSql() {
  const directory = await teamSqlDirectory();
  const team = (await readdir(directory)).filter(name => name.endsWith('.sql'));
  return [
    ...(await readMigrations()).filter(({ name }) => !exampleMigrations.includes(name)).map(({ sql }) => sql),
    ...(await Promise.all(team.map(name => readFile(join(directory, name), 'utf8'))))
  ];
}
export const workbenchSource = name => join(workbenchSql, name);
/** 只把授权函数换回平台默认，别的不动。升级平台 SQL 时就会这样。 */
export async function resetCallerGrants(db) {
  const sql = await readFile(platformSource('04-rx-utils-functions.sql'), 'utf8');
  await db.exec(/CREATE OR REPLACE FUNCTION public\.rx_caller_grants\(\)[\s\S]*?\$\$;/.exec(sql)[0]);
}

/**
 * 执行一个文件；失败时退掉它的事务，并写明是哪个文件。
 *
 * @param nested 已经在事务里：去掉文件自带的事务，由调用方决定提交还是退掉
 */
export async function run(db, path, { nested = false } = {}) {
  const sql = await readFile(path, 'utf8');
  try {
    await db.exec(nested ? sql.replace(/^(BEGIN|COMMIT);$/gm, '') : sql);
  } catch (error) {
    await db.exec('ROLLBACK');
    error.message = `${basename(path)}: ${error.message}`;
    throw error;
  }
}
export const rollback = db => run(db, workbenchSource('rollback.sql'));

/** 协作包要的是 pg 的连接，这里把 PGlite 包成那个样子：没有参数的可以是多条语句。 */
const connection = db => ({
  query: async (text, params) => (params ? db.query(text, params) : ((await db.exec(text)).at(-1) ?? { rows: [] })),
  on: () => undefined,
  off: () => undefined,
  release: () => undefined
});
/** 协作包自己的安装和核对。核对要在产品的 SQL 之前：产品会换掉它的授权函数。 */
export async function installPackage(db) {
  await installAdmin(connection(db), { mode: 'host' });
  assert.deepEqual(await packageDeviations(db), []);
}
/** 协作包自己的核对，不符合的逐条列出。 */
export const packageDeviations = db => verifyInstallSet(connection(db), { mode: 'host' });
export async function installWorkbench(db) {
  for (const path of await workbenchSources()) await run(db, path);
}
/** 工作台的完整安装，每次发版都整套重跑。 */
export async function install(db) {
  await installPackage(db);
  await installWorkbench(db);
}

/** 只带初始化包所依赖的 Auth、Realtime 和 Storage 对象的空项目，`public` 的默认授权与 Supabase 相同。 */
async function emptyProject() {
  const db = await PGlite.create();
  await db.exec(`
    CREATE ROLE anon;
    CREATE ROLE authenticated;
    CREATE ROLE service_role BYPASSRLS;
    ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO anon, authenticated, service_role;
    ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON FUNCTIONS TO anon, authenticated, service_role;
    ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON SEQUENCES TO anon, authenticated, service_role;
    CREATE SCHEMA auth;
    CREATE TABLE auth.users (
      id uuid PRIMARY KEY, email text, created_at timestamptz DEFAULT now(), last_sign_in_at timestamptz,
      banned_until timestamptz, email_confirmed_at timestamptz
    );
    CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$
      SELECT coalesce(
        nullif(current_setting('request.jwt.claim.sub', true), ''),
        nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'sub'
      )::uuid
    $$;
    CREATE FUNCTION auth.role() RETURNS text LANGUAGE sql STABLE AS $$ SELECT current_setting('role', true) $$;
    GRANT USAGE ON SCHEMA auth TO anon, authenticated, service_role;
    GRANT EXECUTE ON FUNCTION auth.uid(), auth.role() TO anon, authenticated, service_role;
    GRANT ALL ON auth.users TO service_role;
    CREATE SCHEMA realtime;
    CREATE TABLE realtime.messages (extension text, topic text);
    ALTER TABLE realtime.messages ENABLE ROW LEVEL SECURITY;
    GRANT USAGE ON SCHEMA realtime TO authenticated;
    GRANT SELECT ON realtime.messages TO authenticated;
    CREATE SCHEMA storage;
    CREATE TABLE storage.buckets (
      id text PRIMARY KEY, name text, public boolean, file_size_limit bigint, allowed_mime_types text[]
    );
    CREATE TABLE storage.objects (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(), bucket_id text, name text, owner uuid, owner_id text, metadata jsonb
    );
    ALTER TABLE storage.buckets ENABLE ROW LEVEL SECURITY;
    ALTER TABLE storage.objects ENABLE ROW LEVEL SECURITY;
    GRANT USAGE ON SCHEMA storage TO anon, authenticated, service_role;
    GRANT ALL ON storage.buckets, storage.objects TO anon, authenticated, service_role;
  `);
  return db;
}

let snapshots;
/** 装到不同程度的库各存一份快照：整套安装要几秒，用例多时逐个重装太慢。 */
async function buildSnapshots() {
  const db = await emptyProject();
  const directory = await mkdtemp(join(tmpdir(), 'aiao-media-workbench-'));
  try {
    await db.exec((await buildProductionBundle(join(directory, 'bootstrap.sql'))).sql);
    const media = await db.dumpDataDir('none');
    await install(db);
    return { media, installed: await db.dumpDataDir('none') };
  } finally {
    await db.close();
    await rm(directory, { recursive: true, force: true });
  }
}
async function restore(name) {
  snapshots ??= buildSnapshots();
  return PGlite.create({ loadDataDir: (await snapshots)[name] });
}
/** 只装了产品自己的 SQL，还没有工作台。 */
export const mediaProject = () => restore('media');
/** 装好了工作台，还没初始化。 */
export const installedProject = () => restore('installed');

let joint;
async function buildJoint() {
  const db = await mediaProject();
  try {
    await db.exec(platformSchema);
    await db.exec(await mediaSso());
    await install(db);
    return await db.dumpDataDir('none');
  } finally {
    await db.close();
  }
}
/** 联合部署装好了工作台，还没初始化。平台的部分是替身，令牌默认是从媒体登录的，见 `platform-standin.mjs`。 */
export async function jointProject() {
  joint ??= buildJoint();
  const db = await PGlite.create({ loadDataDir: await joint });
  await useClaims(db);
  return db;
}

/** 建一个账号。返回标识。 */
export async function account(db, name, { verified = true, disabled = false, admin = false } = {}) {
  await db.exec('RESET ROLE');
  const id = randomUUID();
  await db.query('INSERT INTO auth.users (id, email, email_confirmed_at) VALUES ($1, $2, $3)', [
    id,
    `${name}@example.test`,
    verified ? new Date() : null
  ]);
  await db.query('INSERT INTO public.media_workspaces (owner_id, request_id) VALUES ($1, $2)', [id, randomUUID()]);
  if (disabled) await setDisabled(db, id, true);
  if (admin) await db.query('INSERT INTO public.media_admin_memberships (user_id) VALUES ($1)', [id]);
  return id;
}
export async function setDisabled(db, id, disabled) {
  await db.query(
    `INSERT INTO public.media_accounts (user_id, disabled) VALUES ($1, $2)
     ON CONFLICT (user_id) DO UPDATE SET disabled = excluded.disabled`,
    [id, disabled]
  );
}

/** 以某个登录账号执行，结束后换回属主。`user` 为空时是访客。 */
export async function as(db, user, work, role = user ? 'authenticated' : 'anon') {
  await db.query("SELECT set_config('request.jwt.claim.sub', $1, false)", [user ?? '']);
  await db.exec(`SET ROLE ${role}`);
  try {
    return await work();
  } finally {
    await db.exec('RESET ROLE');
    await db.query("SELECT set_config('request.jwt.claim.sub', '', false)");
  }
}

export const rows = async (db, sql, params) => (await db.query(sql, params)).rows;
/** 第一行第一列。 */
export const value = async (db, sql, params) => Object.values((await rows(db, sql, params))[0] ?? {})[0];

/** 初始化：先由协作包建工作区，再启用。与初始化命令的两步相同。 */
export async function initialize(db, admin, { teamId = team, environment = 'test' } = {}) {
  const email = await value(db, 'SELECT email FROM auth.users WHERE id = $1', [admin]);
  await new CollaborationRepository({ connect: async () => connection(db) }).initialize({
    teamId,
    appId: app,
    name: '内容工作台',
    bootstrapKey: `bootstrap-${teamId}`,
    admin: { id: admin, email, verified: true },
    schema: parseSchemaManifest(
      JSON.parse(await readFile(join(application, 'schema/collaboration-schema.json'), 'utf8'))
    )
  });
  return value(db, 'SELECT media_private.workbench_activate($1, $2, $3)', [teamId, app, environment]);
}

export const memberOf = async (db, user, teamId = team) =>
  (await rows(db, 'SELECT * FROM rx_team.members WHERE team_id = $1 AND user_id = $2', [teamId, user]))[0];
/** 属主直接放一名成员，省掉用例里与它无关的添加步骤。 */
export async function addMember(db, user, permissions, teamId = team) {
  await db.query(
    `INSERT INTO rx_team.members (team_id, user_id, email, permissions, generation, active)
     SELECT $1, id::text, email, $3, 1, true FROM auth.users WHERE id = $2`,
    [teamId, user, permissions]
  );
}
export const setPermissions = async (db, user, permissions, teamId = team) =>
  db.query('SELECT public.rx_team_set_permissions($1, $2, $3, $4)', [
    teamId,
    user,
    permissions,
    await generation(db, user, teamId)
  ]);
/** 成员表对登录角色不可读，权限代次要以属主身份取。 */
async function generation(db, user, teamId) {
  const role = await value(db, 'SELECT current_user');
  await db.exec('RESET ROLE');
  const current = (await memberOf(db, user, teamId))?.generation ?? 0;
  await db.exec(`SET ROLE ${role}`);
  return current;
}

const fingerprint = 'a'.repeat(64);
/**
 * 模拟一次压缩合并，按协作引擎的写入顺序（分支提交 → 合并提交 → 主干内容 → 主干登记 → 引用），在一个事务里。
 *
 * @param changes 提示词模板的记录标识到字段，值为 null 表示删除；别的实体写成 `{ entity, id, fields }` 的列表
 * @param role 执行写入的角色，默认就是命令服务用的那个
 */
export async function merge(db, author, changes, { teamId = team, role = 'admin_collaboration' } = {}) {
  const scope = [teamId, app];
  const list =
    Array.isArray(changes) ? changes : (
      Object.entries(changes).map(([id, fields]) => ({ entity: 'PromptTemplate', id, fields }))
    );
  const [branch, commit] = [randomUUID(), randomUUID()];
  const insertCommit = (id, parent) =>
    db.query(
      `INSERT INTO rx_team.commits
         (team_id, app_id, commit_id, parent_ids, kind, message, author_id, created_at, content_fingerprint, uploaded_by)
       VALUES ($1, $2, $3, ARRAY[$4], 'normal', '改模板', $5, now(), $6, $5)`,
      [...scope, id, parent, author, fingerprint]
    );
  const insertChanges = async id => {
    for (const [index, { entity, id: record, fields }] of list.entries())
      await db.query(
        `INSERT INTO rx_team.commit_changes
           (team_id, app_id, commit_id, sequence, unit_id, namespace, entity, entity_id, operation, patch, inverse_patch, origin)
         VALUES ($1, $2, $3, $4, $5, 'media', $10, $6, $7, $8, $9, 'local')`,
        [
          ...scope,
          id,
          index,
          randomUUID(),
          record,
          fields ? 'insert' : 'delete',
          fields && JSON.stringify(fields),
          fields ? null : '{}',
          entity
        ]
      );
  };
  await db.exec('BEGIN');
  try {
    await db.exec(`SET LOCAL ROLE ${role}`);
    const head = await value(
      db,
      `SELECT head FROM rx_team.refs WHERE team_id = $1 AND app_id = $2 AND ref = 'shared'`,
      scope
    );
    await insertCommit(branch, head);
    await insertChanges(branch);
    await insertCommit(commit, head);
    await insertChanges(commit);
    for (const { entity, id: record, fields } of list)
      if (fields)
        await db.query(
          `INSERT INTO rx_team.records (team_id, app_id, namespace, entity, entity_id, fields)
           VALUES ($1, $2, 'media', $5, $3, $4)
           ON CONFLICT (team_id, app_id, namespace, entity, entity_id) DO UPDATE SET fields = excluded.fields`,
          [...scope, record, JSON.stringify(fields), entity]
        );
      else
        await db.query(`DELETE FROM rx_team.records WHERE team_id = $1 AND app_id = $2 AND entity_id = $3`, [
          ...scope,
          record
        ]);
    const seq = await value(
      db,
      `INSERT INTO rx_team.trunk_commits (team_id, app_id, commit_id, mainline_seq)
       SELECT $1, $2, $3, coalesce(max(mainline_seq), 0) + 1 FROM rx_team.trunk_commits WHERE team_id = $1 AND app_id = $2
       RETURNING mainline_seq`,
      [...scope, commit]
    );
    await db.query(
      `INSERT INTO rx_team.trunk_commits (team_id, app_id, commit_id, merge_seq, squashed) VALUES ($1, $2, $3, $4, true)`,
      [...scope, branch, seq]
    );
    await db.query(
      `UPDATE rx_team.refs SET head = $3, revision = revision + 1, updated_by = $4
       WHERE team_id = $1 AND app_id = $2 AND ref = 'shared'`,
      [...scope, commit, author]
    );
    await db.exec('COMMIT');
    return commit;
  } catch (error) {
    await db.exec('ROLLBACK');
    throw error;
  }
}

/** 一条合格的公开模板，字段写法与浏览器提交上来的相同。 */
export const template = (key, fields = {}) => ({
  key,
  name: `模板 ${key}`,
  prompt: '清晨窗边的一只陶杯',
  image: '/prompt-art/ceramic-still.svg',
  alt: '窗边的陶杯',
  author: 'Aiao',
  source: 'Aiao 原创',
  rights: 'aiao-original-text-and-svg',
  needsReference: 0,
  visibility: 'public',
  ...fields
});
/** 媒体平台页里填过的一份配置：一个模型、一项能力。表是空的就看不出有没有被动过。 */
export const platformConfiguration = `
  INSERT INTO public.media_platform_configuration (id, revision, models, capabilities)
  VALUES ('default', 3, '[{"id":"poster-model","name":"海报模型"}]', '[{"id":"poster-video","kind":"video"}]');`;
/** 公开目录：标识到 `{ revision, ...payload }`。 */
export const catalogue = async db =>
  Object.fromEntries(
    (
      await rows(
        db,
        `SELECT key, revision, payload FROM public.media_public_content WHERE kind = 'template' ORDER BY key`
      )
    ).map(row => [row.key, { revision: Number(row.revision), ...row.payload }])
  );
