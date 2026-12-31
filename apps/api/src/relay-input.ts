import { isProviderBaseUrl } from '@aiao-media/api-contracts';
import type { WorkerEnv } from './worker-env.ts';

/** 代理接口的错误响应：不缓存、不带 referrer。 */
export const json = (status: number, error: string) =>
  Response.json(
    { error },
    {
      status,
      headers: {
        'cache-control': 'no-store',
        'referrer-policy': 'no-referrer'
      }
    }
  );

/** 规范化供应商 API 前缀，只接受 {@link isProviderBaseUrl} 收的地址。 */
export function base(value: string) {
  const { href } = new URL(value);
  if (!isProviderBaseUrl(href)) throw new Error('Invalid base');
  return href.replace(/\/+$/, '');
}

/** 平台目录里用到的供应商地址，由保存的配置生成（见 platform-config.ts）；上游请求只发往这个集合。 */
export function providerAllowlist(env: WorkerEnv) {
  const values = JSON.parse(env.ALLOWED_PROVIDER_BASE_URLS || '[]');
  if (!Array.isArray(values) || values.some(value => typeof value !== 'string')) throw new Error('Invalid allowlist');
  return new Set(values.map(base));
}
