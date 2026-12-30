/**
 * 工作台数据模式清单的生成命令与门禁：`pnpm nx run domain:schema-manifest`（生成）与
 * `pnpm nx run domain:schema-manifest-check`（门禁，`--check`，随 `domain:test` 在 CI 里跑）。
 *
 * 清单 `schema/collaboration-schema.json` 由 `packages/domain` 的实体声明（`ENTITIES`）生成，编号是 `WORKBENCH_SCHEMA_VERSION`，
 * 命令服务初始化和登记数据模式时读它。旁边的指纹表 `collaboration-schema.lock.json` 只追加，每个编号记内容指纹与
 * 「实体 → 字段 → 取值类型」。
 *
 * 做法、判定规则和输出与模板的 `scripts/schema-manifest.mjs` 相同，判定都在协作包的 `./schema` 入口里；
 * 区别只是这里的实体声明只有一份，不用比对三端。测试用 `--entities`、`--manifest`、`--lock` 指向夹具。
 */
import { build } from 'esbuild';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { format, resolveConfig } from 'prettier';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const domain = path.join(root, 'packages', 'domain');
/** 协作包装在命令服务里，它的 `./schema` 入口从这里解析。 */
const workbench = path.join(root, 'apps', 'workbench');

/** 实体声明、清单与指纹表的默认位置。 */
export const defaultPaths = {
  entities: path.join(domain, 'src', 'workbench', 'workbench-entities.ts'),
  manifest: path.join(root, 'schema', 'collaboration-schema.json'),
  lock: path.join(root, 'schema', 'collaboration-schema.lock.json')
};

/** 清单与指纹表的写法：两格缩进、末尾换行，顶层键按字母序（与 prettier 的 JSON 排序一致）。 */
export function serialize(value) {
  const sorted = Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)));
  return `${JSON.stringify(sorted, null, 2)}\n`;
}

/** 写盘前按仓库的 prettier 配置排版，生成后不必再跑格式化。 */
async function printable(value, file) {
  return format(serialize(value), { ...(await resolveConfig(file)), filepath: file });
}

/** 读 JSON 文件；文件不在时为 undefined。 */
async function readJson(file) {
  try {
    return JSON.parse(await readFile(file, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return undefined;
    throw new Error(`${path.relative(root, file)}: ${error.message}`, { cause: error });
  }
}

/**
 * 把实体声明与协作包的生成函数打成一个 Node 模块并导入。实体用了装饰器，Node 不能直接加载；
 * 打在一起也保证两边用的是同一份 `@aiao/rx`，读得到同一份实体元数据。
 */
async function loadDeclaration(entry, outDir) {
  const outfile = path.join(outDir, 'declaration.mjs');
  await build({
    stdin: {
      contents: [
        `export { ENTITIES, WORKBENCH_SCHEMA_VERSION } from ${JSON.stringify(entry)};`,
        `export * from '@aiao/rx-collaboration/schema';`
      ].join('\n'),
      resolveDir: workbench,
      loader: 'ts'
    },
    outfile,
    bundle: true,
    format: 'esm',
    platform: 'node',
    target: 'es2022',
    tsconfigRaw: { compilerOptions: { experimentalDecorators: true } },
    // 夹具在临时目录里，裸模块名照样从 packages/domain 解析
    nodePaths: [path.join(domain, 'node_modules')],
    banner: { js: "import { createRequire } from 'node:module';\nconst require = createRequire(import.meta.url);" },
    logLevel: 'error'
  });
  return import(pathToFileURL(outfile).href);
}

/** 按实体声明生成清单。声明里有工作台放不下的字段时，报出哪个实体的哪个字段，不生成。 */
async function generate(entry, outDir) {
  try {
    const tools = await loadDeclaration(entry, outDir);
    return { tools, manifest: tools.channelManifest(tools.ENTITIES, tools.WORKBENCH_SCHEMA_VERSION), problems: [] };
  } catch (error) {
    return { problems: [`${path.relative(root, entry)}: ${error.message}`] };
  }
}

/**
 * 执行一次生成或门禁。
 *
 * @param {{ entities?: string, manifest?: string, lock?: string, check?: boolean }} options
 * @returns {Promise<{ ok: boolean, lines: string[], wrote: string[], version?: number, appended?: boolean }>} 输出的各行与写出的文件
 */
export async function runSchemaManifest(options = {}) {
  const { entities: entry, manifest: manifestFile, lock: lockFile } = { ...defaultPaths, ...options };
  const outDir = await mkdtemp(path.join(tmpdir(), 'media-schema-manifest-'));
  try {
    const { tools, manifest, problems } = await generate(entry, outDir);
    if (problems.length) return { ok: false, lines: problems, wrote: [] };
    const committed = await readJson(manifestFile);
    const lockValue = await readJson(lockFile);
    if (options.check) {
      if (lockValue === undefined)
        return { ok: false, lines: [`${path.basename(lockFile)} is missing; run the generator`], wrote: [] };
      const lines = await tools.checkSchemaManifest(
        manifest,
        committed,
        tools.parseSchemaLock(lockValue),
        tools.ENTITIES
      );
      return { ok: lines.length === 0, lines, wrote: [] };
    }
    // 清单在而指纹表不在：指纹表是登记记录，丢了要从版本库找回，不能当成第一次生成
    if (lockValue === undefined && committed !== undefined)
      return {
        ok: false,
        lines: [`${path.basename(lockFile)} is missing; restore it from version control`],
        wrote: []
      };
    const lock = lockValue === undefined ? { versions: [] } : tools.parseSchemaLock(lockValue);
    const plan = await tools.planSchemaGeneration(manifest, lock, tools.ENTITIES);
    if (plan.kind === 'rejected') return { ok: false, lines: plan.problems, wrote: [] };
    const wrote = [];
    if (committed === undefined || serialize(plan.manifest) !== serialize(committed)) {
      await writeFile(manifestFile, await printable(plan.manifest, manifestFile));
      wrote.push(manifestFile);
    }
    if (plan.kind === 'append') {
      await writeFile(lockFile, await printable(plan.lock, lockFile));
      wrote.push(lockFile);
    }
    return { ok: true, lines: [], wrote, version: manifest.schemaVersion, appended: plan.kind === 'append' };
  } finally {
    await rm(outDir, { recursive: true, force: true });
  }
}

async function main() {
  const { values } = parseArgs({
    options: {
      check: { type: 'boolean', default: false },
      entities: { type: 'string' },
      manifest: { type: 'string' },
      lock: { type: 'string' }
    }
  });
  const result = await runSchemaManifest(values);
  if (!result.ok) {
    console.error(values.check ? '数据模式清单门禁未通过：' : '数据模式清单未生成（清单与指纹表都没有改动）：');
    for (const line of result.lines) console.error(line);
    process.exitCode = 1;
    return;
  }
  if (values.check) console.info('数据模式清单门禁通过：清单与实体声明一致，指纹表已登记当前编号');
  else if (!result.wrote.length) console.info(`数据模式清单已是最新（编号 ${result.version}），没有改动`);
  else
    console.info(
      `数据模式清单编号 ${result.version}：已写出 ${result.wrote.map(file => path.relative(root, file)).join('、')}`
    );
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) await main();
