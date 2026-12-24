import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { parse } from 'yaml';

import { gateProblems, workflowJobIds } from './workflow-gate.mjs';

const workflowPath = name => new URL(`../../.github/workflows/${name}`, import.meta.url);
const read = async name => readFile(workflowPath(name), 'utf8');

/** 合法的 gate：needs 与逐个结果检查都列出 `jobs`，其余照 ci.yml 的写法。 */
const gateJob = jobs => `
  gate:
    name: gate
    needs: [${jobs.join(', ')}]
    if: always()
    runs-on: ubuntu-latest
    steps:
      - name: Assert all jobs green
        run: |
          check() { case "$2" in success | skipped) ;; *) failed+=("$1") ;; esac; }
${jobs.map(job => `          check ${job} "\${{ needs.${job}.result }}"`).join('\n')}
          if [ \${#failed[@]} -gt 0 ]; then exit 1; fi
`;
const workflow = (jobsBlock, gated) => `name: CI
on: [push]
jobs:
${jobsBlock}${gateJob(gated)}`;

test('仓库现状：ci.yml 的 gate 汇总本 workflow 的全部其余 job，并逐个检查结果', async () => {
  const text = await read('ci.yml');
  assert.deepEqual(gateProblems(text), []);
  assert.deepEqual(
    workflowJobIds(text)
      .filter(id => id !== 'gate')
      .sort(),
    ['desktop-native', 'e2e', 'isolated-stacks', 'main', 'self-hosted', 'supabase']
  );
});

// 逐行正则取 job 名会漏掉下面这些合法写法，新 job 绕过 gate 时审计仍然报绿。这里用真正的 YAML 解析器取 jobs 的键。
const jobForms = {
  'key 后跟行尾注释': '  lint: # 注释\n    runs-on: ubuntu-latest\n    steps: [{ run: "true" }]\n',
  单引号键: "  'lint':\n    runs-on: ubuntu-latest\n    steps: [{ run: 'true' }]\n",
  双引号键: '  "lint":\n    runs-on: ubuntu-latest\n    steps: [{ run: "true" }]\n',
  'flow style': '  lint: { runs-on: ubuntu-latest, steps: [{ run: "true" }] }\n',
  'job 前一行是顶格注释': '# 顶格注释\n  lint:\n    runs-on: ubuntu-latest\n    steps: [{ run: "true" }]\n'
};
for (const [form, block] of Object.entries(jobForms)) {
  test(`${form}的 job 没加进 gate 时报错`, () => {
    const text = workflow(`  build:\n    runs-on: ubuntu-latest\n    steps: [{ run: "true" }]\n${block}`, ['build']);
    assert.deepEqual(workflowJobIds(text).sort(), ['build', 'gate', 'lint']);
    const problems = gateProblems(text);
    assert.ok(
      problems.some(problem => problem.includes('needs') && problem.includes('lint')),
      problems.join('\n')
    );
  });
  test(`${form}的 job 加进 gate 后通过`, () => {
    const text = workflow(`  build:\n    runs-on: ubuntu-latest\n    steps: [{ run: "true" }]\n${block}`, [
      'build',
      'lint'
    ]);
    assert.deepEqual(gateProblems(text), []);
  });
}

test('needs 里列了、脚本却没逐个检查结果的 job 也要报出来', () => {
  const text = workflow('  build:\n    runs-on: ubuntu-latest\n  lint:\n    runs-on: ubuntu-latest\n', [
    'build',
    'lint'
  ]).replace(/\n.*needs\.lint\.result.*/, '');
  assert.ok(gateProblems(text).some(problem => problem.includes('lint')));
});

test('gate 必须叫 gate、if: always()，并在有 job 失败时 exit 1', () => {
  const base = workflow('  build:\n    runs-on: ubuntu-latest\n', ['build']);
  assert.ok(gateProblems(base.replace('name: gate', 'name: Gate')).some(problem => problem.includes('name')));
  assert.ok(gateProblems(base.replace('if: always()', 'if: success()')).some(problem => problem.includes('always()')));
  assert.ok(gateProblems(base.replace('then exit 1;', 'then true;')).some(problem => problem.includes('exit 1')));
  assert.ok(gateProblems(base.replace(/\n {2}gate:[\s\S]*/, '\n')).some(problem => problem.includes('缺少 gate')));
});

