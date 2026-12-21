import { cp, mkdir, mkdtemp, rename, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { readBuiltAccountConfig } from '../../scripts/release/release-account.mjs';
import { buildProductionBundle } from '../../scripts/supabase/build-production-supabase-bundle.mjs';

const root = resolve(import.meta.dirname, '../..');
const source = join(root, 'apps/web/dist/browser');
if ((await readBuiltAccountConfig(source)) !== null)
  throw new Error('SSO package requires an environment-neutral browser build');
const parent = join(root, 'tmp');
await mkdir(parent, { recursive: true });
const stage = await mkdtemp(join(parent, 'media-sso-release-'));
try {
  await Promise.all([
    buildProductionBundle(join(stage, 'database', 'bootstrap-empty.sql')),
    ...['compose.yaml', 'compose.business.yaml', 'media-sso.sql'].map(name =>
      cp(join(import.meta.dirname, name), join(stage, name))
    ),
    cp(join(root, 'apps/api/scripts/start-node.mjs'), join(stage, 'api/scripts/start-node.mjs')),
    cp(join(root, 'apps/api/dist-node/server.mjs'), join(stage, 'api/dist-node/server.mjs')),
    cp(source, join(stage, 'web'), { recursive: true, filter: filename => !/\.sql$/.test(filename) }),
    cp(join(root, 'apps/api/scripts/start-sso-preview.mjs'), join(stage, 'api/scripts/start-sso-preview.mjs')),
    cp(join(root, 'apps/api/dist-node/sso-preview.mjs'), join(stage, 'api/dist-node/sso-preview.mjs')),
    cp(join(root, 'apps/api/dist-node/sso-role.mjs'), join(stage, 'api/dist-node/sso-role.mjs'))
  ]);
  const output = join(parent, 'media-self-sso-hosted');
  await rm(output, { recursive: true, force: true });
  await rename(stage, output);
  console.log(`Media SSO release: ${output}`);
} finally {
  await rm(stage, { recursive: true, force: true });
}
