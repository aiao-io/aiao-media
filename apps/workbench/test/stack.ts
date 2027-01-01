/** 整套本地环境：临时数据库、假的 PostgREST 和真的命令服务。 */
import type { AddressInfo } from 'node:net';
import { EditorClient, readPullRevision, readTrunk, type TrunkVersion } from '../src/editor-client.ts';
import { workbenchService } from '../src/service.ts';
import type { Environment } from '../src/settings.ts';
import { fixture, serveDatabase, type Fixture, type TestDatabase } from './database.ts';
import { serveRest, type TestRest } from './rest.ts';

const encoded = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
/** 只看声明，签名是假的：服务不验它，网关才验。 */
export const publicKey = (role = 'anon') => `${encoded({ alg: 'HS256' })}.${encoded({ role })}.x`;

/** 命令服务的设置，口令随便填：临时数据库不校验它。 */
export const serviceSettings = (database: TestDatabase, restUrl: string): Environment => ({
  SUPABASE_URL: restUrl,
  SUPABASE_ANON_KEY: publicKey(),
  ADMIN_DATABASE_URL: database.url('admin_collaboration'),
  ADMIN_ALLOWED_ORIGINS: 'https://media.example.test'
});

/** 装好的数据库，命令服务的账号已经能登录，相当于执行过 `service-password`。默认是独立部署。 */
export async function openInstalled(project = fixture.installedProject) {
  const db = await project();
  await db.exec('ALTER ROLE admin_collaboration LOGIN');
  return db;
}

export interface Stack {
  readonly database: TestDatabase;
  readonly rest: TestRest;
  readonly env: Environment;
}
export async function withStack(work: (stack: Stack) => Promise<void>, project?: Fixture['jointProject']) {
  const database = await serveDatabase(await openInstalled(project));
  const rest = await serveRest(database);
  try {
    await work({ database, rest, env: serviceSettings(database, rest.url) });
  } finally {
    await rest.close();
    await database.close();
  }
}

/** 启动命令服务，用完关掉。 */
export async function withService(env: Environment, work: (base: string) => Promise<void>): Promise<void> {
  const { server, close } = await workbenchService(env);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    await work(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
  } finally {
    await close();
  }
}

/** 某个账号的编辑者：假的 PostgREST 拿账号标识当令牌。 */
export function editorOf({ rest }: Stack, base: string, userId: string, teamId = 'aiao-media') {
  const client = new EditorClient({ commands: `${base}/collaboration-api`, teamId, userId, token: userId });
  const reading = { supabaseUrl: rest.url, supabaseKey: publicKey(), teamId, token: userId };
  const trunk = (): Promise<TrunkVersion[]> => readTrunk(reading);
  return {
    client,
    trunk,
    latest: async () => (await trunk()).at(-1)!,
    pullRevision: (pullId: string) => readPullRevision(reading, pullId)
  };
}
