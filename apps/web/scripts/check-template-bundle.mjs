import { readdir, readFile } from 'node:fs/promises';
import { extname, relative, resolve } from 'node:path';
import { starterTemplates } from '../../../packages/api-contracts/src/starter-templates.ts';
import { buildTemplateSeed } from '../../../scripts/supabase/build-template-seed.mjs';

const text = new Set(['.js', '.html', '.css', '.json']);
/** esbuild 可能把中文写成 `\uXXXX`，还原后再比较。 */
const decode = source => source.replace(/\\u([0-9a-f]{4})/gi, (_, code) => String.fromCharCode(parseInt(code, 16)));

/**
 * 发布前核对：用户端产物不带任何首批模板（否则后台又撤不下来），管理端目录带着同一份清单生成的种子 SQL。
 * 封面图片照常随产物发布，所以只比较标题和正文，不比较标识和图片路径。
 */
export async function checkTemplateBundle(root = resolve(import.meta.dirname, '../dist/browser')) {
  const packaged = starterTemplates.flatMap(template => [template.title, template.prompt]);
  for (const entry of await readdir(root, { recursive: true, withFileTypes: true })) {
    const path = resolve(entry.parentPath, entry.name);
    const name = relative(root, path).split('\\').join('/');
    if (!entry.isFile() || name.startsWith('admin/') || !text.has(extname(name))) continue;
    if (name === 'prompt-runtime/catalog.js') throw new Error(`用户端产物里还有旧的模板运行时：${name}`);
    const source = decode(await readFile(path, 'utf8'));
    const found = packaged.find(value => source.includes(value));
    if (found) throw new Error(`用户端产物打包了提示词模板：${name}（${found.slice(0, 20)}）`);
  }
  if ((await readFile(resolve(root, 'admin/seed-templates.sql'), 'utf8')) !== buildTemplateSeed())
    throw new Error('admin/seed-templates.sql 与首批模板清单不一致。');
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(import.meta.filename)) {
  await checkTemplateBundle();
  console.log(`Template check passed: none of the ${starterTemplates.length} starter templates is in the web bundle.`);
}
