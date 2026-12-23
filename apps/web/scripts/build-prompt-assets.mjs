import { build } from 'esbuild';
import { rm } from 'node:fs/promises';
import { resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');
const output = resolve(root, 'public/prompt-runtime');
// 整个目录都是构建产物：先清空，以前生成过、现在不再生成的文件才不会跟着发布。
await rm(output, { recursive: true, force: true });
// No runtime CDN, eval, Blob script, framework bridge or cloud/collaboration code.
await build({
  entryPoints: [resolve(root, 'src/app/prompts/prompt-editor-runtime.ts')],
  outfile: resolve(output, 'editor.js'),
  bundle: true,
  splitting: false,
  platform: 'browser',
  format: 'iife',
  globalName: 'AiaoPromptEditor',
  target: 'es2022',
  minify: true,
  legalComments: 'inline'
});
