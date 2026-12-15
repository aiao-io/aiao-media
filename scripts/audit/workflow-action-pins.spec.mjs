import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';

import { auditGithubDir, findUnpinnedUses } from './workflow-action-pins.mjs';

const PINNED = 'actions/checkout@d23441a48e516b6c34aea4fa41551a30e30af803 # v6';

test('可变 tag 被抓出来', () => {
  const offenders = findUnpinnedUses('ci.yml', [
    'jobs:',
    '  a:',
    '    steps:',
    '      - uses: codecov/codecov-action@v7'
  ]);

  assert.deepEqual(offenders, ['ci.yml:4 -> codecov/codecov-action@v7']);
});

test('分支名、语义化版本、`stable` 这类可变引用一并被抓', () => {
  const offenders = findUnpinnedUses('ci.yml', [
    '      - uses: foo/bar@main',
    '      - uses: foo/bar@v1.2.3',
    '      - uses: dtolnay/rust-toolchain@stable'
  ]);

  assert.equal(offenders.length, 3);
});

test('40 位十六进制 SHA 通过', () => {
  assert.deepEqual(findUnpinnedUses('ci.yml', [`      - uses: ${PINNED}`]), []);
});

test('短 SHA 不算钉住 —— 它可以被后续碰撞的新对象抢走', () => {
  const offenders = findUnpinnedUses('ci.yml', ['      - uses: actions/checkout@d23441a']);

  assert.deepEqual(offenders, ['ci.yml:1 -> actions/checkout@d23441a']);
});

// 本仓库自己的 reusable workflow 不是第三方代码，它跟着同一个 commit 走，
// 钉 SHA 反而会让每次改 ci.yml 都要同步改调用方。
test('本仓库的 reusable workflow（./.github/…）豁免', () => {
  const offenders = findUnpinnedUses('aiao-media.yml', ['    uses: ./.github/workflows/ci.yml']);

  assert.deepEqual(offenders, []);
});

// 镜像 tag 和 git tag 一样可以被重新指向；docker:// 引用只认 sha256 digest。
test('docker:// 引用必须带 @sha256 digest，可变 tag 被抓出来', () => {
  const digest = 'a'.repeat(64);
  assert.deepEqual(findUnpinnedUses('ci.yml', [`      - uses: docker://alpine:3.20@sha256:${digest}`]), []);
  assert.deepEqual(findUnpinnedUses('ci.yml', [`      - uses: docker://ghcr.io/o/i@sha256:${digest}`]), []);
  assert.deepEqual(
    findUnpinnedUses('ci.yml', [
      '      - uses: docker://alpine:3.20',
      '      - uses: docker://alpine:latest',
      '      - uses: docker://alpine',
      `      - uses: docker://alpine@sha256:${'a'.repeat(63)}`,
      '      - uses: docker://alpine@sha512:abc'
    ]),
    [
      'ci.yml:1 -> docker://alpine:3.20',
      'ci.yml:2 -> docker://alpine:latest',
      'ci.yml:3 -> docker://alpine',
      `ci.yml:4 -> docker://alpine@sha256:${'a'.repeat(63)}`,
      'ci.yml:5 -> docker://alpine@sha512:abc'
    ]
  );
});

test('完全没有 ref 的 uses 也是可变引用', () => {
  const offenders = findUnpinnedUses('ci.yml', ['      - uses: foo/bar']);

  assert.deepEqual(offenders, ['ci.yml:1 -> foo/bar']);
});

test('注释掉的 uses 不算', () => {
  assert.deepEqual(findUnpinnedUses('ci.yml', ['      # - uses: foo/bar@v1']), []);
});

// 复合 action（.github/actions/*/action.yml）里也 `uses:` 第三方 action，
// 只扫 workflows/ 会漏掉半个供应链面，所以审计入口取整个 .github。
test('仓库现状：.github 下全部 workflow 与复合 action 通过（回归护栏）', async () => {
  const githubDir = path.resolve(import.meta.dirname, '../../.github');

  assert.deepEqual(await auditGithubDir(githubDir), []);
});
