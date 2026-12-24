import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';

const read = path => readFile(new URL(`../../${path}`, import.meta.url), 'utf8');

/** 每一处发给页面的内容安全策略，以及文件里应该有几条。 */
const sources = {
  'apps/web/public/_headers': 1,
  'apps/api/src/local-first-worker.ts': 1,
  'apps/desktop/src-tauri/tauri.conf.json': 1,
  'deploy/self-hosted/Caddyfile': 2,
  'deploy/self-sso-hosted/config.mjs': 1
};

// 音频和视频用 blob: 地址播放；没写 media-src 会退回 default-src 'self'，浏览器就不让播
for (const [path, count] of Object.entries(sources))
  test(`${path} 的内容安全策略允许播放本机音视频`, async () => {
    const policies = (await read(path)).match(/default-src 'self';[^"`\n]*/g) ?? [];
    assert.equal(policies.length, count);
    for (const policy of policies) assert.match(policy, /; media-src 'self' blob:;/);
  });
