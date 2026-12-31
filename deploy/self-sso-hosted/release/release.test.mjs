import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { runRelease } from './cli.mjs';
import { gateResult } from './gate.mjs';
import { createPackage } from './package.mjs';
import { connect } from './remote.mjs';
import {
  describeCommit,
  parseTag,
  planVersion,
  pushTag,
  readTag,
  readTags,
  releasableCommit,
  requireForward,
  tagName
} from './tag.mjs';
import { compareVersions, nextVersion } from './version.mjs';

const [first, second, third] = ['a', 'b', 'c'].map(letter => letter.repeat(40));
const tag = (environment, version, commit) => ({ environment, version, commit });

test('tag 写明部署到哪套环境和哪个版本，格式不对的不认', () => {
  assert.deepEqual(parseTag(tagName('demo', 'v1.2.3')), { environment: 'demo', version: 'v1.2.3' });
  assert.equal(tagName('production', 'v1.2.3'), 'v1.2.3', '正式环境只写版本号');
  assert.deepEqual(parseTag('v1.2.3'), { environment: 'production', version: 'v1.2.3' });
  for (const wrong of [
    'self-hosted:demo:v0.0.1',
    'self-hosted/demo/1.2.3',
    'self-hosted/demo/v1.2',
    'self-hosted/H3/v1.2.3',
    'self-hosted/production/v1.2.3',
    'v1.2',
    'v1.2.3-rc.1',
    'platform-auth/v1.2.3',
    undefined
  ])
    assert.throws(() => parseTag(wrong), /self-hosted\/<环境>\/v1\.2\.3/, wrong);
  for (const wrong of ['self-hosted/demo/v01.2.3', 'v01.2.3']) assert.throws(() => parseTag(wrong), /v1\.2\.3/);
});

test('版本号按语义化版本递增，第一次从 v0.0.0 算起', () => {
  assert.equal(nextVersion(undefined, 'patch'), 'v0.0.1');
  assert.equal(nextVersion('v1.2.3', 'patch'), 'v1.2.4');
  assert.equal(nextVersion('v1.2.3', 'minor'), 'v1.3.0');
  assert.equal(nextVersion('v1.2.3', 'major'), 'v2.0.0');
  assert.throws(() => nextVersion('v1.2.3', 'constructor'), /patch、minor、major/);
  assert.ok(compareVersions('v0.0.10', 'v0.0.9') > 0);
});

test('同一个版本号在所有环境都是同一个提交', () => {
  const tags = [tag('demo', 'v0.0.1', first), tag('demo', 'v0.0.2', second)];
  const plan = (environment, commit, request) => planVersion({ tags, environment, commit, request });
  assert.deepEqual(plan('demo', third, 'patch'), { version: 'v0.0.3', exists: false });
  assert.deepEqual(plan('demo', second, 'patch'), { version: 'v0.0.2', exists: true }, '重试沿用原来的版本');
  assert.deepEqual(plan('demo', second, 'v0.0.2'), { version: 'v0.0.2', exists: true });
  assert.deepEqual(plan('other', second, 'patch'), { version: 'v0.0.2', exists: false }, '别的环境沿用已有的版本号');
  assert.deepEqual(
    plan('other', third, 'patch'),
    { version: 'v0.0.3', exists: false },
    '新提交不会撞上别的环境的版本号'
  );
  assert.throws(() => plan('other', third, 'v0.0.2'), /已经是另一个提交/);
  assert.throws(() => plan('demo', third, 'v0.0.1'), /已经是另一个提交/);
  assert.throws(
    () => planVersion({ tags: [tag('demo', 'v0.2.0', first)], environment: 'demo', commit: second, request: 'v0.1.0' }),
    /要比它大/
  );
  assert.throws(() => plan('demo', third, 'v1.2'), /v1\.2\.3/);
});

/** 一个本地仓库和它的远端。 */
async function repository(t) {
  const directory = await mkdtemp(join(tmpdir(), 'aiao-tags-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const work = join(directory, 'work');
  const git = (...args) =>
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.test', ...args], {
      cwd: work,
      encoding: 'utf8'
    }).trim();
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', join(directory, 'origin.git')]);
  execFileSync('git', ['init', '-q', '-b', 'main', work]);
  git('config', 'user.name', 't');
  git('config', 'user.email', 't@example.test');
  git('remote', 'add', 'origin', join(directory, 'origin.git'));
  const commit = async name => {
    await writeFile(join(work, name), name);
    git('add', '.');
    git('commit', '-q', '-m', name);
    return git('rev-parse', 'HEAD');
  };
  return { work, git, commit };
}

