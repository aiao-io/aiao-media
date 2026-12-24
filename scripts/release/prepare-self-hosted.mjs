import { createHmac, randomBytes } from 'node:crypto';
import { appendFile, chmod, copyFile, cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { parseEnv } from 'node:util';
import { stringify } from 'yaml';
import { storageKongConfiguration } from '../supabase/storage-kong.mjs';

process.umask(0o077);
const root = resolve(import.meta.dirname, '../..');
// 默认放在忽略的目录；用例给一个临时目录，不碰已经准备好的部署文件
const directory = resolve(process.argv[2] ?? resolve(root, 'tmp/self-hosted'));
const envFile = resolve(directory, '.env');
await mkdir(resolve(directory, 'init'), { recursive: true });
await mkdir(resolve(directory, 'api/scripts'), { recursive: true });
await mkdir(resolve(directory, 'api/dist-node'), { recursive: true });
await mkdir(resolve(directory, '../data/relay'), { recursive: true, mode: 0o700 });
const origin = new URL(process.env.AIAO_DEPLOY_ORIGIN);
// 没给别名时沿用上次的，给空的才是去掉：升级时重跑只写规范域名，别名不能跟着没了
const requestedAliases = process.env.AIAO_DEPLOY_ALIASES;
const aliases = (requestedAliases ?? '')
  .split(',')
  .map(value => value.trim())
  .filter(Boolean);
const hostnamePattern =
  /^(?=.{1,253}$)(?:[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?\.)*[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?$/;
if (!hostnamePattern.test(origin.host) || aliases.some(alias => !hostnamePattern.test(alias) || alias.includes(':')))
  throw new Error('AIAO_DEPLOY_ORIGIN and AIAO_DEPLOY_ALIASES must use valid hostnames.');
if (aliases.includes(origin.host)) throw new Error('AIAO_DEPLOY_ALIASES must not include the canonical host.');
const publicHosts = [origin.host, ...aliases].join(' ');
if (
  origin.protocol !== 'https:' ||
  origin.pathname !== '/' ||
  origin.username ||
  origin.password ||
  origin.search ||
  origin.hash
)
  throw new Error('AIAO_DEPLOY_ORIGIN must be an HTTPS origin.');
const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url');
const jwtSecret = randomBytes(32).toString('hex');
const bootstrapSecret = randomBytes(32).toString('hex');
const workbenchPassword = randomBytes(24).toString('hex');
const apiUid = String(process.getuid?.() ?? 1000);
const apiGid = String(process.getgid?.() ?? 1000);
const token = role => {
  const now = Math.floor(Date.now() / 1000);
  const data = `${encode({ alg: 'HS256', typ: 'JWT' })}.${encode({ role, iss: 'aiao-media-cn', iat: now, exp: now + 10 * 365 * 86400 })}`;
  return `${data}.${createHmac('sha256', jwtSecret).update(data).digest('base64url')}`;
};
try {
  const env = {
    MEDIA_PUBLIC_HOST: origin.host,
    MEDIA_PUBLIC_HOSTS: publicHosts,
    POSTGRES_PASSWORD: randomBytes(24).toString('hex'),
    JWT_SECRET: jwtSecret,
    ANON_KEY: token('anon'),
    SERVICE_ROLE_KEY: token('service_role'),
    REALTIME_DB_ENC_KEY: randomBytes(8).toString('hex'),
    SECRET_KEY_BASE: randomBytes(48).toString('hex'),
    MEDIA_INSTALLATION_BOOTSTRAP_SECRET: bootstrapSecret,
    MEDIA_WORKBENCH_DB_PASSWORD: workbenchPassword,
    MEDIA_API_UID: apiUid,
    MEDIA_API_GID: apiGid
  };
  await writeFile(
    envFile,
    Object.entries(env)
      .map(([key, value]) => `${key}=${value}`)
      .join('\n') + '\n',
    { flag: 'wx', mode: 0o600 }
  );
} catch (error) {
  if (error.code !== 'EEXIST') throw error;
}
const existing = await readFile(envFile, 'utf8');
let env = parseEnv(existing);
if (env.MEDIA_PUBLIC_HOST !== origin.host) throw new Error('Existing deployment credentials belong to another origin.');
const additions = [];
if (!env.MEDIA_PUBLIC_HOSTS || (requestedAliases !== undefined && env.MEDIA_PUBLIC_HOSTS !== publicHosts))
  additions.push(`MEDIA_PUBLIC_HOSTS=${publicHosts}`);
if (!env.MEDIA_INSTALLATION_BOOTSTRAP_SECRET) additions.push(`MEDIA_INSTALLATION_BOOTSTRAP_SECRET=${bootstrapSecret}`);
if (!env.MEDIA_WORKBENCH_DB_PASSWORD) additions.push(`MEDIA_WORKBENCH_DB_PASSWORD=${workbenchPassword}`);
if (!env.MEDIA_API_UID) additions.push(`MEDIA_API_UID=${apiUid}`);
if (!env.MEDIA_API_GID) additions.push(`MEDIA_API_GID=${apiGid}`);
if (additions.length) {
  // 手工改过的文件末尾可能没有换行，直接接上去会弄坏最后一行
  const separator = existing.endsWith('\n') ? '' : '\n';
  await appendFile(envFile, `${separator}${additions.join('\n')}\n`, { mode: 0o600 });
  await chmod(envFile, 0o600);
  env = parseEnv(await readFile(envFile, 'utf8'));
}
if (env.MEDIA_API_UID !== apiUid || env.MEDIA_API_GID !== apiGid)
  throw new Error('Run prepare-self-hosted on the host that will run Docker.');
const kong = storageKongConfiguration(await readFile(resolve(root, 'infra/supabase/kong.template.yml'), 'utf8'), [
  origin.origin,
  'tauri://localhost'
]);
await writeFile(resolve(directory, 'kong.yml'), stringify(kong), { mode: 0o644 });
await chmod(resolve(directory, 'kong.yml'), 0o644);
await chmod(resolve(directory, '../data/relay'), 0o700);
for (const name of ['roles.sql', 'realtime.sql'])
  await copyFile(resolve(root, 'infra/supabase/init', name), resolve(directory, 'init', name));
// 这两个文件部署的人会按自己的机器改。已经有一份、又和新版不同时不覆盖，新版写在旁边由他合并
for (const name of ['compose.yaml', 'Caddyfile']) {
  const source = resolve(root, 'deploy/self-hosted', name);
  const target = resolve(directory, name);
  const current = await readFile(target, 'utf8').catch(error => {
    if (error.code !== 'ENOENT') throw error;
  });
  const kept = current !== undefined && current !== (await readFile(source, 'utf8'));
  await rm(`${target}.new`, { force: true });
  await copyFile(source, kept ? `${target}.new` : target);
  if (kept) console.log(`${name} 和新版不同，没有覆盖。新版在 ${name}.new，合并以后再启动。`);
}
for (const [source, destination] of [
  ['apps/api/scripts/start-node.mjs', 'api/scripts/start-node.mjs'],
  ['apps/api/dist-node/server.mjs', 'api/dist-node/server.mjs']
])
  await copyFile(resolve(root, source), resolve(directory, destination));
// 长期运行的容器里只放命令服务；安装、初始化这些要数据库属主权限的命令另放一个目录，只在部署时运行。
// 先删掉上一版，免得留下已经不用的 SQL
const workbench = resolve(root, 'apps/workbench/dist');
for (const name of ['workbench', 'workbench-install'])
  await rm(resolve(directory, name), { recursive: true, force: true });
await mkdir(resolve(directory, 'workbench'));
await copyFile(resolve(workbench, 'server.mjs'), resolve(directory, 'workbench/server.mjs'));
for (const name of ['workbench.mjs', 'collaboration-schema.json', 'sql'])
  await cp(resolve(workbench, name), resolve(directory, 'workbench-install', name), { recursive: true });
await writeFile(
  resolve(directory, 'public.env'),
  `AIAO_SUPABASE_URL=${origin.origin}\nAIAO_SUPABASE_ANON_KEY=${env.ANON_KEY}\nAIAO_SUPABASE_STORAGE_URL=${origin.origin}\n`,
  { mode: 0o600 }
);
console.log('Prepared self-hosted deployment files; private values remain in ignored tmp/self-hosted.');
