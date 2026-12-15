import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { parse } from 'yaml';

const read = async name => parse(await readFile(new URL(`../../.github/workflows/${name}`, import.meta.url), 'utf8'));

/**
 * 分支保护只需要把 `gate` 设成必需检查：它汇总 ci.yml 的全部 job，任何一个不是 success / skipped 就失败。
 * 新增 job 忘了加进 needs，它就会悄悄绕过门禁——这里把 needs 与 job 清单对齐。
 */
test('ci.yml 的 gate 汇总本 workflow 的全部其余 job，并逐个检查结果', async () => {
  const { jobs } = await read('ci.yml');
  const gate = jobs.gate;
  assert.ok(gate, 'ci.yml 缺少 gate job');
  assert.equal(gate.name, 'gate');
  assert.equal(gate.if, 'always()');
  const others = Object.keys(jobs)
    .filter(id => id !== 'gate')
    .sort();
  assert.deepEqual([...gate.needs].sort(), others, 'gate.needs 必须正好是其余全部 job');
  const script = gate.steps.map(step => step.run ?? '').join('\n');
  const checked = [...script.matchAll(/\$\{\{ needs\.([\w-]+)\.result \}\}/g)].map(match => match[1]).sort();
  assert.deepEqual(checked, others, 'gate 的脚本必须逐个检查每个 needs 的结果');
  assert.match(script, /success \| skipped\)/);
  assert.match(script, /exit 1/);
});

test('验证 job 都在 ci.yml 里；aiao-media.yml 只负责手动部署，复用 ci.yml 作为部署前置', async () => {
  const workflow = await read('aiao-media.yml');
  assert.deepEqual(Object.keys(workflow.on), ['workflow_dispatch']);
  assert.deepEqual(Object.keys(workflow.jobs).sort(), ['checks', 'deploy']);
  assert.equal(workflow.jobs.checks.uses, './.github/workflows/ci.yml');
  assert.deepEqual([workflow.jobs.deploy.needs].flat(), ['checks']);
  assert.match(workflow.jobs.deploy.if, /inputs\.deploy/);
  assert.match(workflow.jobs.deploy.if, /github\.ref == 'refs\/heads\/main'/);
  const ci = await read('ci.yml');
  assert.ok('workflow_call' in ci.on, 'ci.yml 要能被 aiao-media.yml 以 workflow_call 复用');
});
