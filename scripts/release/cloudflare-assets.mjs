import { constants } from 'node:fs';
import { access, cp, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { relative, resolve } from 'node:path';
import { productionUpgrades } from '../supabase/build-production-supabase-bundle.mjs';

const productRoot = resolve(import.meta.dirname, '../..');

/** 管理端说明页。只有静态文字和下载链接，不带脚本，站内任何 `/admin/` 地址都显示它。 */
export function adminNotice() {
  const upgrades = productionUpgrades
    .map(
      ({ name, fromVersion, toVersion }) =>
        `        <li><a download href="/admin/upgrade-${name}.sql">${fromVersion} → ${toVersion}</a></li>`
    )
    .join('\n');
  return `<!doctype html>
<html lang="zh-CN">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <meta name="robots" content="noindex" />
    <title>管理端暂不可用 · Aiao Media</title>
    <style>
      :root { color-scheme: light dark; }
      body { max-width: 40rem; margin: 0 auto; padding: 3rem 1.5rem; font: 1rem/1.7 system-ui, sans-serif; }
      h1 { font-size: 1.5rem; }
      ul { display: flex; flex-wrap: wrap; gap: 0.25rem 1.25rem; padding: 0; list-style: none; }
    </style>
  </head>
  <body>
    <main>
      <h1>这里暂时没有管理端</h1>
      <p>部署在 Cloudflare 的站点暂时不能新装管理端，也不能在这里初始化新站点。已经装好的站点，创作和生成照常使用。</p>
      <p><a href="/">返回首页</a></p>
      <h2>维护者：数据库升级</h2>
      <p>先备份，再从数据库当前的版本开始，按顺序执行：</p>
      <ul>
${upgrades}
      </ul>
      <p>发布不再内置模板的用户端之前，还要执行一次<a download href="/admin/seed-templates.sql">首批提示词模板</a>。</p>
    </main>
  </body>
</html>
`;
}

/**
 * 准备上传到 Cloudflare 的静态文件：用户端原样复制，`/admin/` 只留说明页和 SQL 下载。
 *
 * 命令服务还不能在 Cloudflare 上运行，管理端装上去也用不了。这里只改复制出来的那一份：
 * 构建产物还要用于独立部署、联合部署和安装测试，不能动。
 */
export async function stageCloudflareAssets({ source, target }) {
  const admin = resolve(source, 'admin');
  await access(resolve(source, 'index.html'));
  const downloads = (await readdir(admin)).filter(name => name.endsWith('.sql'));
  for (const name of [...productionUpgrades.map(upgrade => `upgrade-${upgrade.name}.sql`), 'seed-templates.sql'])
    if (!downloads.includes(name)) throw new Error(`说明页要提供的 SQL 不在产物里：admin/${name}`);
  await rm(target, { recursive: true, force: true });
  await cp(source, target, {
    recursive: true,
    mode: constants.COPYFILE_FICLONE,
    filter: path => {
      const name = relative(admin, path);
      return name.startsWith('..') || name === '' || downloads.includes(name);
    }
  });
  await mkdir(resolve(target, 'admin'), { recursive: true });
  await writeFile(resolve(target, 'admin/index.html'), adminNotice());
  return target;
}

/** 准备一次发布：在 Git 忽略的目录里放好要上传的文件和指向它的 Wrangler 配置，返回两者的路径。 */
export async function prepareCloudflareDeployment(webRoot = resolve(productRoot, 'apps/web')) {
  const directory = resolve(webRoot, '.wrangler/local-first');
  const assets = await stageCloudflareAssets({
    source: resolve(webRoot, 'dist/browser'),
    // 放在 tmp 里：lint 不看这个目录，编译过的脚本不会被当成源码检查
    target: resolve(webRoot, 'tmp/local-first/browser')
  });
  const config = JSON.parse(await readFile(resolve(productRoot, 'apps/api/wrangler.json'), 'utf8'));
  config.main = resolve(productRoot, 'apps/api/src/local-first-worker.ts');
  config.assets.directory = assets;
  const file = resolve(directory, 'wrangler.deploy.json');
  await mkdir(directory, { recursive: true });
  await writeFile(file, JSON.stringify(config, null, 2), { mode: 0o600 });
  return { assets, file };
}
