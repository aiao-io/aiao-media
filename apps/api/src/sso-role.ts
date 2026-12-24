import { randomBytes } from 'node:crypto';
import { mkdir, open, rm } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import pg from 'pg';

/** 只打开一次：查权限和读内容的是同一个文件，中间不会被换掉。 */
async function privateFile(path: string) {
  const file = await open(path);
  try {
    const info = await file.stat();
    if (!info.isFile() || (info.mode & 0o077) !== 0) throw new Error('SSO secret file permissions must be 0600');
    return (await file.readFile('utf8')).trim();
  } finally {
    await file.close();
  }
}

/** 新建 0600 文件；没写完的没有用，删掉。 */
async function writePrivateFile(path: string, content: string) {
  const file = await open(path, 'wx', 0o600);
  try {
    await file.writeFile(content);
    await file.sync();
  } catch (error) {
    await rm(path);
    throw error;
  } finally {
    await file.close();
  }
}

/** 由 DBA 一次性创建仅继承 Media 专用无登录角色的账号，凭据只写独立 0600 文件。 */
export async function prepareMediaRuntimeRole(environment: NodeJS.ProcessEnv = process.env) {
  const app = environment['MEDIA_PLATFORM_APP_ID'];
  const client = environment['MEDIA_OAUTH_CLIENT_ID'];
  if (!app || !/^[a-z][a-z0-9-]{0,62}$/.test(app)) throw new Error('SSO application ID is invalid');
  if (!client || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(client))
    throw new Error('SSO OAuth client ID is invalid');
  const administratorFile = environment['MEDIA_SSO_ADMIN_DATABASE_FILE'];
  const outputFile = environment['MEDIA_SSO_DATABASE_FILE'];
  if (!administratorFile || !outputFile) throw new Error('SSO role provisioning file paths are missing');
  if (resolve(administratorFile) === resolve(outputFile)) throw new Error('SSO credential files must be distinct');
  const adminConnection = await privateFile(administratorFile);
  const target = new URL(adminConnection);
  if (target.protocol !== 'postgresql:' || !target.hostname || target.pathname !== '/postgres')
    throw new Error('SSO DBA database URL is invalid');
  const admin = new pg.Pool({
    connectionString: adminConnection,
    max: 1,
    connectionTimeoutMillis: 3000,
    statement_timeout: 5000
  });
  let secret;
  try {
    const targetReady = await admin.query<{ ready: boolean }>(
      'SELECT media_private.sso_runtime_target_ready($1,$2) AS ready',
      [app, client]
    );
    if (targetReady.rows[0]?.ready !== true)
      throw new Error('SSO OAuth client does not match the active registered app');
    const existing = await admin.query("SELECT rolcanlogin FROM pg_roles WHERE rolname='media_sso_login'");
    try {
      secret = await privateFile(outputFile);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    if (existing.rowCount) {
      if (!secret || existing.rows[0].rolcanlogin !== true)
        throw new Error('Existing SSO database login requires operator reconciliation');
    } else {
      if (secret) throw new Error('SSO database credential exists without its database role');
      const fresh = randomBytes(32).toString('base64url');
      const quoted = (await admin.query('SELECT quote_literal($1) AS value', [fresh])).rows[0].value as string;
      const connection = new URL(adminConnection);
      connection.username = 'media_sso_login';
      connection.password = fresh;
      const output = resolve(outputFile);
      await mkdir(dirname(output), { recursive: true, mode: 0o700 });
      // 先写好文件再建账号：口令只在这里出现一次，写不成就不该有账号
      await writePrivateFile(output, connection.href + '\n');
      try {
        await admin.query(
          `CREATE ROLE media_sso_login LOGIN INHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD ${quoted};
           GRANT media_sso_runtime TO media_sso_login;`
        );
      } catch (error) {
        // 数据库明确拒绝，文件就没有用。别的错误（断线、连接被重置）不知道账号建成没有，要留着
        if (error instanceof pg.DatabaseError) await rm(output);
        throw error;
      }
    }
  } finally {
    await admin.end();
  }
  const runtimeFile = resolve(outputFile);
  const runtimeConnection = await privateFile(runtimeFile);
  const runtime = new pg.Pool({
    connectionString: runtimeConnection,
    max: 1,
    connectionTimeoutMillis: 3000,
    statement_timeout: 5000
  });
  try {
    const ready = await runtime.query('SELECT media_private.sso_runtime_ready($1,$2) AS ready', [app, client]);
    if (ready.rows[0]?.ready !== true)
      throw new Error('SSO database login is not authorized for the registered app and organization');
  } finally {
    await runtime.end();
  }
  return { databaseFile: runtimeFile };
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(import.meta.filename)) {
  const result = await prepareMediaRuntimeRole();
  process.stdout.write(`Prepared an isolated Media database login at ${result.databaseFile}\n`);
}
