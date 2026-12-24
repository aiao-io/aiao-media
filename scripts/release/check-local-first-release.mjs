import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { access, mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { extname, relative, resolve } from 'node:path';
import { parseEnv } from 'node:util';
import { offlineWorker } from '../../apps/admin/scripts/build-offline-worker.mjs';
import { validateSupabaseAuthConfig } from '../../apps/web/src/app/supabase-auth-config.ts';
import { buildProductionUpgrade, productionUpgrades } from '../supabase/build-production-supabase-bundle.mjs';
import { buildTemplateSeed } from '../supabase/build-template-seed.mjs';
import { readBuiltAccountConfig } from './release-account.mjs';

const requiredResources = [
  'index.html',
  'admin/index.html',
  'admin/new-project.sql',
  'offline-shell.html',
  'offline-worker.js',
  'wa-sqlite/wa-sqlite-async.wasm'
];

/** 核对发布必需的文件：页面和离线资源齐全，后台的离线清单与打包的文件一致，升级 SQL 和模板种子与源文件生成的一致。 */
export async function checkRequiredResources(browser) {
  for (const required of requiredResources)
    await access(resolve(browser, required)).catch(() => {
      throw new Error(`Missing build resource: browser/${required}`);
    });
  const packaged = name =>
    readFile(resolve(browser, 'admin', name), 'utf8').catch(() => {
      throw new Error(`Missing build resource: browser/admin/${name}`);
    });
  const { source } = await offlineWorker(resolve(browser, 'admin'));
  if ((await packaged('offline-worker.js')) !== source)
    throw new Error('Admin offline worker does not match the packaged files: browser/admin/offline-worker.js');
  for (const { name } of productionUpgrades) {
    const { sql } = await buildProductionUpgrade(name);
    if ((await packaged(`upgrade-${name}.sql`)) !== sql)
      throw new Error(`Production upgrade bundle does not match migration sources: ${name}`);
  }
  if ((await packaged('seed-templates.sql')) !== buildTemplateSeed())
    throw new Error('Template seed does not match the starter templates: browser/admin/seed-templates.sql');
}

async function checkRelease() {
  const webRoot = resolve(import.meta.dirname, '../../apps/web');
  const output = resolve(webRoot, 'dist');
  const files = [];
  async function walk(directory) {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const path = resolve(directory, entry.name);
      if (entry.isDirectory()) await walk(path);
      else files.push(path);
    }
  }
  await walk(output);
  let env = {};
  try {
    env = parseEnv(await readFile(resolve(webRoot, '.env'), 'utf8'));
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;
  }
  const authEnv = { ...env, ...process.env };
  const publicAuthKey =
    authEnv.AIAO_SUPABASE_ANON_KEY ?
      validateSupabaseAuthConfig({
        url: authEnv.AIAO_SUPABASE_URL,
        anonKey: authEnv.AIAO_SUPABASE_ANON_KEY
      }).anonKey
    : null;
  const secrets = Object.entries({ ...env, ...process.env })
    .filter(
      ([name, value]) =>
        /KEY|TOKEN|PASSWORD|PASS|SECRET|PRIVATE|CREDENTIAL|DATABASE_URL/.test(name) &&
        typeof value === 'string' &&
        value.length >= 8 &&
        !(name === 'AIAO_SUPABASE_ANON_KEY' && value === publicAuthKey)
    )
    .map(([, value]) => Buffer.from(value));
  const inventory = [];
  for (const path of files) {
    const name = relative(output, path).split('\\').join('/');
    if (name.startsWith('server/') || /(^|\/)\.env|(^|\/)\.wrangler|\.map$/.test(name))
      throw new Error('Release contains a server, credential file, or source map');
    const bytes = await readFile(path);
    if (secrets.some(secret => bytes.includes(secret))) throw new Error('Credential scan failed; release blocked');
    if (name.startsWith('browser/') && bytes.length > 25 * 1024 * 1024) throw new Error('Static asset exceeds 25 MiB');
    if (
      name.startsWith('browser/') &&
      ['.js', '.html'].includes(extname(path)) &&
      /\/api\/auth\/|\/api\/image-config|\/api\/generations/.test(bytes.toString())
    )
      throw new Error('Legacy API dependency found in client output');
    inventory.push({
      path: name,
      bytes: bytes.length,
      sha256: createHash('sha256').update(bytes).digest('hex')
    });
  }
  await checkRequiredResources(resolve(output, 'browser'));
  if (files.length > 20000) throw new Error('Free static asset count exceeded');
  // 产物是否带账号服务配置只记录、不在这里拦：本地与 PR 的 dry run 允许没有配置，正式部署由 deploy-local-first.mjs 拒绝。
  const account = await readBuiltAccountConfig(resolve(output, 'browser'));
  if (account === null)
    console.warn(
      'Release built without account configuration (AIAO_SUPABASE_URL / AIAO_SUPABASE_ANON_KEY empty): dry run only.'
    );
  await mkdir(resolve(webRoot, 'tmp/local-first'), { recursive: true });
  await writeFile(
    resolve(webRoot, 'tmp/local-first/release.json'),
    JSON.stringify(
      {
        createdAt: new Date().toISOString(),
        sourceCommit: execFileSync('git', ['rev-parse', 'HEAD'], {
          encoding: 'utf8'
        }).trim(),
        workingTreeChanges: Boolean(
          execFileSync('git', ['status', '--porcelain'], {
            encoding: 'utf8'
          }).trim()
        ),
        account: account !== null,
        files: inventory
      },
      null,
      2
    )
  );
  console.log(
    `Release check passed: ${files.length} files; largest ${Math.max(...inventory.map(f => f.bytes))} bytes; no provider credentials, SSR runtime, source maps or legacy API calls.`
  );
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(import.meta.filename)) await checkRelease();
