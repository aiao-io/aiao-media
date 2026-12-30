import { run } from './run.mjs';
import { compareVersions, nextVersion, parseVersion } from './version.mjs';

/**
 * 发布 tag：`self-hosted/<环境>/v1.2.3`。
 *
 * 用斜杠不用冒号：Git 不允许 tag 名里有冒号。同一个版本号在所有环境都是同一个提交，看版本号就知道是哪份代码。
 */

const pattern = /^self-hosted\/([a-z](?:[a-z0-9-]{0,30}[a-z0-9])?)\/(v\d+\.\d+\.\d+)$/;

export const tagName = (environment, version) => `self-hosted/${environment}/${version}`;

export function parseTag(tag) {
  const match = pattern.exec(tag ?? '');
  if (!match) throw new Error(`发布 tag 要写成 self-hosted/<环境>/v1.2.3，收到的是 ${tag}`);
  parseVersion(match[2]);
  return { environment: match[1], version: match[2] };
}

const git = (cwd, ...args) => run('git', args, { cwd }).then(text => text.trim());
const newest = tags =>
  tags
    .map(({ version }) => version)
    .sort(compareVersions)
    .at(-1);

/** 仓库里已有的发布 tag，附带各自的提交。 */
export async function readTags(cwd) {
  const commit = '%(if)%(*objectname)%(then)%(*objectname)%(else)%(objectname)%(end)';
  const lines = await git(cwd, 'for-each-ref', `--format=%(refname:strip=2) ${commit}`, 'refs/tags/self-hosted');
  return lines
    .split('\n')
    .map(line => line.split(' '))
    .filter(([tag]) => pattern.test(tag))
    .map(([tag, id]) => ({ ...parseTag(tag), commit: id }));
}

function explicitVersion(tags, own, commit, version) {
  const taken = tags.find(tag => tag.version === version && tag.commit !== commit);
  if (taken)
    throw new Error(`${version} 已经是另一个提交（${taken.environment}，${taken.commit.slice(0, 7)}），换一个版本号`);
  const latest = newest(own);
  if (latest && compareVersions(version, latest) <= 0) throw new Error(`这个环境已经发过 ${latest}，新版本号要比它大`);
  return version;
}

/**
 * 这次该用哪个版本号。
 *
 * 当前提交在这个环境已经有 tag 时沿用它，发布失败后重试就是这样；在别的环境发过时沿用那个版本号。
 *
 * @param request - `patch`、`minor`、`major`，或者完整的版本号。
 * @returns `exists` 为真表示 tag 已经有了，不用再打。
 */
export function planVersion({ tags, environment, commit, request }) {
  const own = tags.filter(tag => tag.environment === environment);
  const current = newest(own.filter(tag => tag.commit === commit));
  const explicit = request.startsWith('v');
  if (current && (!explicit || request === current)) return { version: current, exists: true };
  if (explicit) return { version: explicitVersion(tags, own, commit, request), exists: false };
  const latest = newest(own);
  const promoted = newest(tags.filter(tag => tag.commit === commit));
  if (promoted && (!latest || compareVersions(promoted, latest) > 0)) return { version: promoted, exists: false };
  return { version: nextVersion(newest(tags), request), exists: false };
}

/** 只发布已经合进 main、没有本地改动的代码。返回当前提交。 */
export async function releasableCommit(cwd) {
  if (await git(cwd, 'status', '--porcelain')) throw new Error('有没提交的改动，先提交并合进 main 再发布');
  await git(cwd, 'fetch', '--quiet', 'origin', 'main', 'refs/tags/self-hosted/*:refs/tags/self-hosted/*');
  const commit = await git(cwd, 'rev-parse', 'HEAD');
  await requireMerged(cwd, commit);
  return commit;
}

export async function requireMerged(cwd, commit) {
  await git(cwd, 'merge-base', '--is-ancestor', commit, 'origin/main').catch(cause => {
    throw new Error(`提交 ${commit.slice(0, 7)} 不在 origin/main 上，先合进 main 再发布`, { cause });
  });
}

/**
 * 这次的提交要包含这个环境上一个版本的提交。
 *
 * 服务器只比版本号大小，拿更早的代码打一个更大的号，它也会当成新版本启用。
 * 只和比这次小的版本比：重跑以前的发布时版本号本来就小，由服务器拒绝。
 */
export async function requireForward(cwd, { tags, environment, version, commit }) {
  const earlier = tags.filter(tag => tag.environment === environment && compareVersions(tag.version, version) < 0);
  const previous = earlier.find(tag => tag.version === newest(earlier));
  if (!previous) return;
  await git(cwd, 'merge-base', '--is-ancestor', previous.commit, commit).catch(cause => {
    const [now, before] = [commit, previous.commit].map(id => id.slice(0, 7));
    throw new Error(
      `提交 ${now} 不包含 ${environment} 上次发布的 ${previous.version}（${before}），发出去会丢掉已经上线的改动。先更新到最新的 main；要退回旧版本用 rollback`,
      { cause }
    );
  });
}

/** 给人看的一行：要发布哪个提交，main 上还有几个没包含进来。 */
export async function describeCommit(cwd, commit) {
  const subject = await git(cwd, 'show', '--no-patch', '--format=%h %s', commit);
  const missing = Number(await git(cwd, 'rev-list', '--count', `${commit}..origin/main`));
  return missing ? `${subject}（origin/main 上还有 ${missing} 个更新的提交没包含）` : subject;
}

/** 打附注 tag 并推送。 */
export async function pushAnnotatedTag(cwd, { tag, commit = 'HEAD', message }) {
  await git(cwd, 'tag', '--annotate', tag, '--message', message, commit);
  await git(cwd, 'push', '--quiet', 'origin', `refs/tags/${tag}`).catch(async error => {
    // 没推上去就不留在本地，不然下次会以为已经发过
    await git(cwd, 'tag', '--delete', tag);
    throw error;
  });
  return tag;
}

/** 打发布 tag。说明里写明由谁部署，GitHub 看到 `Deploy: local` 就不再部署一遍。 */
export const pushTag = (cwd, { app, environment, version, local }) =>
  pushAnnotatedTag(cwd, {
    tag: tagName(environment, version),
    message: `${app} ${version} → ${environment}\n\nDeploy: ${local ? 'local' : 'github'}`
  });

/** 读一个 tag 的提交，以及是不是由本机部署。没有附注的 tag 按 GitHub 部署处理。 */
export async function readTag(cwd, tag) {
  const { environment, version } = parseTag(tag);
  const commit = await git(cwd, 'rev-parse', '--verify', `refs/tags/${tag}^{commit}`);
  const contents = await git(cwd, 'for-each-ref', '--format=%(contents)', `refs/tags/${tag}`);
  return { environment, version, commit, local: /^Deploy: local$/m.test(contents) };
}
