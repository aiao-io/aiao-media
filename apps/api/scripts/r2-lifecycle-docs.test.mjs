import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const wrangler = JSON.parse(readFileSync(new URL('../wrangler.json', import.meta.url), 'utf8'));
const guide = name => readFileSync(new URL(`../../../deploy/cloudflare/${name}`, import.meta.url), 'utf8');
const { joint, ...current } = wrangler.env;

/** 几个环境绑定的全部 R2 bucket 名。 */
const boundBuckets = environments => [
  ...new Set(environments.flatMap(item => (item.r2_buckets ?? []).map(bucket => bucket.bucket_name)))
];

// 临时输入与任务结果都只在任务路径里显式删除：上传后没建任务、浏览器中途关闭的对象只能靠 bucket 的过期规则回收。
for (const [name, environments] of [
  ['local-first-pages.md', [wrangler, ...Object.values(current)]],
  ['joint.md', [joint]]
])
  test(`${name}：Worker 绑定的每个 R2 bucket 都在发布文档里创建，并配置 1 天过期规则`, () => {
    const deployGuide = guide(name);
    const buckets = boundBuckets(environments);
    assert.ok(buckets.length > 0);
    for (const bucket of buckets) {
      assert.match(deployGuide, new RegExp(`wrangler r2 bucket create ${bucket}\\n`), `${bucket} 缺少创建命令`);
      assert.match(
        deployGuide,
        new RegExp(`wrangler r2 bucket lifecycle add ${bucket} [a-z0-9-]+ --expire-days 1\\n`),
        `${bucket} 缺少 1 天过期规则`
      );
    }
  });
