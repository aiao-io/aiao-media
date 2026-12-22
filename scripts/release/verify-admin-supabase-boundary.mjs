import { readFile, readdir, stat } from 'node:fs/promises';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const scriptDirectory = resolve(fileURLToPath(import.meta.url), '..');
const repositoryRoot = resolve(scriptDirectory, '..', '..');
const defaultBundleRoot = resolve(repositoryRoot, 'dist/apps/admin/browser');
const adminSourceRoot = resolve(repositoryRoot, 'apps/admin/src');

/** 后台不再使用的两条旧管理入口：密码登录代理和持有服务端密钥的 Edge Function。 */
const legacyCaller = /\/api\/admin\/login|\badmin-api\b/;

const jsonWebToken = /\beyJ[A-Za-z0-9_-]{10,}\.(eyJ[A-Za-z0-9_-]{2,})\.[A-Za-z0-9_-]{10,}/g;

/**
 * 文本里有没有不该公开的 JWT。anon key 本来就要下发给浏览器，其余一律算泄漏；载荷解不开的也算，不放过截断或改过的令牌。
 * 不按长度筛：自建环境签的是 HS256，头段只有 36 个字符，比托管环境的短。
 */
function hasPrivateToken(text) {
  return [...text.matchAll(jsonWebToken)].some(([, payload]) => {
    try {
      return JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')).role !== 'anon';
    } catch {
      return true;
    }
  });
}

const forbiddenBundleContent = [
  {
    name: 'Supabase service-role key value',
    found: text => /\bsb_secret_[A-Za-z0-9._-]{20,}\b/.test(text)
  },
  { name: 'service-role key value', found: text => /\bservice_role[_-][A-Za-z0-9._-]{20,}\b/.test(text) },
  {
    name: 'service-role environment value',
    found: text => /SUPABASE_SERVICE_ROLE_KEY["']?\s*[:=]\s*["'][^"']{16,}["']/.test(text)
  },
  { name: 'JWT secret value', found: hasPrivateToken },
  {
    name: 'common secret key prefix',
    found: text => /\b(?:sk_live|sk_test|sk-[A-Za-z0-9])[A-Za-z0-9_-]{16,}\b/.test(text)
  }
];

async function filesUnder(directory) {
  const entries = await readdir(directory, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) files.push(...(await filesUnder(path)));
    else if (entry.isFile()) files.push(path);
  }
  return files.sort();
}

async function readTextFiles(directory) {
  const files = await filesUnder(directory);
  return Promise.all(files.map(async path => ({ path, text: await readFile(path, 'utf8') })));
}

export async function scanAdminSupabaseBoundary({ bundleRoot = defaultBundleRoot, sourceRoot = adminSourceRoot } = {}) {
  const sourceFiles = await readTextFiles(sourceRoot);
  const sourceCallers = sourceFiles.filter(({ text }) => legacyCaller.test(text));
  const bundleExists = await stat(bundleRoot)
    .then(value => value.isDirectory())
    .catch(() => false);
  const bundleFiles = bundleExists ? await readTextFiles(bundleRoot) : [];
  const bundleFindings = [];
  for (const { path, text } of bundleFiles) {
    if (legacyCaller.test(text)) {
      bundleFindings.push({ file: relative(repositoryRoot, path), name: 'legacy admin caller' });
    }
    for (const forbidden of forbiddenBundleContent) {
      if (forbidden.found(text)) bundleFindings.push({ file: relative(repositoryRoot, path), name: forbidden.name });
    }
  }
  return {
    bundleExists,
    sourceCallers: sourceCallers.map(({ path }) => relative(repositoryRoot, path)),
    bundleFindings
  };
}

export async function assertAdminSupabaseBoundary(options = {}) {
  const report = await scanAdminSupabaseBoundary(options);
  if (!report.bundleExists)
    throw new Error(`Admin production bundle 不存在：${options.bundleRoot ?? defaultBundleRoot}`);
  if (report.sourceCallers.length) throw new Error(`Admin 源码仍调用旧的管理入口：${report.sourceCallers.join(', ')}`);
  if (report.bundleFindings.length) {
    const details = report.bundleFindings.map(finding => `${finding.file}: ${finding.name}`).join('\n');
    throw new Error(`Admin bundle 包含禁止内容：\n${details}`);
  }
  return report;
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
  const report = await assertAdminSupabaseBoundary();
  console.log(
    `Admin Supabase boundary passed: ${report.bundleFindings.length} findings, ${report.sourceCallers.length} legacy callers.`
  );
}
