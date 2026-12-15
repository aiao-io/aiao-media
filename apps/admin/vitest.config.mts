/// <reference types="vitest" />
import angular from '@analogjs/vite-plugin-angular';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  root: import.meta.dirname,
  cacheDir: '../../node_modules/.vite/aiao-media-admin-test',
  plugins: [angular({ tsconfig: `${import.meta.dirname}/tsconfig.spec.json` })],
  test: {
    name: 'aiao-media-admin',
    watch: false,
    globals: true,
    environment: 'jsdom',
    setupFiles: ['src/test-setup.ts'],
    include: ['src/**/*.spec.ts'],
    reporters: ['default'],
    server: {
      deps: {
        // @aiao/rxdb-model 的发布产物直接 import @visactor/vtable-editors 的 es/ 目录，而该包 package.json
        // 没声明 "type": "module"，Node 原生加载会报 "Cannot use import statement outside a module"。
        // 两者都交给 Vite 转换，不走 Node 原生 ESM 加载。
        inline: ['@aiao/rxdb-model', '@visactor/vtable-editors']
      }
    }
  }
});
