import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { parse } from 'yaml';

import { commitConvention } from './commit-convention.mjs';
import {
  REVERT_TITLE,
  buildSubjectRegex,
  listCommitsInRange,
  parseCommitLog,
  parseMessage,
  parseRange,
  validateCommitMessage,
  visualizeWhitespace
} from './commit-lint.mjs';

const ok = message => assert.equal(validateCommitMessage(message, commitConvention).ok, true, message);
const bad = message => assert.equal(validateCommitMessage(message, commitConvention).ok, false, message);

test('合规的 type(scope): subject 通过，可带 ! 与正文', () => {
  ok('feat(web): 生成页支持批量下载');
  ok('fix(api)!: 拒绝过期的媒体输入引用');
  ok('chore(ci): adopt the shared gates\n\nRefs: MEDIA-US-102');
});

// nx 的 ConventionalCommitRegex 要求冒号后紧跟一个 ASCII 空格（`: (?<description>.+)`），否则把提交归为 __INVALID__。
test('冒号后必须恰好是一个 ASCII 空格，后面跟非空描述', () => {
  bad('docs(requirements):冒号后漏掉空格');
  bad('docs(requirements):\u3000全角空格');
  bad('docs(requirements):\t制表符');
  bad('docs(requirements):  两个空格');
  bad('feat(web)!:破坏性变更也一样');
  ok('feat(web)!: 破坏性变更');
});

test('type 或 scope 不在清单里、缺 scope、前后多出文字都拒绝', () => {
  bad('feature(web): x');
  bad('feat(rxdb): rxdb 的包名不是本仓库的 scope');
  bad('chore: 缺 scope');
  bad('[skip ci] fix(web): x');
  bad('fix(web) 缺冒号');
  bad('fix(web): ');
});

// 本仓库没有本地 git 钩子，rxdb 给 husky 中间提交留的 `wip` / `Release` 例外在这里只会放过 `WIP`、`Release xxx` 这类标题。
// 唯一的例外是 GitHub「Revert」按钮生成的标题：`Revert "<原标题>"`。
test('只放行 GitHub 生成的 Revert "…" 标题，wip / Release 不再是例外', () => {
  ok('Revert "feat(web): x"');
  ok('Revert "Revert "feat(web): x""\n\nThis reverts commit abc.');
  assert.ok(REVERT_TITLE.test('Revert "chore(ci): x"'));
  bad('Revert');
  bad('Revert feat(web): x');
  bad('Reverting my decision');
  bad('wip');
  bad('WIP: half done');
  bad('wip something');
  bad('Release whatever I want');
  bad('Release 1.2.3');
  bad('release: anything');
});

test('dependabot 的 chore(deps) 标题合规；Merge 标题不合规，由 --range 跳过合并提交', () => {
  ok('chore(deps): bump actions/checkout from 6 to 7');
  ok('chore(deps): bump the minor-and-patch group with 3 updates');
  bad('Merge branch main into feature');
  bad('Merge pull request #2 from aiao-io/chore/x');
});

test('scope 清单覆盖本仓库每个 Nx 项目，并且不再带 rxdb 的包名', async () => {
  const scopes = commitConvention.scopes.map(scope => scope.value);
  for (const scope of ['media', 'web', 'admin', 'api', 'desktop', 'web-e2e', 'api-contracts', 'domain', 'supabase'])
    assert.ok(scopes.includes(scope), scope);
  assert.ok(!scopes.some(scope => scope.startsWith('rxdb')), scopes.join(', '));
  assert.equal(new Set(scopes).size, scopes.length);
});

test('构造的正则锚定首尾并转义特殊字符', () => {
  const regex = buildSubjectRegex([{ value: 'a.b' }], [{ value: 'x+y' }]);
  assert.ok(regex.test('a.b(x+y): ok'));
  assert.ok(!regex.test('aXb(x+y): ok'));
  assert.ok(!regex.test('a.b(xxy): ok'));
});

test('--message / --range 两种写法都能解析，缺值时报错', () => {
  assert.equal(parseMessage(['node', 'x', '--message=feat(web): a']), 'feat(web): a');
  assert.equal(parseMessage(['node', 'x', '--message', 'feat(web): a']), 'feat(web): a');
  assert.equal(parseMessage(['node', 'x']), null);
  assert.throws(() => parseMessage(['node', 'x', '--message=']), /--message 需要一个参数/);
  assert.equal(parseRange(['node', 'x', '--range=main..HEAD']), 'main..HEAD');
});

