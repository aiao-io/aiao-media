/**
 * scripts/audit/workflow-action-pins.mjs
 *
 * 第三方 action 钉 commit SHA 审计：扫描 `.github` 下所有 workflow 与复合 action，
 * 拒绝任何指向可变引用（tag / 分支 / 短 SHA）的 `uses:`。
 *
 * 为什么是硬门禁而不是约定：tag 可以被强推。上游账号一旦失陷，把 `v7` 指到新
 * commit 就能拿到本仓库 CI 的 secrets 与 id-token —— 我们这边不会有任何改动，
 * code review 也看不出来。只有 40 位 commit SHA 是不可变的。
 * （`# vX` 尾注保留，Dependabot 靠它识别版本并提 bump PR。）
 *
 * 从 aiao-io/rxdb 的同名脚本搬来，改成用 YAML 解析器取值：逐行正则只认 `- uses: x` 这一种排版，
 * flow style（`steps: [{ uses: x@v1 }]`）或带引号的键（`'uses': x@v1`）都能让可变引用溜过去。
 * 检查的位置：workflow 的 `jobs.*.steps[*].uses` 与 `jobs.*.uses`（reusable workflow），
 * 复合 action 的 `runs.steps[*].uses`，docker 型 action 的 `runs.image`，以及 job 的 `container`
 * （字符串或 `.image`）与 `services.*.image`——这些镜像以 job 的 secrets 和 token 运行，必须钉 digest；
 * `${{ … }}` 表达式在审计时取不到值，无法证明钉了 digest，按未钉处理。
 * 解析失败、结构不是预期的形状，或用了 YAML 别名（`*x`），都直接抛错（fail closed）：别名指向的锚点
 * 可以定义在审计不看的位置（如 strategy.matrix），不展开就等于放行，所以 workflow 与 action 里一律不允许。
 *
 * 触发路径：
 *   - `node scripts/audit/workflow-action-pins.mjs`（手动）
 *   - `.github/workflows/ci.yml` 的 main job（阻塞门禁）
 *
 * 豁免一类：`./…` 本仓库内的 reusable workflow / 复合 action —— 它们跟着同一个 commit 走，
 * 钉 SHA 只会让每次改动都要同步改调用方。docker 型 action 的 `runs.image` 写本地 Dockerfile 路径时同理。
 * `docker://…` 镜像引用没有 commit SHA，但镜像 tag 和 git tag 一样可以被重新指向，所以必须带
 * `@sha256:<64 位十六进制>` digest。
 */

import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { LineCounter, isMap, isScalar, isSeq, parseDocument, visit } from 'yaml';

/** 不可变引用的唯一形态：`owner/repo@` + 40 位十六进制 commit SHA。 */
const PINNED_REF = /@[0-9a-f]{40}$/;

/** docker 镜像的不可变引用：`docker://<镜像>[:<tag>]@sha256:<64 位十六进制>`。 */
const PINNED_IMAGE = /^docker:\/\/[^@\s]+@sha256:[0-9a-f]{64}$/;

/** job 的 container / services 镜像（不带 docker:// 前缀）的不可变引用：`<镜像>[:<tag>]@sha256:<64 位十六进制>`。 */
const PINNED_CONTAINER_IMAGE = /^[^@\s$]+@sha256:[0-9a-f]{64}$/;

const isAction = file => /(?:^|\/)action\.ya?ml$/.test(file);
const isWorkflow = file => /(?:^|\/)workflows\/[^/]+\.ya?ml$/.test(file);

/** 引用是否可接受：本仓库 `./` 引用豁免，docker 镜像要 digest，其余要 40 位 SHA。 */
const pinned = ref =>
  ref.startsWith('./') || (ref.startsWith('docker://') ? PINNED_IMAGE.test(ref) : PINNED_REF.test(ref));

/**
 * 找出一份 workflow 或复合 action 里所有未钉住的引用。
 *
 * @param {string} file 文件路径（相对路径即可），用于判断类型与报错定位
 * @param {string} text 文件内容
 * @returns {string[]} 形如 `['ci.yml:4 -> codecov/codecov-action@v7']`，无违规时为空数组
 * @throws YAML 无法解析、结构不是预期的形状，或文件既不是 workflow 也不是 action
 */
