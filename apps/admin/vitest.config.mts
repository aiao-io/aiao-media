/// <reference types="vitest" />
import angular from '@analogjs/vite-plugin-angular';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  root: import.meta.dirname,
  cacheDir: '../../node_modules/.vite/aiao-media-admin-test',
  // 与构建一致（project.json 的 loader）：导入 wasm 得到它的地址，不当模块执行
  resolve: { alias: { '@subframe7536/sqlite-wasm/wasm-async': '@subframe7536/sqlite-wasm/wasm-async?url' } },
  plugins: [angular({ tsconfig: `${import.meta.dirname}/tsconfig.spec.json` })],
  test: {
    name: 'aiao-media-admin',
    watch: false,
    globals: true,
    environment: 'jsdom',
    setupFiles: ['src/test-setup.ts'],
    // 真实列表组件与 PGlite 的首次加载在 CI 上会超过默认的 10 秒
    hookTimeout: 30_000,
    include: ['src/**/*.spec.ts'],
    reporters: ['default'],
    // 外壳的用例声明 zoneless，而测试环境还为别的用例装着 zone.js：每个用例都会提示一次
    onConsoleLog: log => (log.includes('NG0914') ? false : undefined),
    server: {
      deps: {
        // @aiao/rx-model 的发布产物直接 import @visactor/vtable-editors 的 es/ 目录，而该包 package.json
        // 没声明 "type": "module"，Node 原生加载会报 "Cannot use import statement outside a module"。
        // 这两个和引用它们的协作包都交给 Vite 转换，不走 Node 原生 ESM 加载。
        inline: ['@aiao/rx-model', '@rx-admin-template/collaboration', '@visactor/vtable-editors']
      }
    }
  }
});
