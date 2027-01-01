import { constants } from 'node:fs';
import { access, cp, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { relative, resolve } from 'node:path';
import { mediaDeployment, revalidatedFiles, siteHeaders } from '../../deploy/self-sso-hosted/config.mjs';
import { readMediaPlatformSso } from '../../packages/api-contracts/src/platform-sso.ts';
import { productionUpgrades } from '../supabase/build-production-supabase-bundle.mjs';
import { missingCloudflareCredentials } from './release-account.mjs';

const productRoot = resolve(import.meta.dirname, '../..');
/** 40 → 41 的步骤。说明页是公开的静态文字，只能指到仓库里的手册。 */
const changeLogManual =
  'https://github.com/aiao-io/aiao-media/blob/main/deploy/supabase/platform-services.md#平台同步-sql-010schema-41';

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
      <p>40 → 41 从执行到提交，网站的读写都停着，要挑人少的时候。文件有四百多 KB，用 <code>psql</code> 执行，不要贴进 SQL 编辑器。数据库在 29 或更早的，从 29 → 30 起要连着做到 41，再让用户进来。步骤和要核对的输出见<a href="${changeLogManual}">平台同步 SQL 0.1.0</a>。</p>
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
  const config = await readWranglerConfig();
  config.main = resolve(apiRoot, config.main);
  config.assets.directory = assets;
  return { assets, file: await writeWranglerConfig(directory, config) };
}

const apiRoot = resolve(productRoot, 'apps/api');
const readWranglerConfig = async () => JSON.parse(await readFile(resolve(apiRoot, 'wrangler.json'), 'utf8'));
async function writeWranglerConfig(directory, config) {
  const file = resolve(directory, 'wrangler.deploy.json');
  await mkdir(directory, { recursive: true });
  await writeFile(file, JSON.stringify(config, null, 2), { mode: 0o600 });
  return file;
}

/** 联合部署的 `_headers`，和自托管入口给的响应头一样。 */
function jointHeaders(browser) {
  const headers = siteHeaders({ identity: new URL(browser.url).host, exchange: new URL(browser.exchangeUrl).origin });
  return [
    '/*',
    ...Object.entries(headers).map(([name, value]) => `  ${name}: ${value}`),
    ...revalidatedFiles.flatMap(path => [path, '  Cache-Control: no-cache']),
    ''
  ].join('\n');
}

/**
 * 联合部署上传的静态文件：管理端原样带上，它的命令服务跑在 Cloudflare 容器里。
 *
 * SQL 和自托管的发布包一样不公开；升级由维护者从仓库生成后执行。
 */
export async function stageJointAssets({ source, target, browser }) {
  for (const name of ['index.html', 'admin/index.html']) await access(resolve(source, name));
  await rm(target, { recursive: true, force: true });
  await cp(source, target, {
    recursive: true,
    mode: constants.COPYFILE_FICLONE,
    filter: path => !path.endsWith('.sql')
  });
  await writeFile(resolve(target, '_headers'), jointHeaders(browser));
  return target;
}

/** 联合部署的公开设置。演练可以一个变量都不给，用 `wrangler.json` 里的示例值。 */
function jointSettings(env, joint, dryRun) {
  if (dryRun && !env.MEDIA_PUBLIC_ORIGIN) return readMediaPlatformSso(joint.vars.MEDIA_SSO_SETTINGS);
  return mediaDeployment(env).browser;
}

/**
 * 准备一次联合部署。写出来的 Wrangler 配置只有 `wrangler.json` 里 `joint` 那一段，没有现有站点的名字、域名和绑定，
 * 不会发到现有站点上。
 */
export async function prepareJointDeployment({ env, dryRun = false, webRoot = resolve(productRoot, 'apps/web') }) {
  const { env: environments, compatibility_date, observability } = await readWranglerConfig();
  const { joint } = environments;
  const browser = jointSettings(env, joint, dryRun);
  const assets = await stageJointAssets({
    source: resolve(webRoot, 'dist/browser'),
    target: resolve(webRoot, 'tmp/joint/browser'),
    browser
  });
  const [database] = joint.hyperdrive;
  const file = await writeWranglerConfig(resolve(webRoot, '.wrangler/joint'), {
    ...joint,
    compatibility_date,
    observability,
    main: resolve(apiRoot, joint.main),
    assets: { ...joint.assets, directory: assets },
    routes: [{ pattern: new URL(browser.redirectUris[0]).host, custom_domain: true }],
    vars: { MEDIA_SSO_SETTINGS: browser },
    hyperdrive: [{ ...database, id: env.MEDIA_HYPERDRIVE_ID ?? database.id }],
    containers: joint.containers.map(({ images: { service }, ...container }) => ({
      ...container,
      images: {
        service: {
          dockerfile: resolve(apiRoot, service.dockerfile),
          build_context: resolve(apiRoot, service.build_context)
        }
      }
    }))
  });
  return { assets, file };
}

/** 联合部署正式发布前缺的东西，每项一句说明；空数组表示可以发布。演练只校验产物本身。 */
export async function jointProblems({ env, dryRun = false, replaceLiveDomain = false }) {
  if (dryRun) return [];
  const problems = missingCloudflareCredentials(env);
  const { routes } = await readWranglerConfig();
  if (!/^(?!0{32})[0-9a-f]{32}$/.test(env.MEDIA_HYPERDRIVE_ID ?? ''))
    problems.push('MEDIA_HYPERDRIVE_ID 要填已经创建、关掉查询缓存的 Hyperdrive 的编号。');
  const taken = routes.some(({ pattern }) => `https://${pattern}` === env.MEDIA_PUBLIC_ORIGIN);
  if (taken && !replaceLiveDomain)
    problems.push(
      'MEDIA_PUBLIC_ORIGIN 是现有站点的域名，发布以后它就换成联合部署；确定要切换时加 --replace-live-domain。'
    );
  return problems;
}
