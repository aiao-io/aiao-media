import { cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { buildOfflineWorker } from '../../apps/admin/scripts/build-offline-worker.mjs';
import { buildProductionUpgrade, productionUpgrades } from '../supabase/build-production-supabase-bundle.mjs';
import { writeTemplateSeed } from '../supabase/build-template-seed.mjs';

/** 后台装在 /admin/ 下。构建时没设好根地址就停下来，不在打包时改写：路由和静态文件的地址在构建时已经按它算好。 */
export function requireAdminBase(html) {
  // 构建出来的页面写成 `<base href="/admin/"/>`，源码里是 `<base href="/admin/" />`
  if (!/<base href="\/admin\/"\s*\/?>/.test(html))
    throw new Error('后台构建产物缺少 <base href="/admin/">，请检查 apps/admin/project.json 的 baseHref。');
}

const root = resolve(import.meta.dirname, '../..');

/** 把后台的构建产物放到用户端产物的 `admin/` 下，生成离线脚本，再放入安装和升级要用的 SQL。 */
export async function packageAdmin({
  source = resolve(root, 'dist/apps/admin/browser'),
  target = resolve(root, 'apps/web/dist/browser/admin'),
  bundle = resolve(root, 'tmp/production-supabase-bundle.sql')
} = {}) {
  requireAdminBase(await readFile(resolve(source, 'index.html'), 'utf8'));
  await rm(target, { recursive: true, force: true });
  await mkdir(target, { recursive: true });
  await cp(source, target, { recursive: true });
  await buildOfflineWorker(target);
  await cp(bundle, resolve(target, 'new-project.sql'));
  for (const { name } of productionUpgrades) {
    const { sql } = await buildProductionUpgrade(name);
    await writeFile(resolve(target, `upgrade-${name}.sql`), sql);
  }
  await writeTemplateSeed(resolve(target, 'seed-templates.sql'));
  console.log('Packaged admin initialization and login at /admin/.');
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(import.meta.filename)) await packageAdmin();
