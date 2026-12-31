import { resolve } from 'node:path';
import { prepareCloudflareDeployment } from './cloudflare-assets.mjs';
import { deploymentProblems, readBuiltAccountConfig } from './release-account.mjs';
import { deployWithWrangler } from './run-wrangler.mjs';

const webRoot = resolve(import.meta.dirname, '../../apps/web');
const args = process.argv.slice(2);
if (args.some(arg => arg !== '--dry-run')) throw new Error('Only --dry-run is supported');
const dryRun = args.includes('--dry-run');
// 上传的是另外复制的一份，其中管理端换成说明页；dist 还要给独立部署和联合部署用，保持原样
const { assets, file } = await prepareCloudflareDeployment(webRoot);
const account = await readBuiltAccountConfig(assets);
const problems = deploymentProblems({ dryRun, env: process.env, account });
if (problems.length) throw new Error(`Deployment refused:\n- ${problems.join('\n- ')}`);
if (account === null)
  console.warn('Dry run only: the build has no account configuration; a real deployment would be refused.');
console.log(
  'Prepared real application deployment; /admin/ is replaced with a notice because the admin cannot run on Cloudflare yet.'
);
deployWithWrangler(file, args);
