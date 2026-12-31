import { jointProblems, prepareJointDeployment } from './cloudflare-assets.mjs';
import { readBuiltAccountConfig } from './release-account.mjs';
import { deployWithWrangler } from './run-wrangler.mjs';

/** 发布 Cloudflare 上的联合部署。变量和步骤见 deploy/cloudflare/joint.md。 */
const args = process.argv.slice(2);
const options = ['--dry-run', '--replace-live-domain'];
if (args.some(arg => !options.includes(arg))) throw new Error(`Only ${options.join(' and ')} are supported`);
const dryRun = args.includes('--dry-run');
const problems = await jointProblems({
  env: process.env,
  dryRun,
  replaceLiveDomain: args.includes('--replace-live-domain')
});
if (problems.length) throw new Error(`Deployment refused:\n- ${problems.join('\n- ')}`);
const { assets, file } = await prepareJointDeployment({ env: process.env, dryRun });
if ((await readBuiltAccountConfig(assets)) !== null)
  throw new Error('Joint deployment requires a build without AIAO_SUPABASE_URL and AIAO_SUPABASE_ANON_KEY');
if (dryRun && !process.env.MEDIA_PUBLIC_ORIGIN)
  console.warn(
    'Dry run only: using the example settings from apps/api/wrangler.json; a real deployment would be refused.'
  );
console.log('Prepared the joint deployment with the real admin at /admin/.');
deployWithWrangler(file, dryRun ? ['--dry-run'] : []);
