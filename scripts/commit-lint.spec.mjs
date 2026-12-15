import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { parse } from 'yaml';

import { commitConvention } from './commit-convention.mjs';
import {
  ALLOWED_PREFIXES,
  buildSubjectRegex,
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
  ok('docs(requirements):冒号后漏掉空格也放行');
});

test('type 或 scope 不在清单里、缺 scope、前后多出文字都拒绝', () => {
  bad('feature(web): x');
  bad('feat(rxdb): rxdb 的包名不是本仓库的 scope');
  bad('chore: 缺 scope');
  bad('[skip ci] fix(web): x');
  bad('fix(web) 缺冒号');
  bad('fix(web): ');
});

test('Revert / Release / wip 前缀只在首行开头、且是完整的词时放行', () => {
  for (const prefix of ALLOWED_PREFIXES) ok(`${prefix} something`);
  ok('Revert "feat(web): x"');
  bad('wipe out the cache');
  bad('Released 1.2.3');
  bad('fix the release notes');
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

test('CI 只在 pull_request 上校验 PR 标题，标题经 env 传入而不是插进 shell', async () => {
  const workflow = parse(await readFile(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8'));
  const steps = Object.values(workflow.jobs).flatMap(job => job.steps ?? []);
  const step = steps.find(candidate => /commit-lint\.mjs/.test(candidate.run ?? ''));
  assert.ok(step, 'ci.yml 里没有校验 PR 标题的步骤');
  assert.equal(step.if, "github.event_name == 'pull_request'");
  assert.equal(step.env?.PR_TITLE, '${{ github.event.pull_request.title }}');
  assert.match(step.run, /--message="\$PR_TITLE"/);
  assert.doesNotMatch(step.run, /github\.event/);
});
