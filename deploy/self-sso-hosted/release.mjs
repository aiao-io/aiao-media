import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { runRelease } from './release/cli.mjs';
import { show } from './release/run.mjs';

const root = resolve(import.meta.dirname, '../..');

/**
 * 服务器在哪里。本仓库是公开的，不写真实地址：本机放在不进 Git 的 `environments/<环境>.yml`，
 * GitHub 从仓库的 Secret 读，内容相同，都是平台仓库里同名环境的 `server` 一段。
 */
async function readServer(name) {
  const file = join(import.meta.dirname, 'environments', `${name}.yml`);
  const source =
    process.env.DEPLOY_TARGET ||
    (await readFile(file, 'utf8').catch(cause => {
      throw new Error(`没有 deploy/self-sso-hosted/environments/${name}.yml，写法见同目录的 example.yml`, { cause });
    }));
  const { parse } = await import('yaml');
  const server = parse(source)?.server;
  for (const key of ['ssh', 'hostKey', 'root']) if (!server?.[key]) throw new Error(`环境 ${name} 缺少 server.${key}`);
  return server;
}

async function build({ version, commit }) {
  await show('pnpm', ['install', '--frozen-lockfile'], { cwd: root });
  await show('pnpm', ['nx', 'run', 'aiao-media:package-self-sso-hosted', '--output-style=static'], {
    cwd: root,
    env: { RELEASE_VERSION: version, RELEASE_COMMIT: commit }
  });
  return join(root, 'tmp/media-self-sso-hosted');
}

const project = {
  app: 'media',
  root,
  build,
  server: readServer,
  checks: [
    ['pnpm', 'format:check'],
    // 引用同步在 CI 里不查，这里也跳过
    [
      'pnpm',
      'nx',
      'run-many',
      '-t',
      'lint',
      'typecheck',
      'test',
      '--output-style=static',
      '--parallel=4',
      '--skipSync'
    ],
    ['pnpm', 'nx', 'run', 'aiao-media:self-sso-hosted-config-test', '--output-style=static']
  ],
  commands: {}
};

await runRelease(project, process.argv.slice(2)).catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