test('解析失败或结构不对时直接报错，不当成「没有 job」放行', () => {
  assert.throws(() => gateProblems('jobs:\n  a: [unclosed\n'), /无法解析/);
  assert.throws(() => gateProblems('jobs:\n  a: 1\n  a: 2\n'), /无法解析/);
  assert.throws(() => gateProblems('name: x\n'), /jobs/);
  assert.throws(() => gateProblems('jobs: [a, b]\n'), /jobs/);
  assert.throws(() => gateProblems('- just\n- a list\n'), /映射/);
});

test('YAML 别名直接报错：别名带进来的 job 与 needs 不靠展开猜测', () => {
  const text = workflow('  build: &b\n    runs-on: ubuntu-latest\n  lint: *b\n', ['build', 'lint']);
  assert.throws(() => gateProblems(text), /别名/);
});

test('aiao-media.yml 只负责手动部署，复用 ci.yml 作为部署前置', async () => {
  const deploy = parse(await read('aiao-media.yml'));
  assert.deepEqual(Object.keys(deploy.on), ['workflow_dispatch']);
  assert.deepEqual(workflowJobIds(await read('aiao-media.yml')).sort(), ['checks', 'deploy']);
  assert.equal(deploy.jobs.checks.uses, './.github/workflows/ci.yml');
  assert.deepEqual([deploy.jobs.deploy.needs].flat(), ['checks']);
  assert.match(deploy.jobs.deploy.if, /inputs\.deploy/);
  assert.match(deploy.jobs.deploy.if, /github\.ref == 'refs\/heads\/main'/);
  assert.ok('workflow_call' in parse(await read('ci.yml')).on, 'ci.yml 要能被 aiao-media.yml 以 workflow_call 复用');
});

test('注释中的 check 和 exit 不参与结果判定', async () => {
  const text = await read('ci.yml');
  assert.ok(gateProblems(text.replace('check e2e ', '# check e2e ')).some(issue => issue.includes('e2e')));
  assert.ok(
    gateProblems(text.replace('exit 1\n          fi', 'true # exit 1\n          fi')).some(issue =>
      issue.includes('exit 1')
    )
  );
});

test('汇总脚本只打印 exit 1 时仍须报错', async () => {
  const text = await read('ci.yml');
  const printed = text.replace('exit 1\n          fi', 'echo exit 1\n          fi');
  assert.ok(gateProblems(printed).some(issue => issue.includes('exit 1')));
});

test('长日志中的重复 echo 不影响后续退出命令的判定', async () => {
  const text = await read('ci.yml');
  const log = 'echo ' + 'echo '.repeat(1000);
  const withLog = text.replace('exit 1\n          fi', `${log}\n            exit 1\n          fi`);
  assert.deepEqual(gateProblems(withLog), []);
  assert.ok(gateProblems(withLog.replace('exit 1', 'true')).some(issue => issue.includes('exit 1')));
});

test('跳过的步骤不能提供 gate 的检查', async () => {
  const text = (await read('ci.yml')).replace(
    'name: Assert all jobs green',
    'name: Assert all jobs green\n        if: false'
  );
  assert.ok(gateProblems(text).some(issue => issue.includes('e2e')));
});

test('gate 不能忽略汇总失败或只在注释中记录失败任务', async () => {
  const text = await read('ci.yml');
  assert.ok(gateProblems(text.replace('name: gate\n', 'name: gate\n    continue-on-error: true\n')).length);
  assert.ok(gateProblems(text.replace('failed+=("$1")', '# failed+=("$1")')).length);
  assert.ok(
    gateProblems(text.replace('success | skipped)', 'success | skipped | failure) # success | skipped)')).length
  );
});

test('其他步骤中的退出语句不能替代汇总步骤的退出语句', async () => {
  const text = (await read('ci.yml')).replace('exit 1\n          fi', 'true\n          fi');
  const extraStep = '      - run: |\n          exit 1\n';
  assert.ok(gateProblems(text + extraStep).some(issue => issue.includes('exit 1')));
});
