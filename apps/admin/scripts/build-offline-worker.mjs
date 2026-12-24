import { createHash } from 'node:crypto';
import { readdir, readFile, writeFile } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';

const script = 'offline-worker.js';
/** 不进清单、也不用带哈希的文件：断网时没有标签页图标不影响使用。 */
const skipped = new Set([script, 'favicon.ico']);
/** 与 offline-worker.js 和 Caddyfile 的 `@hashed` 一致。 */
const hashed = /-[A-Za-z0-9_-]{8}\.[a-z0-9]+$/;
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

/**
 * 后台离线脚本应有的内容：把每个文件的大小和摘要写进脚本。
 *
 * @remarks 页面引用的文件必须都带内容哈希：换版以后旧页面还开着，同名不同内容的文件会让它拿到另一版的代码。
 * SQL 只供下载，不进清单。
 * @param root - 后台静态文件的目录
 */
export async function offlineWorker(root) {
  const entries = await readdir(root, { recursive: true, withFileTypes: true });
  const names = entries
    .filter(entry => entry.isFile())
    .map(entry => relative(root, join(entry.parentPath, entry.name)).split(sep).join('/'))
    .filter(name => !skipped.has(name) && !name.endsWith('.sql'));
  if (!names.includes('index.html')) throw new Error('后台构建产物里没有 index.html。');
  const assets = [];
  for (const name of names) {
    const page = name === 'index.html';
    if (!page && !hashed.test(name)) throw new Error(`后台的文件名里没有内容哈希，不能离线使用：${name}`);
    const bytes = await readFile(join(root, name));
    assets.push({ path: page ? '/admin/' : `/admin/${name}`, size: bytes.length, sha256: sha256(bytes) });
  }
  assets.sort((a, b) => (a.path < b.path ? -1 : 1));
  const template = await readFile(join(import.meta.dirname, script), 'utf8');
  const manifest = { version: sha256(JSON.stringify(assets) + template), assets };
  return { manifest, source: `const MANIFEST = ${JSON.stringify(manifest)};\n${template}` };
}

/** 给打包好的后台生成 `/admin/offline-worker.js`。之后不能再改后台的文件，否则对不上清单，离线外壳装不上。 */
export async function buildOfflineWorker(root) {
  const { manifest, source } = await offlineWorker(root);
  await writeFile(join(root, script), source);
  return manifest;
}
