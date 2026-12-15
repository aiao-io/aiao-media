import assert from 'node:assert/strict';
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { rxdbVersionProblems, rxdbVersionSources } from './rxdb-version.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));

test('本仓库里 @aiao/*、aiao-rxdb-tauri、docker/sql 与平台故事镜像指向同一个 rxdb 发版', async () => {
  assert.deepEqual(await rxdbVersionProblems(root), []);
});

/** 把参与比对的文件复制进临时目录，逐项改出漂移。 */
async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'rxdb-version-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  for (const file of await rxdbVersionSources(root))
    await cp(join(root, file), join(directory, file), { recursive: true });
  const change = async (file, from, to) => {
    const text = await readFile(join(directory, file), 'utf8');
    assert.ok(text.includes(from), `${file} 里没有 ${from}`);
    await writeFile(join(directory, file), text.replaceAll(from, to));
  };
  return { directory, change };
}

test('Dependabot 只升了 npm 的 @aiao/* 时报出其余各处没跟上', async t => {
  const f = await fixture(t);
  for (const file of [
    'package.json',
    'apps/admin/package.json',
    'apps/api/package.json',
    'apps/desktop/package.json',
    'apps/web/package.json',
    'packages/domain/package.json'
  ])
    await f.change(file, '"0.0.29"', '"0.0.30"');
  const problems = await rxdbVersionProblems(f.directory);
  assert.ok(
    problems.some(problem => problem.includes('Cargo.toml')),
    problems.join('\n')
  );
  assert.ok(
    problems.some(problem => problem.includes('Cargo.lock')),
    problems.join('\n')
  );
  assert.ok(
    problems.some(problem => problem.includes('docker/README.md')),
    problems.join('\n')
  );
});

test('@aiao/* 之间版本不一致时报错', async t => {
  const f = await fixture(t);
  await f.change('apps/web/package.json', '"@aiao/rxdb": "0.0.29"', '"@aiao/rxdb": "0.0.30"');
  const problems = await rxdbVersionProblems(f.directory);
  assert.ok(
    problems.some(problem => problem.includes('@aiao/rxdb@0.0.30')),
    problems.join('\n')
  );
});

test('docker/sql 来源提交、Cargo.lock 锁定的提交与平台故事镜像的提交必须相同', async t => {
  const f = await fixture(t);
  const other = '1111111111111111111111111111111111111111';
  await f.change('requirements/external/rxdb-platform-stories.json', '3e75ddd35af44a056dc4794555642fde17c15e35', other);
  const problems = await rxdbVersionProblems(f.directory);
  assert.ok(
    problems.some(problem => problem.includes('requirements/external/rxdb-platform-stories.json')),
    problems.join('\n')
  );
});
