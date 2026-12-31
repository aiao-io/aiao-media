import type { InstallationStatus } from '@aiao-media/api-contracts';
import { apiEndpoint } from '../platform/local-backend';
import { validateSupabaseAuthConfig } from './supabase-auth-config';

const configKey = 'aiao-media.installation.auth';
const filingKey = 'aiao-media.installation.icp-filing';
let filing = '';
/** 站点的 ICP 备案号，没配置时是空的。启动时由 {@link prepareInstallation} 读好。 */
export const icpFiling = () => filing;
/** 读不到安装配置时照上次的显示，不会因为一次超时就没有备案号。 */
function restoreFiling() {
  try {
    filing = localStorage.getItem(filingKey) ?? '';
  } catch {
    filing = '';
  }
}
function rememberFiling(value = '') {
  filing = value;
  try {
    if (value) localStorage.setItem(filingKey, value);
    else localStorage.removeItem(filingKey);
  } catch {
    return;
  }
}
function restoreConfiguration() {
  try {
    const cached = localStorage.getItem(configKey);
    if (cached) applyConfiguration(JSON.parse(cached));
  } catch {
    return;
  }
}
function applyConfiguration(value: unknown) {
  const config = validateSupabaseAuthConfig(value);
  const scope = globalThis as typeof globalThis & { __AIAO_SUPABASE_CONFIG__?: unknown };
  scope.__AIAO_SUPABASE_CONFIG__ = config;
  return config;
}
/** 在线读取安装配置，离线启动继续使用已安装的本机应用。 */
export async function prepareInstallation(navigate = (path: string) => location.replace(path)): Promise<boolean> {
  restoreFiling();
  let response: Response;
  try {
    response = await fetch(apiEndpoint('/api/installation'), {
      cache: 'no-store',
      credentials: 'omit',
      redirect: 'error',
      signal: AbortSignal.timeout(5000)
    });
  } catch {
    restoreConfiguration();
    return true;
  }
  if (!response.ok || !response.headers.get('content-type')?.includes('application/json')) return true;
  const state = (await response.json()) as InstallationStatus;
  if (!state.initialized) {
    navigate('/admin/');
    return false;
  }
  rememberFiling(state.icpFiling);
  if (state.auth) {
    const config = applyConfiguration(state.auth);
    try {
      localStorage.setItem(configKey, JSON.stringify(config));
    } catch {
      return true;
    }
  }
  return true;
}
