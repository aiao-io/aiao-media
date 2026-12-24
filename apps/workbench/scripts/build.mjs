// 打成两个单文件，连同安装要用的 SQL、基线和数据模式清单一起放进一个目录：复制这个目录就能运行，不用再装依赖。
// 用法：node scripts/build.mjs [输出目录]，默认 dist
import { build } from 'esbuild';
import { cp, mkdir, rm } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { bundledFiles, installFiles } from '../src/install-files.ts';

const outdir = resolve(process.argv[2] ?? join(import.meta.dirname, '../dist'));
await rm(outdir, { recursive: true, force: true });

await build({
  // 命令服务和部署命令分开：长期运行的那一个里没有安装、初始化这些要属主权限的命令
  entryPoints: { server: 'src/main.ts', workbench: 'src/cli.ts' },
  absWorkingDir: join(import.meta.dirname, '..'),
  outdir,
  outExtension: { '.js': '.mjs' },
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node26',
  packages: 'bundle',
  // pg 的可选部件，没装就不用
  external: ['pg-native', 'cloudflare:sockets'],
  define: { WORKBENCH_BUNDLED: 'true' },
  banner: {
    js: 'import { createRequire as __mediaRequire } from "node:module"; const require = __mediaRequire(import.meta.url);'
  },
  sourcemap: false
});

const sources = await installFiles();
for (const [name, target] of Object.entries(bundledFiles)) {
  await mkdir(dirname(join(outdir, target)), { recursive: true });
  await cp(sources[name], join(outdir, target), {
    recursive: true,
    // 团队插件的目录就是它的包根，里面只有 SQL 是安装要用的
    filter: path => name !== 'team' || path === sources.team || basename(path) === 'sql' || path.endsWith('.sql')
  });
}