export function findUnpinnedUses(file, text) {
  const lineCounter = new LineCounter();
  const document = parseDocument(text, { lineCounter, uniqueKeys: true });
  if (document.errors.length > 0)
    throw new Error(`${file} 无法解析：${document.errors.map(failure => failure.message).join('; ')}`);
  const fail = message => {
    throw new Error(`${file}：${message}`);
  };
  if (!isMap(document.contents)) fail('顶层不是映射');
  visit(document, {
    Alias(_, node) {
      fail(
        `第 ${lineCounter.linePos(node.range[0]).line} 行用了 YAML 别名 *${node.source}；workflow 与 action 里不允许锚点和别名`
      );
    }
  });

  const references = [];
  /** 记下一个 `uses` / `image` 取值：必须是字符串标量。`container` 标记 job 的容器镜像（规则不同）。 */
  const collect = (node, key, container = false) => {
    if (node === undefined || node === null) return;
    if (!isScalar(node) || typeof node.value !== 'string') fail(`${key} 不是字符串`);
    references.push({ ref: node.value.trim(), line: lineCounter.linePos(node.range[0]).line, container });
  };
  /** job 的 container：字符串，或带 image 的映射。 */
  const collectContainer = (node, where) => {
    if (node === undefined || node === null) return;
    if (isScalar(node)) collect(node, `${where}.container`, true);
    else if (isMap(node)) collect(node.get('image', true), `${where}.container.image`, true);
    else fail(`${where}.container 不是字符串或映射`);
  };
  /** job 的 services：服务名到映射，每个服务的 image 都要检查。 */
  const collectServices = (node, where) => {
    if (node === undefined || node === null) return;
    if (!isMap(node)) fail(`${where}.services 不是映射`);
    for (const service of node.items) {
      const name = isScalar(service.key) ? service.key.value : String(service.key);
      if (!isMap(service.value)) fail(`${where}.services.${name} 不是映射`);
      collect(service.value.get('image', true), `${where}.services.${name}.image`, true);
    }
  };
  /** 遍历一组 steps：必须是序列，每一步必须是映射。 */
  const collectSteps = (steps, where) => {
    if (steps === undefined || steps === null) return;
    if (!isSeq(steps)) fail(`${where}.steps 不是序列`);
    for (const step of steps.items) {
      if (!isMap(step)) fail(`${where}.steps 里有一步不是映射`);
      collect(step.get('uses', true), `${where}.steps[].uses`);
    }
  };

  if (isAction(file)) {
    const runs = document.contents.get('runs', true);
    if (!isMap(runs)) fail('缺少 runs 映射');
    collectSteps(runs.get('steps', true), 'runs');
    // runs.image 写本地 Dockerfile 路径时跟着同一个 commit 走，只检查 docker:// 镜像。
    const image = runs.get('image', true);
    if (image !== undefined) {
      if (!isScalar(image) || typeof image.value !== 'string') fail('runs.image 不是字符串');
      if (image.value.trim().startsWith('docker://')) collect(image, 'runs.image');
    }
  } else if (isWorkflow(file)) {
    const jobs = document.contents.get('jobs', true);
    if (!isMap(jobs)) fail('缺少 jobs 映射');
    for (const pair of jobs.items) {
      const id = isScalar(pair.key) ? pair.key.value : String(pair.key);
      if (!isMap(pair.value)) fail(`job ${id} 不是映射`);
      collect(pair.value.get('uses', true), `jobs.${id}.uses`);
      collectSteps(pair.value.get('steps', true), `jobs.${id}`);
      collectContainer(pair.value.get('container', true), `jobs.${id}`);
      collectServices(pair.value.get('services', true), `jobs.${id}`);
    }
  } else {
    fail('既不是 workflow（.github/workflows/*.yml）也不是 action（action.yml）');
  }

  return references
    .filter(({ ref, container }) => !(container ? PINNED_CONTAINER_IMAGE.test(ref) : pinned(ref)))
    .map(({ ref, line }) => `${file}:${line} -> ${ref}`);
}

/** 递归收集目录下的 workflow 与 action 文件（其余 YAML，如 dependabot.yml、issue 模板，不执行 action）。 */
async function collectFiles(dir, root = dir) {
  const files = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    const relative = path.relative(root, full).split(path.sep).join('/');
    if (entry.isDirectory()) files.push(...(await collectFiles(full, root)));
    else if (isWorkflow(relative) || isAction(relative)) files.push(full);
  }
  return files;
}

/**
 * 扫描 `.github` 下全部 workflow 与复合 action。
 *
 * @param {string} githubDir .github 目录的绝对路径
 * @returns {Promise<string[]>} 全部违规项
 */
export async function auditGithubDir(githubDir) {
  const offenders = [];
  for (const file of await collectFiles(githubDir)) {
    const relative = path.relative(githubDir, file).split(path.sep).join('/');
    offenders.push(...findUnpinnedUses(relative, await readFile(file, 'utf8')));
  }
  return offenders;
}

const main = async () => {
  const offenders = await auditGithubDir(path.resolve(import.meta.dirname, '../../.github'));

  if (offenders.length > 0) {
    // 不用 assert：CI 里一屏 AssertionError 堆栈掩盖真正的信息（哪个文件哪一行）。
    console.error('❌ 第三方 action 未钉住不可变引用：');
    for (const offender of offenders) console.error(`   ${offender}`);
    console.error(
      '\n改成 `owner/repo@<40 位 commit SHA> # vX`（尾注供 Dependabot 识别版本）；镜像改成 `docker://<镜像>@sha256:<digest>`，' +
        'job 的 container / services 镜像改成 `<镜像>@sha256:<digest>`。'
    );
    process.exit(1);
  }

  process.stdout.write('✅ Workflow action pins passed.\n');
};

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
