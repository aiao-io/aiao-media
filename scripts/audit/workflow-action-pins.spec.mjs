import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';

import { auditGithubDir, findUnpinnedUses } from './workflow-action-pins.mjs';

const PINNED = 'actions/checkout@d23441a48e516b6c34aea4fa41551a30e30af803 # v6';
const DIGEST = 'a'.repeat(64);

/** 一个只有一步的 workflow：`uses` 原样放进 steps。 */
const workflowStep = uses => `on: push\njobs:\n  a:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: ${uses}\n`;
const unpinned = (uses, file = '.github/workflows/ci.yml') => findUnpinnedUses(file, workflowStep(uses));

test('可变 tag 被抓出来，并报出文件与行号', () => {
  assert.deepEqual(unpinned('codecov/codecov-action@v7'), ['.github/workflows/ci.yml:6 -> codecov/codecov-action@v7']);
});

test('分支名、语义化版本、`stable`、没有 ref 都是可变引用', () => {
  for (const ref of ['foo/bar@main', 'foo/bar@v1.2.3', 'dtolnay/rust-toolchain@stable', 'foo/bar'])
    assert.equal(unpinned(ref).length, 1, ref);
});

test('40 位十六进制 SHA 通过，行尾注释与引号不影响取值', () => {
  assert.deepEqual(unpinned(PINNED), []);
  assert.deepEqual(unpinned(`'actions/checkout@d23441a48e516b6c34aea4fa41551a30e30af803'`), []);
});

test('短 SHA 不算钉住 —— 它可以被后续碰撞的新对象抢走', () => {
  assert.equal(unpinned('actions/checkout@d23441a').length, 1);
});

// 本仓库自己的 reusable workflow / 复合 action 不是第三方代码，跟着同一个 commit 走。
test('本仓库的 ./ 引用豁免（step 与 job 级 reusable workflow）', () => {
  assert.deepEqual(unpinned('./.github/actions/setup-workspace'), []);
  assert.deepEqual(
    findUnpinnedUses(
      '.github/workflows/aiao-media.yml',
      'on: push\njobs:\n  checks:\n    uses: ./.github/workflows/ci.yml\n'
    ),
    []
  );
});

// 镜像 tag 和 git tag 一样可以被重新指向；docker:// 引用只认 sha256 digest。
test('docker:// 引用必须带 @sha256 digest，可变 tag 被抓出来', () => {
  assert.deepEqual(unpinned(`docker://alpine:3.20@sha256:${DIGEST}`), []);
  assert.deepEqual(unpinned(`docker://ghcr.io/o/i@sha256:${DIGEST}`), []);
  for (const ref of [
    'docker://alpine:3.20',
    'docker://alpine:latest',
    'docker://alpine',
    `docker://alpine@sha256:${'a'.repeat(63)}`,
    'docker://alpine@sha512:abc'
  ])
    assert.equal(unpinned(ref).length, 1, ref);
});

test('注释掉的 uses 不算', () => {
  const text =
    'on: push\njobs:\n  a:\n    runs-on: ubuntu-latest\n    steps:\n      # - uses: foo/bar@v1\n      - run: "true"\n';
  assert.deepEqual(findUnpinnedUses('.github/workflows/ci.yml', text), []);
});

// 逐行正则只认 `- uses: x` 这一种排版；下面这些合法写法都会让可变引用溜过去。
test('flow style 的 steps 里的可变引用被抓出来', () => {
  const text =
    'on: push\njobs:\n  a:\n    runs-on: ubuntu-latest\n    steps: [{ uses: foo/bar@v1 }, { run: "true" }]\n';
  assert.deepEqual(findUnpinnedUses('.github/workflows/ci.yml', text), ['.github/workflows/ci.yml:5 -> foo/bar@v1']);
});

test('带引号的 uses 键也被认出来', () => {
  const text =
    'on: push\njobs:\n  a:\n    runs-on: ubuntu-latest\n    steps:\n      - \'uses\': foo/bar@v1\n      - "uses": foo/baz@v2\n';
  assert.deepEqual(findUnpinnedUses('.github/workflows/ci.yml', text), [
    '.github/workflows/ci.yml:6 -> foo/bar@v1',
    '.github/workflows/ci.yml:7 -> foo/baz@v2'
  ]);
});

test('job 级的第三方 reusable workflow 必须钉 SHA', () => {
  const text = 'on: push\njobs:\n  call:\n    uses: org/repo/.github/workflows/x.yml@main\n';
  assert.deepEqual(findUnpinnedUses('.github/workflows/ci.yml', text), [
    '.github/workflows/ci.yml:4 -> org/repo/.github/workflows/x.yml@main'
  ]);
});

