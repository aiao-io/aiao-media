import assert from 'node:assert/strict';
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  currentRxdbRelease,
  rxdbTagProblems,
  rxdbVersionProblems,
  rxdbVersionSources,
  taggedCommit
} from './rxdb-version.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));

test('本仓库里 @aiao/*、aiao-rxdb-tauri、docker/sql 与平台故事镜像记录的是同一个 rxdb 发版', async () => {
  assert.deepEqual(await rxdbVersionProblems(root), []);
});

/** 把 source 里参与比对的文件复制进临时目录，供各场景改出漂移。 */
async function fixture(t, source) {
  const directory = await mkdtemp(join(tmpdir(), 'rxdb-version-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  for (const file of await rxdbVersionSources(source))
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

/** 三种漂移场景；source 是一份四处已一致的仓库（当前仓库，或模拟升级后的副本）。 */
const scenarios = {
  async npmOnly(t, source) {
    const { version, manifests } = await currentRxdbRelease(source);
    const f = await fixture(t, source);
    for (const file of manifests) await f.change(file, `"${version}"`, `"${nextVersion(version)}"`);
    const problems = await rxdbVersionProblems(f.directory);
    has(problems, 'Cargo.toml');
    has(problems, 'Cargo.lock');
    has(problems, 'docker/README.md');
  },
  async mixedAiao(t, source) {
    const { version, manifests } = await currentRxdbRelease(source);
    const f = await fixture(t, source);
    const file = manifests.find(manifest => manifest !== 'package.json');
    const text = await readFile(join(source, file), 'utf8');
    const name = /"(@aiao\/[^"]+)": "/.exec(text)[1];
    await f.change(file, `"${name}": "${version}"`, `"${name}": "${nextVersion(version)}"`);
    has(await rxdbVersionProblems(f.directory), `${name}@${nextVersion(version)}`);
  },
  async staleMirror(t, source) {
    const { commit } = await currentRxdbRelease(source);
    const f = await fixture(t, source);
    await f.change('requirements/external/rxdb-platform-stories.json', commit, otherCommit(commit));
    has(await rxdbVersionProblems(f.directory), 'requirements/external/rxdb-platform-stories.json');
  }
};

test('Dependabot 只升了 npm 的 @aiao/* 时报出其余各处没跟上', t => scenarios.npmOnly(t, root));
test('@aiao/* 之间版本不一致时报错', t => scenarios.mixedAiao(t, root));
test('docker/sql 来源提交、Cargo.lock 锁定的提交与平台故事镜像的提交必须相同', t => scenarios.staleMirror(t, root));

/** 模拟一次四处都正确同步的升级：版本加一个补丁位，三处提交一起换成新发版的提交。 */
async function upgraded(t, source) {
  const { version, commit, manifests } = await currentRxdbRelease(source);
  const next = { version: nextVersion(version), commit: otherCommit(commit) };
  const f = await fixture(t, source);
  for (const file of manifests) await f.change(file, `"${version}"`, `"${next.version}"`);
  await f.change('apps/desktop/src-tauri/Cargo.toml', `tag = "v${version}"`, `tag = "v${next.version}"`);
  await f.change(
    'apps/desktop/src-tauri/Cargo.lock',
    `?tag=v${version}#${commit}`,
    `?tag=v${next.version}#${next.commit}`
  );
  await f.change('docker/README.md', `aiao-io/rxdb v${version}`, `aiao-io/rxdb v${next.version}`);
  await f.change('docker/README.md', commit, next.commit);
  await f.change('requirements/external/rxdb-platform-stories.json', commit, next.commit);
  return { directory: f.directory, ...next };
}

test('四处都正确同步的升级：检查通过，漂移场景在升级后的仓库上照样成立', async t => {
  const upgrade = await upgraded(t, root);
  assert.deepEqual(await rxdbVersionProblems(upgrade.directory), []);
  for (const scenario of Object.values(scenarios)) await scenario(t, upgrade.directory);
});

test('多个清单声明同一个 @aiao/* 包的同一版本时，每个清单都算进升级范围', async t => {
  const { version, manifests } = await currentRxdbRelease(root);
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
  const after = await currentRxdbRelease(f.directory);
  assert.ok(after.manifests.includes('package.json'), after.manifests.join(', '));
  assert.ok(after.manifests.includes(other), after.manifests.join(', '));
  const upgrade = await upgraded(t, f.directory);
  assert.deepEqual(await rxdbVersionProblems(upgrade.directory), []);
});

test('ls-remote 输出：附注 tag 取解引用后的提交，轻量 tag 取 tag 本身，没有 tag 为 null', () => {
  const tagObject = 'a'.repeat(40);
  const commit = 'b'.repeat(40);
  assert.equal(taggedCommit(`${tagObject}\trefs/tags/v1.2.3\n${commit}\trefs/tags/v1.2.3^{}\n`, 'v1.2.3'), commit);
  assert.equal(taggedCommit(`${commit}\trefs/tags/v1.2.3\n`, 'v1.2.3'), commit);
  assert.equal(taggedCommit('', 'v1.2.3'), null);
});

test('tag 实际指向的提交必须是 Cargo.lock 等处记录的提交', async t => {
  const { version, commit } = await currentRxdbRelease(root);
  const tag = `v${version}`;
  const asked = [];
  const remote = sha => async name => {
    asked.push(name);
    return sha ? `${'c'.repeat(40)}\trefs/tags/${name}\n${sha}\trefs/tags/${name}^{}\n` : '';
  };
  assert.deepEqual(await rxdbTagProblems(root, { lsRemote: remote(commit) }), []);
  assert.deepEqual(asked, [tag]);
  has(
    await rxdbTagProblems(root, { lsRemote: remote(otherCommit(commit)) }),
    `${tag} 在 https://github.com/aiao-io/rxdb 上指向`
  );
  has(await rxdbTagProblems(root, { lsRemote: remote(null) }), `没有 tag ${tag}`);
  // 只把版本号文本改成新版、提交还留在旧版：离线检查发现不了，tag 核对能发现。
  const f = await fixture(t, root);
  const next = nextVersion(version);
  for (const file of (await currentRxdbRelease(root)).manifests) await f.change(file, `"${version}"`, `"${next}"`);
  await f.change('apps/desktop/src-tauri/Cargo.toml', `tag = "v${version}"`, `tag = "v${next}"`);
  await f.change('apps/desktop/src-tauri/Cargo.lock', `?tag=v${version}#`, `?tag=v${next}#`);
  await f.change('docker/README.md', `aiao-io/rxdb v${version}`, `aiao-io/rxdb v${next}`);
  assert.deepEqual(await rxdbVersionProblems(f.directory), []);
  has(await rxdbTagProblems(f.directory, { lsRemote: remote(otherCommit(commit)) }), `v${next} 在`);
});

test('取不到远端 tag（没网、没权限）时失败，不当作通过', async () => {
  await assert.rejects(
    rxdbTagProblems(root, {
      lsRemote: async () => {
        throw new Error('fatal: unable to access');
      }
    }),
    /unable to access/
  );
});
