import { run } from './run.mjs';

/** GitHub 上 `gate` 检查在这个提交上的结论：`success`、`failure`……还没有结果或没有跑起来是 undefined。 */
export async function gateResult(cwd, commit) {
  const ask = async path => JSON.parse(await run('gh', ['api', `repos/{owner}/{repo}/${path}`], { cwd }));
  const { check_runs: checks } = await ask(`commits/${commit}/check-runs?check_name=gate`);
  const [gate] = checks;
  if (gate?.conclusion !== 'failure') return gate?.conclusion ?? undefined;
  // 账单或额度出问题时，GitHub 把没启动的作业也记成 failure；没有分到机器就是没启动
  const { runner_id: runner } = await ask(`actions/jobs/${gate.id}`);
  return runner === 0 ? undefined : gate.conclusion;
}
