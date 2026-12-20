/**
 * scripts/ci/workflow-gate.mjs
 *
 * 校验 workflow 的汇总 job `gate`：needs 正好是本 workflow 的其余全部 job，`if: always()`，
 * 脚本逐个检查每个 needs 的结果，有不是 success / skipped 的就 exit 1。
 *
 * job 清单用 YAML 解析器取 `jobs` 映射的键，不逐行正则匹配：行尾注释、带引号的键、flow style、
 * 夹在中间的顶格注释都是合法写法，逐行匹配会漏掉它们，新 job 绕过 gate 时审计却报绿。
 * 解析失败、结构不是预期的形状，或用了 YAML 别名时直接抛错（fail closed），不当成「没有 job」放行：
 * 别名带进来的 job 与 needs 不靠展开去猜，workflow 里一律不允许锚点和别名。
 */

import { isMap, isScalar, parseDocument, visit } from 'yaml';

/**
 * 解析 workflow 文本，返回 `jobs` 映射。
 *
 * @param {string} text workflow YAML
 * @returns {import('yaml').YAMLMap} `jobs` 节点
 * @throws YAML 有语法错误、重复键，顶层不是映射，或 `jobs` 不是映射
 */
function jobsMap(text) {
  const document = parseDocument(text, { uniqueKeys: true });
  if (document.errors.length > 0)
    throw new Error(`workflow 无法解析：${document.errors.map(failure => failure.message).join('; ')}`);
  if (!isMap(document.contents)) throw new Error('workflow 顶层不是映射');
  visit(document, {
    Alias(_, node) {
      throw new Error(`workflow 用了 YAML 别名 *${node.source}；不允许锚点和别名`);
    }
  });
  const jobs = document.contents.get('jobs', true);
  if (!isMap(jobs)) throw new Error('workflow 缺少 jobs 映射');
  return jobs;
}

/**
 * workflow 里全部 job 的 id。
 *
 * @param {string} text workflow YAML
 * @returns {string[]} 按文件顺序
 * @throws 见 jobsMap；job 键不是字符串时也抛错
 */
export function workflowJobIds(text) {
  return jobsMap(text).items.map(pair => {
    if (!isScalar(pair.key) || typeof pair.key.value !== 'string')
      throw new Error(`workflow 的 job 键不是字符串：${String(pair.key)}`);
    return pair.key.value;
  });
}

// 逐行识别失败分支，避免跨行正则在重复的 echo 上回溯，也避免把打印的文字当作退出命令。
function exitsOnFailure(script) {
  const condition = 'if [ ${#failed[@]} -gt 0 ]; then';
  const lines = script
    .split('\n')
    .map(line => line.trim())
    .filter(Boolean);
  for (let i = 0; i < lines.length; i++) {
    if (lines[i] === `${condition} exit 1; fi`) return true;
    if (lines[i] !== condition) continue;
    let next = i + 1;
    while (next < lines.length && /^echo(?:[ \t]|$)/.test(lines[next])) next++;
    if ((lines[next] === 'exit 1' || lines[next] === 'exit 1;') && lines[next + 1] === 'fi') return true;
  }
  return false;
}

/**
 * 找出 `gate` job 不符合约定的地方。
 *
 * @param {string} text workflow YAML
 * @returns {string[]} 问题描述；没有问题时为空数组
 * @throws 见 jobsMap
 */
export function gateProblems(text) {
  const ids = workflowJobIds(text);
  if (!ids.includes('gate')) return ['workflow 缺少 gate job'];
  const gate = jobsMap(text).get('gate', true).toJSON();
  const others = ids.filter(id => id !== 'gate').sort();
  const needs = [gate?.needs ?? []].flat().map(String).sort();
  // 每个 run 启动独立的 shell。检查调用、失败数组和退出语句必须在定义 check 的同一个无条件步骤中。
  const summary = (gate?.steps ?? []).find(
    step => typeof step?.run === 'string' && /^[ \t]*check\(\)\s*\{/m.test(step.run)
  );
  const script = summary && !Object.hasOwn(summary, 'if') && !summary['continue-on-error'] ? summary.run : '';
  const checks = /^[ \t]*check[ \t]+([\w-]+)[ \t]+"\$\{\{\s*needs\.\1\.result\s*\}\}"[ \t]*(?:#.*)?$/gm;
  const checked = [...script.matchAll(checks)].map(match => match[1]);
  const problems = [];
  if (gate?.name !== 'gate') problems.push(`gate 的 name 必须是 gate，现在是 ${gate?.name}`);
  if (gate?.if !== 'always()') problems.push(`gate 必须 if: always()，现在是 ${gate?.if}`);
  if (gate?.['continue-on-error']) problems.push('gate 不能设置 continue-on-error');
  const missing = others.filter(id => !needs.includes(id));
  const extra = needs.filter(id => !others.includes(id));
  if (missing.length > 0) problems.push(`gate.needs 缺少 ${missing.join(', ')}`);
  if (extra.length > 0) problems.push(`gate.needs 列了不存在的 job ${extra.join(', ')}`);
  const unchecked = others.filter(id => !checked.includes(id));
  if (unchecked.length > 0) problems.push(`gate 的脚本没有检查 ${unchecked.join(', ')} 的结果`);
  const handlesSuccess = /^[ \t]*(?:check\(\) \{ )?case "\$2" in\s+success \| skipped\)/m.test(script);
  const recordsFailure = /^[ \t]*(?:check\(\) \{ case [^#\n]*\*\) )?failed\+=\("\$1"\)/m.test(script);
  if (!handlesSuccess || !recordsFailure) problems.push('gate 的脚本没有把 success / skipped 之外的结果判为失败');
  if (!exitsOnFailure(script)) problems.push('gate 的脚本没有在有 job 失败时 exit 1');
  return problems;
}
