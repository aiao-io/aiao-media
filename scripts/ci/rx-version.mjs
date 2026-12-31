/**
 * 本仓库有四处取自同一个 aiao-io/aiao 发版（0.0.30 起；之前是 aiao-io/rxdb），必须一起升级：
 *
 *   1. npm 的 `@aiao/*` Rx 发版包（根与各 apps/*、packages/* 的 package.json，精确版本）；
 *   2. Tauri 壳的 `aiao-rx-tauri` git 依赖（apps/desktop/src-tauri/Cargo.toml 的 tag 与 Cargo.lock 锁定的提交）；
 *   3. 原样复制的服务端 SQL（docker/README.md 记录来源版本与提交）；
 *   4. 平台故事镜像索引（requirements/external/rx-platform-stories.json 里每条 URL 钉住的提交）。
 *
 * 管理端与命令服务用的 `@aiao/rx-collaboration` 不发布到 npm，以文件装在 vendor/ 里，按同一个平台版本打包，
 * 版本形如 `0.0.33-file.h<内容摘要>`。它的平台版本要与上面四处相同，各清单引用同一个文件。
 *
 * 平台发版之前先出候选版 `x.y.z-rc.N`，在升级分支上跑完整的 CI（aiao-io/aiao 的 US-606）。候选版与正式版按同一套规则校验，
 * 四处和协作包都要是同一个候选版。别的预发布写法一律不收，包括协作包用了平台还没发布的能力时打出来的 `-unreleased`。
 *
 * Dependabot 只会改第 1 处。分两步校验：
 *
 *   - 离线（rxVersionProblems，scripts/ci/rx-version.spec.mjs 在 CI 的根项目 test 里跑）：
 *     四处的版本号一致，三处记录的提交彼此相同；
 *   - 联网（rxTagProblems，`node scripts/ci/rx-version.mjs --verify-tag`，CI 的 desktop-native job 里跑）：
 *     `v<版本>` 这个 tag 在 aiao-io/aiao 上实际指向的提交，就是上面记录的那个提交。
 *     只改版本号文本、提交还留在旧版时，离线一步发现不了，要靠这一步；cargo --locked 按锁文件里的提交取代码，也不会回头解析 tag。
 *     取不到 tag（没网、tag 不存在）一律失败，不跳过。
 */
