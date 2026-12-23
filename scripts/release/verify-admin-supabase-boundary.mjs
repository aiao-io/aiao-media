import { stat } from 'node:fs/promises';
import { relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readTextFiles, secretFindings } from './bundle-secrets.mjs';

const scriptDirectory = resolve(fileURLToPath(import.meta.url), '..');
const repositoryRoot = resolve(scriptDirectory, '..', '..');
const defaultBundleRoot = resolve(repositoryRoot, 'dist/apps/admin/browser');
const adminSourceRoot = resolve(repositoryRoot, 'apps/admin/src');

/** 后台不再使用的两条旧管理入口：密码登录代理和持有服务端密钥的 Edge Function。 */
const legacyCaller = /\/api\/admin\/login|\badmin-api\b/;

export async function scanAdminSupabaseBoundary({ bundleRoot = defaultBundleRoot, sourceRoot = adminSourceRoot } = {}) {
  const sourceFiles = await readTextFiles(sourceRoot);
  const sourceCallers = sourceFiles.filter(({ text }) => legacyCaller.test(text));
  const bundleExists = await stat(bundleRoot)
    .then(value => value.isDirectory())
    .catch(() => false);
  const bundleFiles = bundleExists ? await readTextFiles(bundleRoot) : [];
  const bundleFindings = [
    ...bundleFiles
      .filter(({ text }) => legacyCaller.test(text))
      .map(({ path }) => ({ file: relative(repositoryRoot, path), name: 'legacy admin caller' })),
    ...secretFindings(bundleFiles)
  ];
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
