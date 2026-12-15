/**
 * 本仓库有四处取自同一个 aiao-io/rxdb 发版，必须一起升级：
 *
 *   1. npm 的 `@aiao/*`（根与各 apps/*、packages/* 的 package.json，精确版本）；
 *   2. Tauri 壳的 `aiao-rxdb-tauri` git 依赖（apps/desktop/src-tauri/Cargo.toml 的 tag 与 Cargo.lock 锁定的提交）；
 *   3. 原样复制的服务端 SQL（docker/README.md 记录来源版本与提交）；
 *   4. 平台故事镜像索引（requirements/external/rxdb-platform-stories.json 里每条 URL 钉住的提交）。
 *
 * Dependabot 只会改第 1 处。这里把其余三处与它比对，漏同步的升级 PR 会在 CI 变红。
 */
import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';

const cargoToml = 'apps/desktop/src-tauri/Cargo.toml';
const cargoLock = 'apps/desktop/src-tauri/Cargo.lock';
const sqlReadme = 'docker/README.md';
const storyIndex = 'requirements/external/rxdb-platform-stories.json';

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
export async function rxdbVersionSources(root) {
  return [...(await manifests(root)), cargoToml, cargoLock, sqlReadme, storyIndex];
}

/** @returns 不一致之处的说明；空数组表示四处指向同一个发版。 */
export async function rxdbVersionProblems(root) {
  const problems = [];
  const read = file => readFile(join(root, file), 'utf8');

  const versions = new Map();
  for (const file of await manifests(root)) {
    const pkg = JSON.parse(await read(file));
    for (const section of ['dependencies', 'devDependencies', 'peerDependencies'])
      for (const [name, version] of Object.entries(pkg[section] ?? {}))
        if (name.startsWith('@aiao/')) versions.set(`${name}@${version}`, `${file} ${section}`);
  }
  const distinct = new Set([...versions.keys()].map(key => key.slice(key.lastIndexOf('@') + 1)));
  if (distinct.size !== 1)
    problems.push(
      `@aiao/* 必须是同一个精确版本：${[...versions].map(([key, where]) => `${key}（${where}）`).join('，')}`
    );
  const version = [...distinct][0];
  if (!/^\d+\.\d+\.\d+$/.test(version ?? '')) {
    problems.push(`@aiao/* 的版本必须是精确版本号：${version}`);
    return problems;
  }
  const tag = `v${version}`;

  const toml = /^aiao-rxdb-tauri = \{ git = "https:\/\/github\.com\/aiao-io\/rxdb", tag = "([^"]+)" \}$/m.exec(
    await read(cargoToml)
  );
  if (toml?.[1] !== tag) problems.push(`${cargoToml}：aiao-rxdb-tauri 的 tag 是 ${toml?.[1]}，应为 ${tag}`);

  const lock =
    /name = "aiao-rxdb-tauri"\nversion = "[^"]+"\nsource = "git\+https:\/\/github\.com\/aiao-io\/rxdb\?tag=([^#"]+)#([0-9a-f]{40})"/.exec(
      await read(cargoLock)
    );
  if (lock?.[1] !== tag) problems.push(`${cargoLock}：aiao-rxdb-tauri 锁在 ${lock?.[1]}，应为 ${tag}`);
  const commit = lock?.[2];

  const readme = await read(sqlReadme);
  const sqlVersion = /aiao-io\/rxdb (v\d+\.\d+\.\d+)/.exec(readme)?.[1];
  const sqlCommit = /提交 `([0-9a-f]{40})`/.exec(readme)?.[1];
  if (sqlVersion !== tag) problems.push(`${sqlReadme}：docker/sql 来自 ${sqlVersion}，应为 ${tag}`);
  if (sqlCommit !== commit)
    problems.push(`${sqlReadme}：docker/sql 的来源提交 ${sqlCommit} 与 Cargo.lock 锁定的 ${tag} 提交 ${commit} 不同`);

  const stories = JSON.parse(await read(storyIndex));
  const commits = new Set(
    stories.map(entry => /^https:\/\/github\.com\/aiao-io\/rxdb\/blob\/([0-9a-f]{40})\//.exec(entry.url)?.[1])
  );
  if (commits.size !== 1 || !commits.has(commit))
    problems.push(`${storyIndex}：平台故事钉在 ${[...commits].join('、')}，应为 ${tag} 的提交 ${commit}`);
  return problems;
}