import { execFile } from 'node:child_process';
import { readFile, readdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

const cargoToml = 'apps/desktop/src-tauri/Cargo.toml';
const cargoLock = 'apps/desktop/src-tauri/Cargo.lock';
const sqlReadme = 'docker/README.md';
const storyIndex = 'requirements/external/rx-platform-stories.json';
export const rxRepository = 'https://github.com/aiao-io/aiao';
const collaborationPackage = '@aiao/rx-collaboration';
/** 收得下的平台版本：正式版 `x.y.z`，或候选版 `x.y.z-rc.N`。 */
const releaseVersion = String.raw`\d+\.\d+\.\d+(?:-rc\.(?:0|[1-9]\d*))?`;
const releasePattern = new RegExp(`^${releaseVersion}$`);
const collaborationPattern = new RegExp(
  String.raw`^file:(?:\.\./)*vendor/aiao-rx-collaboration-(${releaseVersion})-file\.h[0-9a-f]+\.tgz$`
);
/** 名字也在 `@aiao/` 下、但不随 npm 发版的包：都以文件装在 vendor/ 里。协作包的平台版本另由 collaborationFiles 核对。 */
const fileInstalled = new Set(['@aiao/platform-auth', collaborationPackage]);

async function manifests(root) {
  const files = ['package.json'];
  for (const parent of ['apps', 'packages'])
    for (const entry of await readdir(join(root, parent), { withFileTypes: true }))
      if (entry.isDirectory())
        await readFile(join(root, parent, entry.name, 'package.json')).then(
          () => files.push(`${parent}/${entry.name}/package.json`),
          error => {
            if (error.code !== 'ENOENT') throw error;
          }
        );
  return files;
}

/** 参与比对的文件（相对仓库根）。 */
export async function rxVersionSources(root) {
  return [...(await manifests(root)), cargoToml, cargoLock, sqlReadme, storyIndex];
}

/**
 * 每个清单里每一条 Rx 发版的 `@aiao/*` 依赖（同一个包名@版本出现在几个清单就有几条），带出处。
 * 不能按包名@版本去重：后读到的清单会盖掉先读到的，算升级范围时就漏掉清单。
 */
async function aiaoDependencies(root) {
  const found = [];
  for (const file of await manifests(root)) {
    const pkg = JSON.parse(await readFile(join(root, file), 'utf8'));
    for (const section of ['dependencies', 'devDependencies', 'peerDependencies'])
      for (const [name, version] of Object.entries(pkg[section] ?? {}))
        if (name.startsWith('@aiao/') && !fileInstalled.has(name)) found.push({ file, section, name, version });
  }
  return found;
}

/** 引用协作包的清单，以及文件名里的平台版本；写法不是 vendor/ 里带内容摘要的文件时版本为 undefined。 */
async function collaborationFiles(root) {
  const found = [];
  for (const file of await manifests(root)) {
    const pkg = JSON.parse(await readFile(join(root, file), 'utf8'));
    const source = pkg.dependencies?.[collaborationPackage] ?? pkg.devDependencies?.[collaborationPackage];
    if (source === undefined) continue;
    found.push({ file, source, version: collaborationPattern.exec(source)?.[1] });
  }
  return found;
}

function lockedTauri(text) {
  const match =
    /name = "aiao-rx-tauri"\nversion = "[^"]+"\nsource = "git\+https:\/\/github\.com\/aiao-io\/aiao\?tag=([^#"]+)#([0-9a-f]{40})"/.exec(
      text
    );
  return match ? { tag: match[1], commit: match[2] } : null;
}

/**
 * 仓库当前记录的平台发版：npm 的 `@aiao/*` 版本、依赖它的清单，以及 Cargo.lock 锁定的提交。
 * 供一致性测试从仓库现状推导样例，而不是写死某个版本。
 */
export async function currentRxRelease(root) {
  const dependencies = await aiaoDependencies(root);
  const versions = new Set(dependencies.map(entry => entry.version));
  if (versions.size !== 1) throw new Error(`@aiao/* 版本不唯一：${[...versions].join('、')}`);
  const locked = lockedTauri(await readFile(join(root, cargoLock), 'utf8'));
  if (!locked) throw new Error(`${cargoLock} 里没有 aiao-rx-tauri 的 git 来源`);
  return {
    version: [...versions][0],
    commit: locked.commit,
    manifests: [...new Set(dependencies.map(entry => entry.file))]
  };
}

/** 离线校验：四处版本号一致，三处记录的提交彼此相同。@returns 不一致之处的说明。 */
export async function rxVersionProblems(root) {
  const problems = [];
  const read = file => readFile(join(root, file), 'utf8');

  const dependencies = await aiaoDependencies(root);
  const distinct = new Set(dependencies.map(entry => entry.version));
  if (distinct.size !== 1)
    problems.push(
      `@aiao/* 必须是同一个精确版本：${dependencies.map(({ file, section, name, version }) => `${name}@${version}（${file} ${section}）`).join('，')}`
    );
  const version = [...distinct][0];
  if (!releasePattern.test(version ?? '')) {
    problems.push(`@aiao/* 的版本必须是精确版本号：${version}，只收 x.y.z 和候选版 x.y.z-rc.N`);
    return problems;
  }
  const tag = `v${version}`;

  const collaboration = await collaborationFiles(root);
  for (const entry of collaboration)
    if (entry.version !== version)
      problems.push(`${entry.file}：协作包 ${entry.source} 不是按平台版本 ${version} 打的 vendor/ 文件`);
  if (new Set(collaboration.map(entry => entry.source)).size > 1)
    problems.push(
      `协作包必须是同一个文件：${collaboration.map(({ file, source }) => `${source}（${file}）`).join('，')}`
    );

  const toml = /^aiao-rx-tauri = \{ git = "https:\/\/github\.com\/aiao-io\/aiao", tag = "([^"]+)" \}$/m.exec(
    await read(cargoToml)
  );
  if (toml?.[1] !== tag) problems.push(`${cargoToml}：aiao-rx-tauri 的 tag 是 ${toml?.[1]}，应为 ${tag}`);

  const lock = lockedTauri(await read(cargoLock));
  if (lock?.tag !== tag) problems.push(`${cargoLock}：aiao-rx-tauri 锁在 ${lock?.tag}，应为 ${tag}`);
  const commit = lock?.commit;

  const readme = await read(sqlReadme);
  // 连后缀一起取：只取前三段的话，来自候选版的 SQL 会被当成正式版
  const sqlVersion = /aiao-io\/aiao (v\d[\w.-]*)/.exec(readme)?.[1];
  const sqlCommit = /提交 `([0-9a-f]{40})`/.exec(readme)?.[1];
  if (sqlVersion !== tag) problems.push(`${sqlReadme}：docker/sql 来自 ${sqlVersion}，应为 ${tag}`);
  if (sqlCommit !== commit)
    problems.push(`${sqlReadme}：docker/sql 的来源提交 ${sqlCommit} 与 Cargo.lock 锁定的 ${tag} 提交 ${commit} 不同`);

  const stories = JSON.parse(await read(storyIndex));
  const commits = new Set(
    stories.map(entry => /^https:\/\/github\.com\/aiao-io\/aiao\/blob\/([0-9a-f]{40})\//.exec(entry.url)?.[1])
  );
  if (commits.size !== 1 || !commits.has(commit))
    problems.push(`${storyIndex}：平台故事钉在 ${[...commits].join('、')}，应为 ${tag} 的提交 ${commit}`);
  return problems;
}