test('git log 以 NUL 分隔，多行 message 不被拆开，空 message 不吞掉 sha', () => {
  const sha = 'a'.repeat(40);
  const other = 'b'.repeat(40);
  assert.deepEqual(parseCommitLog(`${sha} feat(web): a\n\nbody\0${other}\0`), [
    { sha, message: 'feat(web): a\n\nbody' },
    { sha: other, message: '' }
  ]);
});

test('空白可视化：空格、Tab、换行都看得见', () => {
  assert.equal(visualizeWhitespace('a b\tc'), 'a·b→c');
});

const git = (cwd, ...args) =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], {
    cwd,
    encoding: 'utf8'
  }).trim();

test('--range 校验区间内每一条非合并提交，分支里的合并提交不参与', async t => {
  const repo = await mkdtemp(join(tmpdir(), 'commit-lint-range-'));
  t.after(() => rm(repo, { recursive: true, force: true }));
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'commit', '-q', '--allow-empty', '-m', 'chore: base without a scope');
  const base = git(repo, 'rev-parse', 'HEAD');
  git(repo, 'switch', '-q', '-c', 'feature');
  git(repo, 'commit', '-q', '--allow-empty', '-m', 'feat(web): first');
  git(repo, 'switch', '-q', 'main');
  git(repo, 'commit', '-q', '--allow-empty', '-m', 'fix(api): on main');
  git(repo, 'switch', '-q', 'feature');
  git(repo, 'merge', '-q', '--no-ff', '--no-edit', 'main');
  git(repo, 'commit', '-q', '--allow-empty', '-m', 'update stuff');
  const head = git(repo, 'rev-parse', 'HEAD');

  const commits = listCommitsInRange(`${base}..${head}`, repo);
  assert.deepEqual(commits.map(commit => commit.message).sort(), [
    'feat(web): first',
    'fix(api): on main',
    'update stuff'
  ]);
  assert.deepEqual(
    commits.filter(commit => !validateCommitMessage(commit.message, commitConvention).ok).map(commit => commit.message),
    ['update stuff']
  );
});

const readWorkflow = async name =>
  parse(await readFile(new URL(`../.github/workflows/${name}`, import.meta.url), 'utf8'));

// 标题检查单独放在 pr-title.yml：它要带 `edited`（改标题后重新检查），而 ci.yml 不能带——
// 给 ci.yml 加 edited 并跳过重 job，会给同一个 SHA 生成一份新的 gate 结果，可能把之前红的 gate 盖绿。
test('pr-title.yml 在改标题时也重跑，校验 PR 标题与 PR 内全部提交，外部输入只经 env 进 shell', async () => {
  const workflow = await readWorkflow('pr-title.yml');
  assert.deepEqual(Object.keys(workflow.on), ['pull_request']);
  assert.deepEqual([...workflow.on.pull_request.types].sort(), ['edited', 'opened', 'reopened', 'synchronize']);
  assert.deepEqual(workflow.permissions, { contents: 'read' });
  assert.deepEqual(Object.keys(workflow.jobs), ['pr-title']);
  const job = workflow.jobs['pr-title'];
  assert.equal(job.name, 'pr-title');
  const checkout = job.steps.find(step => /^actions\/checkout@/.test(step.uses ?? ''));
  assert.equal(checkout?.with?.['fetch-depth'], 0);
  const runs = job.steps.filter(step => step.run);
  const title = runs.find(step => /--message=/.test(step.run));
  const range = runs.find(step => /--range=/.test(step.run));
  assert.equal(title?.env?.PR_TITLE, '${{ github.event.pull_request.title }}');
  assert.match(title.run, /node scripts\/commit-lint\.mjs --message="\$PR_TITLE"/);
  assert.equal(range?.env?.BASE_SHA, '${{ github.event.pull_request.base.sha }}');
  assert.equal(range?.env?.HEAD_SHA, '${{ github.event.pull_request.head.sha }}');
  assert.match(range.run, /node scripts\/commit-lint\.mjs --range="\$BASE_SHA\.\.\$HEAD_SHA"/);
  for (const step of runs) assert.doesNotMatch(step.run, /\$\{\{/, '外部输入不能直接插进 run');
});

test('ci.yml 不再校验标题，也不带 edited', async () => {
  const ci = await readWorkflow('ci.yml');
  const steps = Object.values(ci.jobs).flatMap(job => job.steps ?? []);
  assert.ok(!steps.some(step => /commit-lint/.test(step.run ?? '')));
  assert.ok(!(ci.on.pull_request?.types ?? []).includes('edited'));
});
