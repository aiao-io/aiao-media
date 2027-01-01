import assert from 'node:assert/strict';
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { parseAllDocuments } from 'yaml';
import { currentRxRelease, rxTagProblems, rxVersionProblems, rxVersionSources, taggedCommit } from './rx-version.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));

test('本仓库里 @aiao/*、aiao-rx-tauri、docker/sql 与平台故事镜像记录的是同一个平台发版', async () => {
  assert.deepEqual(await rxVersionProblems(root), []);
});

/** 把 source 里参与比对的文件复制进临时目录，供各场景改出漂移。 */
async function fixture(t, source) {
  const directory = await mkdtemp(join(tmpdir(), 'rx-version-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  for (const file of await rxVersionSources(source))
    await cp(join(source, file), join(directory, file), { recursive: true });
  const change = async (file, from, to) => {
    const text = await readFile(join(directory, file), 'utf8');
    assert.ok(text.includes(from), `${file} 里没有 ${from}`);
    await writeFile(join(directory, file), text.replaceAll(from, to));
  };
  return { directory, change };
}

/** 下一个补丁版本，与一个与现有提交不同的假提交：样例都从仓库现状推导，不写死某个版本。 */
const nextVersion = version => version.replace(/\d+$/, patch => String(Number(patch) + 1));
const otherCommit = commit => [...commit].map(char => (char === 'f' ? '0' : 'f')).join('');

const has = (problems, text) =>
  assert.ok(
    problems.some(problem => problem.includes(text)),
    problems.join('\n')
  );

/** 协作包按另一个平台版本重新打包：两个清单里的文件名一起换。 */
const repackCollaboration = async (f, from, to) => {
  for (const file of ['apps/admin/package.json', 'apps/workbench/package.json'])
    await f.change(file, `collaboration-${from}-file`, `collaboration-${to}-file`);
};

/** 三种漂移场景；source 是一份四处已一致的仓库（当前仓库，或模拟升级后的副本）。 */
const scenarios = {
  async npmOnly(t, source) {
    const { version, manifests } = await currentRxRelease(source);
    const f = await fixture(t, source);
    for (const file of manifests) await f.change(file, `"${version}"`, `"${nextVersion(version)}"`);
    const problems = await rxVersionProblems(f.directory);
    has(problems, 'Cargo.toml');
    has(problems, 'Cargo.lock');
    has(problems, 'docker/README.md');
  },
  async mixedAiao(t, source) {
    const { version, manifests } = await currentRxRelease(source);
    const f = await fixture(t, source);
    const file = manifests.find(manifest => manifest !== 'package.json');
    const text = await readFile(join(source, file), 'utf8');
    const name = new RegExp(`"(@aiao/[^"]+)": "${version}"`).exec(text)[1];
    await f.change(file, `"${name}": "${version}"`, `"${name}": "${nextVersion(version)}"`);
    has(await rxVersionProblems(f.directory), `${name}@${nextVersion(version)}`);
  },
  async staleMirror(t, source) {
    const { commit } = await currentRxRelease(source);
    const f = await fixture(t, source);
    await f.change('requirements/external/rx-platform-stories.json', commit, otherCommit(commit));
    has(await rxVersionProblems(f.directory), 'requirements/external/rx-platform-stories.json');
  }
};

test('独立发布的身份 SDK 不影响 Rx 版本，但其余包仍须统一', async t => {
  const f = await fixture(t, root);
  const name = 'apps/web/package.json';
  const file = join(f.directory, name);
  const pkg = JSON.parse(await readFile(file, 'utf8'));
  pkg.dependencies['@aiao/platform-auth'] = 'file:../../vendor/aiao-platform-auth-9.9.9.tgz';
  await writeFile(file, JSON.stringify(pkg));
  assert.deepEqual(await rxVersionProblems(f.directory), []);
  pkg.dependencies['@aiao/new-rx-fixture'] = '99.99.99';
  await writeFile(file, JSON.stringify(pkg));
  has(await rxVersionProblems(f.directory), '@aiao/new-rx-fixture@99.99.99');
});

test('协作包按同一平台版本打包，各清单引用同一个 vendor/ 文件', async t => {
  const { version } = await currentRxRelease(root);
  const name = '@aiao/rx-collaboration';
  const change = async (file, source) => {
    const f = await fixture(t, root);
    const path = join(f.directory, file);
    const pkg = JSON.parse(await readFile(path, 'utf8'));
    assert.ok(pkg.dependencies[name], file);
    pkg.dependencies[name] = source;
    await writeFile(path, JSON.stringify(pkg));
    return rxVersionProblems(f.directory);
  };
  const file = platform => `file:../../vendor/aiao-rx-collaboration-${platform}-file.h0123456789.tgz`;
  has(await change('apps/admin/package.json', file(nextVersion(version))), `不是按平台版本 ${version} 打的`);
  has(await change('apps/workbench/package.json', version), `不是按平台版本 ${version} 打的`);
  has(await change('apps/workbench/package.json', file(version)), '协作包必须是同一个文件');
});

test('锁文件里只有一份 @aiao/rx，传递依赖带进来的 @aiao/* 也都是这一版，只有以文件安装的身份 SDK 与协作包除外', async () => {
  const { version } = await currentRxRelease(root);
  // 锁文件里有两份文档，前一份只锁 pnpm 自己
  const lock = parseAllDocuments(await readFile(join(root, 'pnpm-lock.yaml'), 'utf8'))
    .at(-1)
    .toJS();
  // `packages` 按版本列；`snapshots` 按装出来的份数列：同一个版本配了两套对等依赖，就有两条
  // 试装：@aiao/* 指到仓库里的安装包，文件名就是包名和版本
  const trialFile = name => `file:vendor/aiao-${version}/${name.slice(1).replace('/', '-')}-${version}.tgz`;
  for (const section of ['packages', 'snapshots']) {
    const locked = Object.keys(lock[section])
      .map(key => /^(@aiao\/[^@]+)@([^(]+)/.exec(key))
      .filter(Boolean)
      .map(([, name, locked]) => ({ name, version: locked === trialFile(name) ? version : locked }));
    assert.deepEqual(
      locked.filter(({ name }) => name === '@aiao/rx'),
      [{ name: '@aiao/rx', version }],
      section
    );
    assert.deepEqual(
      locked.filter(entry => entry.version !== version).map(({ name }) => name),
      ['@aiao/platform-auth', '@aiao/rx-collaboration'],
      section
    );
  }
});

test('Dependabot 只升了 npm 的 @aiao/* 时报出其余各处没跟上', t => scenarios.npmOnly(t, root));
test('@aiao/* 之间版本不一致时报错', t => scenarios.mixedAiao(t, root));
test('docker/sql 来源提交、Cargo.lock 锁定的提交与平台故事镜像的提交必须相同', t => scenarios.staleMirror(t, root));

/** 模拟一次四处都正确同步的升级：版本加一个补丁位（或升到指定的版本），三处提交一起换成新发版的提交。 */
async function upgraded(t, source, target) {
  const { version, commit, manifests } = await currentRxRelease(source);
  const next = { version: target ?? nextVersion(version), commit: otherCommit(commit) };
  const f = await fixture(t, source);
  for (const file of manifests) await f.change(file, `"${version}"`, `"${next.version}"`);
  await repackCollaboration(f, version, next.version);
  await f.change('apps/desktop/src-tauri/Cargo.toml', `tag = "v${version}"`, `tag = "v${next.version}"`);
  await f.change(
    'apps/desktop/src-tauri/Cargo.lock',
    `?tag=v${version}#${commit}`,
    `?tag=v${next.version}#${next.commit}`
  );
  await f.change('docker/README.md', `aiao-io/aiao v${version}`, `aiao-io/aiao v${next.version}`);
  await f.change('docker/README.md', commit, next.commit);
  await f.change('requirements/external/rx-platform-stories.json', commit, next.commit);
  return { ...f, ...next };
}

test('四处都正确同步的升级：检查通过，漂移场景在升级后的仓库上照样成立', async t => {
  const upgrade = await upgraded(t, root);
  assert.deepEqual(await rxVersionProblems(upgrade.directory), []);
  for (const scenario of Object.values(scenarios)) await scenario(t, upgrade.directory);
});

test('候选版 x.y.z-rc.N 与正式版一样校验：四处都是同一个候选版才通过', async t => {
  const candidate = '99.1.0-rc.2';
  const upgrade = await upgraded(t, root, candidate);
  assert.deepEqual(await rxVersionProblems(upgrade.directory), []);
  for (const scenario of Object.values(scenarios)) await scenario(t, upgrade.directory);

  // 正式版、另一个候选版都不是这个候选版
  for (const other of ['99.1.0', '99.1.0-rc.1', '99.1.0-rc.20']) {
    const readme = await fixture(t, upgrade.directory);
    await readme.change('docker/README.md', `aiao-io/aiao v${candidate}`, `aiao-io/aiao v${other}`);
    has(await rxVersionProblems(readme.directory), `docker/sql 来自 v${other}，应为 v${candidate}`);
    const collaboration = await fixture(t, upgrade.directory);
    await repackCollaboration(collaboration, candidate, other);
    has(await rxVersionProblems(collaboration.directory), `不是按平台版本 ${candidate} 打的`);
  }
});

test('升到正式版时，留在候选版的 docker/sql、协作包和 @aiao/* 都报出来', async t => {
  const upgrade = await upgraded(t, root, '99.1.0');
  const readme = await fixture(t, upgrade.directory);
  await readme.change('docker/README.md', 'aiao-io/aiao v99.1.0', 'aiao-io/aiao v99.1.0-rc.2');
  has(await rxVersionProblems(readme.directory), 'docker/sql 来自 v99.1.0-rc.2，应为 v99.1.0');
  const collaboration = await fixture(t, upgrade.directory);
  await repackCollaboration(collaboration, '99.1.0', '99.1.0-rc.2');
  has(await rxVersionProblems(collaboration.directory), '不是按平台版本 99.1.0 打的');
  const mixed = await fixture(t, upgrade.directory);
  await mixed.change('packages/domain/package.json', '"99.1.0"', '"99.1.0-rc.2"');
  has(await rxVersionProblems(mixed.directory), '@aiao/* 必须是同一个精确版本');
});

test('只认正式版和候选版：没发布的打包件、别的预发布写法和版本范围都不收', async t => {
  for (const version of [
    '99.1.0-unreleased',
    '99.1.0-unreleased.h0123456789',
    '99.1.0-beta.1',
    '99.1.0-rc',
    '99.1.0-rc.',
    '99.1.0-rc.01',
    '99.1.0-rc.1.2',
    '99.1.0-rc.1+build',
    '^99.1.0-rc.1',
    '99.1-rc.1'
  ]) {
    const upgrade = await upgraded(t, root, version);
    has(await rxVersionProblems(upgrade.directory), `@aiao/* 的版本必须是精确版本号：${version}`);
  }
  for (const version of ['99.1.0', '99.1.0-rc.2']) {
    const upgrade = await upgraded(t, root, version);
    for (const file of ['apps/admin/package.json', 'apps/workbench/package.json'])
      await upgrade.change(file, `collaboration-${version}-file.h`, `collaboration-${version}-unreleased.h`);
    has(await rxVersionProblems(upgrade.directory), `不是按平台版本 ${version} 打的`);
  }
});

test('多个清单声明同一个 @aiao/* 包的同一版本时，每个清单都算进升级范围', async t => {
  const { version, manifests } = await currentRxRelease(root);
  const f = await fixture(t, root);
  // 让另一个清单也声明根清单里的全部 @aiao/* 包（版本相同）：每个包名@版本都会出现在两个清单里。
  const aiao = async file => {
    const pkg = JSON.parse(await readFile(join(root, file), 'utf8'));
    return Object.keys({ ...pkg.dependencies, ...pkg.devDependencies }).filter(name => name.startsWith('@aiao/'));
  };
  const other = manifests.find(manifest => manifest !== 'package.json');
  const pkg = JSON.parse(await readFile(join(f.directory, other), 'utf8'));
  for (const name of await aiao('package.json')) pkg.dependencies = { ...pkg.dependencies, [name]: version };
  await writeFile(join(f.directory, other), JSON.stringify(pkg, null, 2) + '\n');
  const after = await currentRxRelease(f.directory);
  assert.ok(after.manifests.includes('package.json'), after.manifests.join(', '));
  assert.ok(after.manifests.includes(other), after.manifests.join(', '));
  const upgrade = await upgraded(t, f.directory);
  assert.deepEqual(await rxVersionProblems(upgrade.directory), []);
});

test('ls-remote 输出：附注 tag 取解引用后的提交，轻量 tag 取 tag 本身，没有 tag 为 null', () => {
  const tagObject = 'a'.repeat(40);
  const commit = 'b'.repeat(40);
  assert.equal(taggedCommit(`${tagObject}\trefs/tags/v1.2.3\n${commit}\trefs/tags/v1.2.3^{}\n`, 'v1.2.3'), commit);
  assert.equal(taggedCommit(`${commit}\trefs/tags/v1.2.3\n`, 'v1.2.3'), commit);
  assert.equal(taggedCommit('', 'v1.2.3'), null);
});

test('tag 实际指向的提交必须是 Cargo.lock 等处记录的提交', async t => {
  const { version, commit } = await currentRxRelease(root);
  const tag = `v${version}`;
  const asked = [];
  const remote = sha => async name => {
    asked.push(name);
    return sha ? `${'c'.repeat(40)}\trefs/tags/${name}\n${sha}\trefs/tags/${name}^{}\n` : '';
  };
  assert.deepEqual(await rxTagProblems(root, { lsRemote: remote(commit) }), []);
  assert.deepEqual(asked, [tag]);
  has(
    await rxTagProblems(root, { lsRemote: remote(otherCommit(commit)) }),
    `${tag} 在 https://github.com/aiao-io/aiao 上指向`
  );
  has(await rxTagProblems(root, { lsRemote: remote(null) }), `没有 tag ${tag}`);
  // 只把版本号文本改成新版、提交还留在旧版：离线检查发现不了，tag 核对能发现。
  const f = await fixture(t, root);
  const next = nextVersion(version);
  for (const file of (await currentRxRelease(root)).manifests) await f.change(file, `"${version}"`, `"${next}"`);
  await repackCollaboration(f, version, next);
  await f.change('apps/desktop/src-tauri/Cargo.toml', `tag = "v${version}"`, `tag = "v${next}"`);
  await f.change('apps/desktop/src-tauri/Cargo.lock', `?tag=v${version}#`, `?tag=v${next}#`);
  await f.change('docker/README.md', `aiao-io/aiao v${version}`, `aiao-io/aiao v${next}`);
  assert.deepEqual(await rxVersionProblems(f.directory), []);
  has(await rxTagProblems(f.directory, { lsRemote: remote(otherCommit(commit)) }), `v${next} 在`);
});

test('取不到远端 tag（没网、没权限）时失败，不当作通过', async () => {
  await assert.rejects(
    rxTagProblems(root, {
      lsRemote: async () => {
        throw new Error('fatal: unable to access');
      }
    }),
    /unable to access/
  );
});