/** 用 git ls-remote 读远端 tag；返回原始输出（每行 `<sha>\t<ref>`）。 */
export async function gitLsRemote(tag) {
  const { stdout } = await promisify(execFile)(
    'git',
    ['ls-remote', rxRepository, `refs/tags/${tag}`, `refs/tags/${tag}^{}`],
    { timeout: 60_000 }
  );
  return stdout;
}

/**
 * 从 ls-remote 输出取 tag 实际指向的提交：附注 tag 取解引用后的 `^{}` 行，轻量 tag 取 tag 行本身。
 * @returns 提交；tag 不存在时为 `null`。
 */
export function taggedCommit(output, tag) {
  const refs = new Map(
    output
      .split('\n')
      .map(line => line.trim().split(/\s+/))
      .filter(([sha, ref]) => /^[0-9a-f]{40}$/.test(sha ?? '') && ref)
      .map(([sha, ref]) => [ref, sha])
  );
  return refs.get(`refs/tags/${tag}^{}`) ?? refs.get(`refs/tags/${tag}`) ?? null;
}

/**
 * 联网校验：`v<版本>` 在 aiao-io/aiao 上实际指向的提交必须就是 Cargo.lock 锁定的提交。
 * lsRemote 取不到（网络、权限）时直接抛错，不当作通过。
 */
export async function rxTagProblems(root, { lsRemote = gitLsRemote } = {}) {
  const { version, commit } = await currentRxRelease(root);
  const tag = `v${version}`;
  const actual = taggedCommit(await lsRemote(tag), tag);
  if (actual === null) return [`${rxRepository} 上没有 tag ${tag}`];
  if (actual !== commit) return [`${tag} 在 ${rxRepository} 上指向 ${actual}，而 ${cargoLock} 等处记录的是 ${commit}`];
  return [];
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const root = resolve(import.meta.dirname, '../..');
  const problems = [...(await rxVersionProblems(root))];
  if (process.argv.includes('--verify-tag')) problems.push(...(await rxTagProblems(root)));
  if (problems.length) {
    console.error(`@aiao/rx 平台发版不一致：\n- ${problems.join('\n- ')}`);
    process.exitCode = 1;
  } else console.log(`@aiao/rx 平台发版一致${process.argv.includes('--verify-tag') ? '，tag 已与远端核对' : ''}。`);
}
