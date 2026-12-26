import { cp, mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { readBuiltAccountConfig } from '../../scripts/release/release-account.mjs';
import { buildJointUpgrade, buildProductionBundle } from '../../scripts/supabase/build-production-supabase-bundle.mjs';
import { writeTemplateSeed } from '../../scripts/supabase/build-template-seed.mjs';
import { deploymentTemplates } from './config.mjs';
import { createPackage } from './release/package.mjs';

/**
 * 打包联合部署的发布目录：SQL、编排文件、Node API、工作台和用户端。
 *
 * `release.json` 列出每个文件的摘要，服务器上的部署程序按它核对。版本号和提交由发版命令给出；平时打包写占位的。
 * 模板种子在这里一起写进去，不靠调用方另外执行一条命令：用户端不再内置模板，漏掉它灵感页就是空的。
 */
export async function packageSelfSsoHosted({
  source,
  api,
  workbench,
  parent,
  version = 'v0.0.0',
  commit = '0'.repeat(40)
}) {
  if ((await readBuiltAccountConfig(source)) !== null)
    throw new Error('SSO package requires an environment-neutral browser build');
  await mkdir(parent, { recursive: true });
  const stage = await mkdtemp(join(parent, 'media-sso-release-'));
  const apiFiles = [
    'scripts/start-node.mjs',
    'scripts/start-sso-preview.mjs',
    'dist-node/server.mjs',
    'dist-node/sso-preview.mjs',
    'dist-node/sso-role.mjs'
  ];
  try {
    for (const name of ['database', 'ingress']) await mkdir(join(stage, name));
    // 等全部写完再判断成败：有一步失败就清理的话，还在写的文件会把临时目录重新建出来
    const steps = await Promise.allSettled([
      buildProductionBundle(join(stage, 'database', 'bootstrap-empty.sql')),
      writeTemplateSeed(join(stage, 'database', 'seed-templates.sql')),
      buildJointUpgrade().then(({ sql }) => writeFile(join(stage, 'database', 'upgrade.sql'), sql, { mode: 0o600 })),
      ...['compose.yaml', 'compose.business.yaml', 'media-sso.sql'].map(name =>
        cp(join(import.meta.dirname, name), join(stage, name))
      ),
      ...Object.entries(deploymentTemplates()).map(([name, content]) =>
        writeFile(join(stage, 'ingress', name), content)
      ),
      ...apiFiles.map(name => cp(join(api, name), join(stage, 'api', name))),
      // 长期运行的目录里只有命令服务；安装、初始化这些要数据库属主权限的命令另放一个目录，只在部署时运行
      cp(join(workbench, 'server.mjs'), join(stage, 'workbench', 'server.mjs')),
      ...['workbench.mjs', 'collaboration-schema.json', 'sql'].map(name =>
        cp(join(workbench, name), join(stage, 'workbench-install', name), { recursive: true })
      ),
      cp(source, join(stage, 'web'), { recursive: true, filter: filename => !/\.sql$/.test(filename) })
    ]);
    const failed = steps.find(step => step.status === 'rejected');
    if (failed) throw failed.reason;
    await createPackage(stage, { app: 'media', version, commit, assets: ['web'] });
    const output = join(parent, 'media-self-sso-hosted');
    await rm(output, { recursive: true, force: true });
    await rename(stage, output);
    return output;
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(import.meta.filename)) {
  const root = resolve(import.meta.dirname, '../..');
  const output = await packageSelfSsoHosted({
    source: join(root, 'apps/web/dist/browser'),
    api: join(root, 'apps/api'),
    workbench: join(root, 'apps/workbench/dist'),
    parent: join(root, 'tmp'),
    version: process.env.RELEASE_VERSION,
    commit: process.env.RELEASE_COMMIT
  });
  console.log(`Media SSO release: ${output}`);
}