test('只发布已经合进 main 而且没有本地改动的提交，tag 推到远端并写明由谁部署', async t => {
  const { work, git, commit } = await repository(t);
  const merged = await commit('one');
  git('push', '-q', 'origin', 'main');
  assert.equal(await releasableCommit(work), merged);
  await pushTag(work, { app: 'platform', environment: 'demo', version: 'v0.0.1', local: true });
  await pushTag(work, { app: 'platform', environment: 'other', version: 'v0.0.1', local: false });
  assert.match(git('ls-remote', '--tags', 'origin'), /refs\/tags\/self-hosted\/demo\/v0\.0\.1/);
  assert.deepEqual(await readTag(work, 'self-hosted/demo/v0.0.1'), {
    environment: 'demo',
    version: 'v0.0.1',
    commit: merged,
    local: true
  });
  assert.equal((await readTag(work, 'self-hosted/other/v0.0.1')).local, false);
  assert.deepEqual(
    (await readTags(work)).map(({ commit: id }) => id),
    [merged, merged]
  );

  await writeFile(join(work, 'one'), 'changed');
  await assert.rejects(releasableCommit(work), /没提交的改动/);
  git('checkout', '-q', '--', '.');
  await commit('two');
  await assert.rejects(releasableCommit(work), /不在 origin\/main/);
});

test('比上次发布更早的提交不能当成新版本，手工推的 tag 也一样', async t => {
  const { work, git, commit } = await repository(t);
  const [oldest, released, latest] = [await commit('one'), await commit('two'), await commit('three')];
  git('push', '-q', 'origin', 'main');
  git('tag', '-a', 'self-hosted/demo/v0.0.2', released, '-m', 'demo');
  git('tag', '-a', 'self-hosted/other/v0.0.1', oldest, '-m', 'other');
  git('push', '-q', 'origin', '--tags');
  const tags = await readTags(work);
  const forward = (environment, version, id) => requireForward(work, { tags, environment, version, commit: id });
  await forward('demo', 'v0.0.3', latest);
  await forward('demo', 'v0.0.2', released);
  await forward('other', 'v0.0.2', released);
  await forward('new', 'v0.0.3', oldest);
  await assert.rejects(forward('demo', 'v0.0.3', oldest), /不包含 demo 上次发布的 v0\.0\.2.*rollback/);
  assert.equal(await describeCommit(work, latest), `${git('rev-parse', '--short', latest)} three`);
  assert.match(await describeCommit(work, oldest), /one（origin\/main 上还有 2 个更新的提交没包含）$/);

  const project = { app: 'platform', root: work, server: async () => ({}), commands: {} };
  git('checkout', '-q', oldest);
  await assert.rejects(runRelease(project, ['demo', 'patch']), /不包含 demo 上次发布的/);
  assert.equal(git('tag', '--list', 'self-hosted/demo/*'), 'self-hosted/demo/v0.0.2', '拒绝时不打 tag');
  git('tag', '-a', 'self-hosted/demo/v0.0.3', oldest, '-m', 'by hand');
  await assert.rejects(runRelease(project, ['plan', 'self-hosted/demo/v0.0.3']), /不包含 demo 上次发布的/);
});

