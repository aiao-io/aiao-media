import { cp, mkdir, mkdtemp, rename, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { readBuiltAccountConfig } from '../../scripts/release/release-account.mjs';
import { buildProductionBundle } from '../../scripts/supabase/build-production-supabase-bundle.mjs';
import { writeTemplateSeed } from '../../scripts/supabase/build-template-seed.mjs';

/**
 * 打包联合部署的发布目录：SQL、编排文件、Node API 和用户端。
 *
 * 模板种子在这里一起写进去，不靠调用方另外执行一条命令：用户端不再内置模板，漏掉它灵感页就是空的。
 */
export async function packageSelfSsoHosted({ source, api, parent }) {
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
    // 等全部写完再判断成败：有一步失败就清理的话，还在写的文件会把临时目录重新建出来
    const steps = await Promise.allSettled([
      buildProductionBundle(join(stage, 'database', 'bootstrap-empty.sql')),
      writeTemplateSeed(join(stage, 'database', 'seed-templates.sql')),
      ...['compose.yaml', 'compose.business.yaml', 'media-sso.sql'].map(name =>
        cp(join(import.meta.dirname, name), join(stage, name))
      ),
      ...apiFiles.map(name => cp(join(api, name), join(stage, 'api', name))),
      cp(source, join(stage, 'web'), { recursive: true, filter: filename => !/\.sql$/.test(filename) })
    ]);
    const failed = steps.find(step => step.status === 'rejected');
    if (failed) throw failed.reason;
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
    parent: join(root, 'tmp')
  });
  console.log(`Media SSO release: ${output}`);
}
