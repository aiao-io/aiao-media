import { appendFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { gateResult } from './gate.mjs';
import { connect } from './remote.mjs';
import { show } from './run.mjs';
import {
  describeCommit,
  parseTag,
  planVersion,
  pushTag,
  readTag,
  readTags,
  releasableCommit,
  requireForward,
  requireMerged,
  requireUnused
} from './tag.mjs';

/**
 * 发版命令，平台和 Media 两个仓库共用这一份（`release/` 整个目录相同，改了要同步过去）。
 *
 * 两条路都从 tag 开始，区别只在由谁把包送上服务器：
 * - 默认：推送 tag 后由 GitHub 打包、部署
 * - `--local`：推送 tag 后在这台电脑上打包、部署
 */

async function requireGate(cwd, commit) {
  const result = await gateResult(cwd, commit);
  if (result !== 'success')
    throw new Error(
      `提交 ${commit.slice(0, 7)} 的门禁${result ? `结论是 ${result}` : '还没有结果'}，通过后才能由 GitHub 部署。tag 已经推送的，等门禁通过后重跑这次工作流`
    );
}

/** 本机部署时门禁没有结果就在这里跑一遍检查；门禁明确没过的不放行。 */
async function checkLocally({ root, checks }, commit) {
  const result = await gateResult(root, commit).catch(error => {
    console.log(`查不到 GitHub 的检查结果：${error.message.split('\n').at(-1)}`);
    return undefined;
  });
  if (result === 'success') return;
  if (result) throw new Error(`提交 ${commit.slice(0, 7)} 的门禁结论是 ${result}，先修好再发布`);
  console.log('这个提交在 GitHub 上没有检查结果，先在本机跑一遍');
  for (const [command, ...args] of checks) await show(command, args, { cwd: root });
}

async function withServer(project, environment, key, action) {
  const remote = await connect(await project.server(environment), key);
  try {
    return await action(remote);
  } finally {
    await remote.close();
  }
}

const upload = (project, { environment, version }, directory, key) => {
  console.log(`上传 ${project.app} ${version} 到 ${environment}`);
  return withServer(project, environment, key, remote =>
    remote.sendToAgent(directory, ['release', project.app, version])
  );
};

async function release(project, environment, request, { local }) {
  const { root, app } = project;
  await project.server(environment);
  const commit = await releasableCommit(root);
  const tags = await readTags(root);
  const { version, exists } = planVersion({ tags, environment, commit, request });
  await requireForward(root, { tags, environment, version, commit });
  console.log(`${app} ${version} → ${environment}：${await describeCommit(root, commit)}`);
  if (exists) console.log(`提交 ${commit.slice(0, 7)} 在 ${environment} 已经是 ${version}`);
  const tag = async () => {
    if (!exists) console.log(`已推送 ${await pushTag(root, { app, environment, version, local })}`);
  };
  if (!local) {
    if (exists) throw new Error('它的 tag 推送过了。要重新部署，在 GitHub 的 Actions 里重跑那一次，或者加 --local');
    await requireGate(root, commit);
    await tag();
    console.log('GitHub 正在部署，进度用 gh run watch 查看');
    return;
  }
  await checkLocally(project, commit);
  // 打得出包才打 tag，不留下没有内容的版本号
  const directory = await project.build({ version, commit });
  await tag();
  await upload(project, { environment, version }, directory);
}

/** 只给 GitHub 用的两步，写成 `release.mjs plan <tag>`：先核对 tag 该不该在这里部署（不用装依赖），再打包部署。 */
const automation = {
  plan: async ({ root }, tag) => {
    const { environment, version, commit, local } = await readTag(root, tag);
    const name = environment.toUpperCase().replaceAll('-', '_');
    if (!local) {
      const tags = await readTags(root);
      await requireMerged(root, commit);
      requireUnused(tags, commit, version);
      await requireForward(root, { tags, environment, version, commit });
      await requireGate(root, commit);
    } else console.log('这个 tag 由本机部署，GitHub 不再部署一遍');
    const outputs = { environment, name, deploy: String(!local) };
    const lines = Object.entries(outputs).map(([key, value]) => `${key}=${value}\n`);
    await appendFile(process.env.GITHUB_OUTPUT, lines.join(''));
  },
  publish: async (project, tag) => {
    const { DEPLOY_KEY: key } = process.env;
    if (!key) throw new Error('仓库里没有这个环境的发布密钥，见自托管说明的「让 GitHub 部署」');
    const release = await readTag(project.root, tag);
    await upload(project, release, await project.build(release), key);
  }
};

const agentCommands = {
  status: () => ['status'],
  rollback: app => ['rollback', app],
  backup: () => ['backup'],
  verify: () => ['verify']
};

function usage({ commands }) {
  const names = [...Object.keys(agentCommands), ...Object.keys(commands)].join('|');
  return `用法：
  pnpm release <环境> <patch|minor|major|v1.2.3> [--local]   打 tag 并发布；--local 由这台电脑部署
  pnpm release <环境> <${names}>`;
}

/**
 * 发版命令的入口。
 *
 * @param project - `app` 应用名，`root` 仓库目录，`checks` 本机检查的命令，`build` 打包并返回目录，
 *   `server` 按环境名给出服务器，`commands` 只有这个仓库才有的命令。
 */
export async function runRelease(project, argv) {
  const { positionals, values } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: { local: { type: 'boolean', default: false } }
  });
  const [target, action, ...rest] = positionals;
  if (!action || rest.length) throw new Error(usage(project));
  if (Object.hasOwn(automation, target)) {
    parseTag(action);
    return automation[target](project, action);
  }
  if (Object.hasOwn(project.commands, action)) return project.commands[action](target);
  if (Object.hasOwn(agentCommands, action))
    return withServer(project, target, undefined, remote => remote.agent(agentCommands[action](project.app)));
  return release(project, target, action, values);
}
