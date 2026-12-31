import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { validateSupabaseAuthConfig } from '../../apps/web/src/app/supabase-auth-config.ts';

const assignment = /^globalThis\.__AIAO_SUPABASE_CONFIG__ = ([\s\S]+);\s*$/;
const entry = /\bsrc="\/(app-config(?:-[a-f0-9]{16})?\.js)"/g;

/**
 * 解析构建产物里的 app-config.js。
 * @returns 公开账号配置；`null` 表示构建时 AIAO_SUPABASE_URL / AIAO_SUPABASE_ANON_KEY 为空，账号服务关闭。
 */
export function readAccountConfig(source) {
  const match = assignment.exec(source);
  if (!match) throw new Error('app-config.js 不是账号配置脚本。');
  const value = JSON.parse(match[1]);
  return value === null ? null : validateSupabaseAuthConfig(value);
}

/** 读取 `browser/index.html` 唯一引用的（带指纹的）app-config 脚本里的账号配置。 */
export async function readBuiltAccountConfig(browserDirectory) {
  const html = await readFile(resolve(browserDirectory, 'index.html'), 'utf8');
  const files = [...html.matchAll(entry)].map(match => match[1]);
  if (files.length !== 1) throw new Error('index.html 必须恰好引用一个 app-config 脚本。');
  return readAccountConfig(await readFile(resolve(browserDirectory, files[0]), 'utf8'));
}

/** 向 Cloudflare 部署缺少的凭据，每项一句说明。 */
export const missingCloudflareCredentials = env =>
  ['CLOUDFLARE_API_TOKEN', 'CLOUDFLARE_ACCOUNT_ID']
    .filter(name => !env[name]?.trim())
    .map(name => `${name} 为空：部署需要仓库 secret ${name}。`);

/**
 * 正式部署前必须具备的配置；dry run 只校验产物本身。
 * @returns 缺失项的说明，空数组表示可以部署。
 */
export function deploymentProblems({ dryRun, env, account }) {
  if (dryRun) return [];
  const problems = missingCloudflareCredentials(env);
  if (account === null)
    problems.push(
      '构建产物没有账号服务配置：构建时 AIAO_SUPABASE_URL / AIAO_SUPABASE_ANON_KEY 为空（仓库或 production environment 的 vars）。'
    );
  return problems;
}
