import { chmod, mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { mediaDeployment, mediaIngress, mediaProductIngress } from './config.mjs';

const config = mediaDeployment(process.env);
const ingress = mediaIngress(config, process.env);
const root = resolve(import.meta.dirname, '../../tmp/self-sso-hosted');
await mkdir(root, { recursive: true, mode: 0o700 });
const files = {
  'deployment.json': JSON.stringify(config, null, 2) + '\n',
  'sso.json': JSON.stringify(config.browser, null, 2) + '\n',
  Caddyfile: ingress,
  ...(process.env.MEDIA_SSO_BUSINESS === '1' ? { 'media-identity.caddy': mediaProductIngress(process.env) } : {})
};
for (const [name, contents] of Object.entries(files)) {
  const draft = join(root, `.${name}-${process.pid}`);
  try {
    await writeFile(draft, contents, { flag: 'wx', mode: 0o600 });
    // 给浏览器用的公开配置。容器里的运行账户多半不是上传的人，0600 传过去它读不到
    if (name === 'sso.json') await chmod(draft, 0o644);
    await rename(draft, join(root, name));
  } finally {
    await rm(draft, { force: true });
  }
}
if (process.env.MEDIA_SSO_BUSINESS !== '1') await rm(join(root, 'media-identity.caddy'), { force: true });
console.log('Prepared runtime configuration, ingress and exact platform registration; nothing was deployed.');