test('在 main 上打 v1.2.3 就是发布正式环境，手工打的 tag 一样要核对', async t => {
  const { work, git, commit } = await repository(t);
  const [released, latest] = [await commit('one'), await commit('two')];
  git('push', '-q', 'origin', 'main');
  git('tag', '-a', 'self-hosted/demo/v0.0.2', released, '-m', 'demo');
  git('tag', 'platform-auth/v9.0.0', released);
  git('tag', 'v9.0', released);
  git('push', '-q', 'origin', '--tags');
  const project = { app: 'platform', root: work, server: async () => ({}), commands: {} };
  const { version } = planVersion({
    tags: await readTags(work),
    environment: 'production',
    commit: latest,
    request: 'patch'
  });
  assert.equal(version, 'v0.0.3', '接着别的环境的版本号，不认识的 tag 不算');
  await pushTag(work, { app: 'platform', environment: 'production', version, local: false });
  assert.match(git('ls-remote', '--tags', 'origin'), /refs\/tags\/v0\.0\.3/);
  assert.deepEqual(await readTag(work, 'v0.0.3'), { environment: 'production', version, commit: latest, local: false });

  // 别人推的正式版本也要取回来，不然会打出重复的版本号
  git('tag', '--delete', 'v0.0.3');
  await releasableCommit(work);
  assert.ok((await readTags(work)).some(tag => tag.environment === 'production' && tag.version === 'v0.0.3'));

  git('tag', 'v0.0.2', latest);
  await assert.rejects(runRelease(project, ['plan', 'v0.0.2']), /v0\.0\.2 已经是另一个提交/);
  git('checkout', '-q', '-b', 'topic');
  git('tag', 'v0.0.4', await commit('three'));
  await assert.rejects(runRelease(project, ['plan', 'v0.0.4']), /不在 origin\/main/);
});

test('推送失败时本地也不留 tag', async t => {
  const { work, git, commit } = await repository(t);
  await commit('one');
  git('remote', 'set-url', 'origin', join(work, 'missing.git'));
  await assert.rejects(pushTag(work, { app: 'platform', environment: 'demo', version: 'v0.0.1', local: true }));
  assert.equal(git('tag', '--list'), '');
});

test('发布包的清单列出每个文件的摘要，不接受符号链接，也不会重复打包', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'aiao-package-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await mkdir(join(directory, 'web'));
  await writeFile(join(directory, 'web/index.html'), 'page');
  const description = { app: 'media', version: 'v0.0.1', commit: first, assets: ['web'] };
  await createPackage(directory, description);
  const manifest = JSON.parse(await readFile(join(directory, 'release.json'), 'utf8'));
  assert.deepEqual(
    { ...manifest, files: Object.keys(manifest.files) },
    { format: 1, ...description, files: ['web/index.html'] }
  );
  await assert.rejects(createPackage(directory, description), /重新打包/);
  await rm(join(directory, 'release.json'));
  await symlink('/etc/hosts', join(directory, 'web/link'));
  await assert.rejects(createPackage(directory, description), /不是普通文件/);
});

test('GitHub 只用发布专用的密钥，本机用配置里写的私钥文件，都没有就按 ssh 平时的方式', async () => {
  const server = { ssh: 'root@203.0.113.10', port: 2222, hostKey: 'ssh-ed25519 AAAA', root: '/srv/aiao' };
  const identities = async (changes, key) => {
    const remote = await connect({ ...server, ...changes }, key);
    const args = remote.command('true');
    await remote.close();
    assert.ok(args.includes('StrictHostKeyChecking=yes'));
    return args.filter((_, index) => args[index - 1] === '-i');
  };
  assert.deepEqual(await identities({}), []);
  assert.deepEqual(await identities({ identityFile: '~/.ssh/server.pem' }), ['~/.ssh/server.pem']);
  const [dedicated, ...others] = await identities({ identityFile: '~/.ssh/server.pem' }, 'secret');
  assert.match(dedicated, /\/key$/);
  assert.deepEqual(others, []);
});

test('门禁没有跑起来不算没通过，跑了没过才算', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'aiao-gate-'));
  const { PATH } = process.env;
  t.after(async () => {
    process.env.PATH = PATH;
    await rm(directory, { recursive: true, force: true });
  });
  process.env.PATH = `${directory}:${PATH}`;
  const result = async (conclusion, runner) => {
    const answers = {
      checks: { check_runs: conclusion === undefined ? [] : [{ id: 7, conclusion }] },
      job: { runner_id: runner }
    };
    const script = `#!/usr/bin/env node
const answers = ${JSON.stringify(answers)};
console.log(JSON.stringify(process.argv[3].endsWith('/actions/jobs/7') ? answers.job : answers.checks));
`;
    await writeFile(join(directory, 'gh'), script);
    await chmod(join(directory, 'gh'), 0o755);
    return gateResult(directory, first);
  };
  assert.equal(await result(undefined), undefined);
  assert.equal(await result(null), undefined, '还在跑');
  assert.equal(await result('success', 12), 'success');
  assert.equal(await result('failure', 12), 'failure');
  assert.equal(await result('failure', 0), undefined, '额度用完时 GitHub 把没启动的作业也记成 failure');
});
