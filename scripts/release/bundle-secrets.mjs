import { readFile, readdir } from 'node:fs/promises';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repositoryRoot = resolve(import.meta.dirname, '..', '..');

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

/** 部署时才给的机密设置。产物里只该读它们的名字，不该出现写死的值。 */
const secretSettings = [
  '[A-Z_]*SERVICE_ROLE_KEY',
  '[A-Z_]*DATABASE_URL',
  '[A-Z_]*PASSWORD',
  '[A-Z_]*JWT_SECRET',
  'SECRET_KEY_BASE',
  'REALTIME_DB_ENC_KEY'
].join('|');
const settingValue = new RegExp(`\\b(?:${secretSettings})["']?\\s*[:=]\\s*(["'\`])[^"'\`\\s]{12,}\\1`);

const forbiddenContent = [
  {
    name: 'Supabase service-role key value',
    found: text => /\bsb_secret_[A-Za-z0-9._-]{20,}\b/.test(text)
  },
  { name: 'service-role key value', found: text => /\bservice_role[_-][A-Za-z0-9._-]{20,}\b/.test(text) },
  { name: 'secret setting value', found: text => settingValue.test(text) },
  { name: 'JWT secret value', found: hasPrivateToken },
  {
    // 只认带口令的；`postgresql://主机/库` 这样的说明文字不算
    name: 'database connection string',
    found: text => /\bpostgres(?:ql)?:\/\/[^\s:/@"'`$]+:[^\s@"'`$]+@/i.test(text)
  },
  // 设置口令的代码里是模板变量，不是口令
  { name: 'database role password', found: text => /\bPASSWORD\s+'(?!\$\{)[^']+'/i.test(text) },
  {
    name: 'common secret key prefix',
    found: text => /\b(?:sk_live|sk_test|sk-[A-Za-z0-9])[A-Za-z0-9_-]{16,}\b/.test(text)
  }
];

/** 一个目录下全部文件的路径和内容。 */
export async function readTextFiles(directory) {
  const entries = await readdir(directory, { withFileTypes: true, recursive: true });
  const paths = entries.filter(entry => entry.isFile()).map(entry => join(entry.parentPath, entry.name));
  return Promise.all(paths.sort().map(async path => ({ path, text: await readFile(path, 'utf8') })));
}

/** 在文件里找不该进产物的内容。只报文件和种类，不带出命中的原文。 */
export const secretFindings = files =>
  files.flatMap(({ path, text }) =>
    forbiddenContent
      .filter(({ found }) => found(text))
      .map(({ name }) => ({ file: relative(repositoryRoot, path), name }))
  );

/** 扫描一个构建产物目录；目录不存在、是空的或者带有机密都算失败。返回扫过的文件数。 */
export async function assertNoSecrets(directory) {
  const files = await readTextFiles(directory);
  if (files.length === 0) throw new Error(`产物是空的：${directory}`);
  const findings = secretFindings(files);
  if (findings.length > 0)
    throw new Error(`产物包含禁止内容：\n${findings.map(({ file, name }) => `${file}: ${name}`).join('\n')}`);
  return files.length;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const directory = resolve(process.argv[2] ?? '');
  const count = await assertNoSecrets(directory);
  console.log(`密钥扫描通过：${relative(repositoryRoot, directory)}，共 ${count} 个文件。`);
}
