import { build } from 'esbuild';

await build({
  entryPoints: ['src/node-server.ts'],
  outfile: 'dist-node/server.mjs',
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node26',
  packages: 'bundle',
  banner: {
    js: 'import { createRequire as __mediaRequire } from "node:module"; const require = __mediaRequire(import.meta.url);'
  },
  sourcemap: false
});

await build({
  entryPoints: ['src/backend-rx/node.ts'],
  outfile: 'dist-node/backend-rx.mjs',
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node26',
  packages: 'external',
  external: ['@aiao/*'],
  alias: { '@aiao-media/domain': '../../packages/domain/src/index.ts' }
});

await build({
  entryPoints: ['src/sso-preview.ts'],
  outfile: 'dist-node/sso-preview.mjs',
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node26',
  sourcemap: false
});

await build({
  entryPoints: ['src/sso-role.ts'],
  outfile: 'dist-node/sso-role.mjs',
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node26',
  packages: 'bundle',
  banner: {
    js: 'import { createRequire as __mediaRequire } from "node:module"; const require = __mediaRequire(import.meta.url);'
  },
  sourcemap: false
});
