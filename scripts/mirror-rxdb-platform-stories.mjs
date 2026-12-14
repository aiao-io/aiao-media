/**
 * 生成 requirements/external/rxdb-platform-stories.json：aiao-io/rxdb 平台故事（rxdb:US-XXX）的镜像索引。
 *
 * 平台故事留在 aiao-io/rxdb，本仓库的能力引用（story frontmatter 的 `capabilities`）由
 * scripts/check-requirements.mjs 对照这份索引校验。索引钉在一个固定提交上，升级 `@aiao/rxdb-*`
 * 时用对应版本 tag 重新生成：
 *
 *   node scripts/mirror-rxdb-platform-stories.mjs <rxdb 检出目录> v0.0.29
 *
 * 只读 rxdb 检出的 git 对象（ls-tree / show），不改它的工作区。
 */
import { execFileSync } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { platformStoryIndexPath } from './check-requirements.mjs';

const [checkout, ref] = process.argv.slice(2);
if (!checkout || !ref) {
  console.error('用法: node scripts/mirror-rxdb-platform-stories.mjs <rxdb 检出目录> <tag 或提交>');
  process.exit(1);
}
const git = (...args) =>
  execFileSync('git', ['-C', checkout, ...args], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
const commit = git('rev-parse', `${ref}^{commit}`).trim();
const files = git('ls-tree', '-r', '--name-only', commit, 'requirements/stories')
  .split('\n')
  .filter(path => /\/US-\d{3}-[^/]+\.md$/.test(path))
  .sort();
// 同一编号目录下还有不带 frontmatter 的附件（验证记录、方案对比），它们不是故事，不进索引。
const entries = files.flatMap(path => {
  const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---/.exec(git('show', `${commit}:${path}`));
  if (!frontmatter) return [];
  // 逐行取 id / title：rxdb 有标题含 `: ` 的故事（US-222），按 YAML 严格解析会报错，而索引只需要这两个字段原文。
  const field = name =>
    /^(['"]?)(.*)\1$/.exec(new RegExp(`^${name}:[ \t]*(.+?)[ \t]*$`, 'm').exec(frontmatter[1])?.[1] ?? '')[2];
  const id = path.split('/').at(-1).slice(0, 'US-000'.length);
  const title = field('title');
  if (field('id') !== id || !title) throw new Error(`${path}: frontmatter 的 id 与文件名不符或缺 title`);
  return [{ id, title, path, url: `https://github.com/aiao-io/rxdb/blob/${commit}/${path}` }];
});
const duplicates = entries.filter((entry, index) => entries.findIndex(other => other.id === entry.id) !== index);
if (duplicates.length) throw new Error(`重复的平台故事编号：${duplicates.map(entry => entry.path).join(', ')}`);
const output = resolve(import.meta.dirname, '..', platformStoryIndexPath);
await mkdir(dirname(output), { recursive: true });
await writeFile(output, `${JSON.stringify(entries, null, 2)}\n`);
console.log(`${entries.length} 条平台故事 → ${platformStoryIndexPath}（aiao-io/rxdb@${commit}）`);