test('复合 action 的 runs.steps 与 docker 型 action 的 runs.image 都要检查', () => {
  const composite =
    "name: x\nruns:\n  using: composite\n  steps:\n    - uses: foo/bar@v1\n    - run: 'true'\n      shell: bash\n";
  assert.deepEqual(findUnpinnedUses('.github/actions/x/action.yml', composite), [
    '.github/actions/x/action.yml:5 -> foo/bar@v1'
  ]);
  const docker = "name: x\nruns:\n  using: docker\n  image: 'docker://alpine:3.20'\n";
  assert.deepEqual(findUnpinnedUses('.github/actions/y/action.yml', docker), [
    '.github/actions/y/action.yml:4 -> docker://alpine:3.20'
  ]);
  const local = 'name: x\nruns:\n  using: docker\n  image: Dockerfile\n';
  assert.deepEqual(findUnpinnedUses('.github/actions/z/action.yml', local), []);
});

// 锚点定义在审计不看的位置（如 strategy.matrix）时，`steps: *x`、`- *x` 会把可变引用带进来；不展开就等于放行。
// workflow 与 action 里一律不允许锚点和别名。
test('YAML 别名直接报错，不被静默跳过', () => {
  const stepsAlias =
    'on: push\njobs:\n  a:\n    strategy:\n      matrix:\n        x: &s [{ uses: foo/bar@v1 }]\n    runs-on: ubuntu-latest\n    steps: *s\n';
  assert.throws(() => findUnpinnedUses('.github/workflows/ci.yml', stepsAlias), /别名/);
  const itemAlias =
    'on: push\njobs:\n  a:\n    strategy:\n      matrix:\n        x: &s { uses: foo/bar@v1 }\n    runs-on: ubuntu-latest\n    steps:\n      - *s\n';
  assert.throws(() => findUnpinnedUses('.github/workflows/ci.yml', itemAlias), /别名/);
  const action = 'name: x\nx: &s { uses: foo/bar@v1 }\nruns:\n  using: composite\n  steps:\n    - *s\n';
  assert.throws(() => findUnpinnedUses('.github/actions/x/action.yml', action), /别名/);
});

// job 的 container 与 services 镜像以 job 的 secrets 和 token 运行，和 docker:// 一样必须钉 digest。
test('job 的 container（字符串或 .image）与 services.*.image 必须带 @sha256 digest', () => {
  const job = body => `on: push\njobs:\n  a:\n    runs-on: ubuntu-latest\n${body}    steps:\n      - run: "true"\n`;
  const file = '.github/workflows/ci.yml';
  assert.deepEqual(findUnpinnedUses(file, job(`    container: node:24@sha256:${DIGEST}\n`)), []);
  assert.deepEqual(findUnpinnedUses(file, job(`    container:\n      image: ghcr.io/o/i@sha256:${DIGEST}\n`)), []);
  assert.deepEqual(
    findUnpinnedUses(file, job(`    services:\n      db:\n        image: postgres:17@sha256:${DIGEST}\n`)),
    []
  );
  assert.deepEqual(findUnpinnedUses(file, job('    container: node:24\n')), [`${file}:5 -> node:24`]);
  assert.deepEqual(findUnpinnedUses(file, job('    container:\n      image: node:latest\n')), [
    `${file}:6 -> node:latest`
  ]);
  assert.deepEqual(
    findUnpinnedUses(
      file,
      job('    services:\n      db:\n        image: postgres:17\n      cache: { image: redis }\n')
    ),
    [`${file}:7 -> postgres:17`, `${file}:8 -> redis`]
  );
  // 表达式在审计时取不到值，无法证明钉了 digest，按未钉处理。
  assert.deepEqual(findUnpinnedUses(file, job('    container: ${{ matrix.image }}\n')), [
    `${file}:5 -> \${{ matrix.image }}`
  ]);
  assert.throws(() => findUnpinnedUses(file, job('    services: [db]\n')), /services/);
  assert.throws(() => findUnpinnedUses(file, job('    container: [node]\n')), /container/);
});

test('解析失败或结构不对时直接报错，不当成「没有 uses」放行', () => {
  assert.throws(() => findUnpinnedUses('.github/workflows/ci.yml', 'jobs:\n  a: [unclosed\n'), /无法解析/);
  assert.throws(() => findUnpinnedUses('.github/workflows/ci.yml', 'jobs:\n  a: 1\n  a: 2\n'), /无法解析/);
  assert.throws(() => findUnpinnedUses('.github/workflows/ci.yml', 'name: x\n'), /jobs/);
  assert.throws(() => findUnpinnedUses('.github/workflows/ci.yml', 'jobs:\n  a:\n    steps: { uses: x }\n'), /steps/);
  assert.throws(
    () => findUnpinnedUses('.github/workflows/ci.yml', 'jobs:\n  a:\n    steps:\n      - uses: [foo/bar@v1]\n'),
    /uses/
  );
  assert.throws(() => findUnpinnedUses('.github/actions/x/action.yml', 'name: x\n'), /runs/);
});

// 复合 action（.github/actions/*/action.yml）里也 `uses:` 第三方 action，
// 只扫 workflows/ 会漏掉半个供应链面，所以审计入口取整个 .github。
test('仓库现状：.github 下全部 workflow 与复合 action 通过（回归护栏）', async () => {
  const githubDir = path.resolve(import.meta.dirname, '../../.github');
  assert.deepEqual(await auditGithubDir(githubDir), []);
});
