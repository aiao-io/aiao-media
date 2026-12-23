import { readMediaPlatformSso, type InstallationStatus, type MediaPlatformSso } from '@aiao-media/api-contracts';

/** 部署的安装状态，加上从它推出来的登录方式。 */
export interface Installation {
  readonly status: InstallationStatus;
  /** 联合部署的统一登录配置；独立部署和本地开发为 null。 */
  readonly sso: MediaPlatformSso | null;
  /** 联合部署的登录预发环境：只验证平台身份，不开放后台。 */
  readonly preview: boolean;
}

/** 读安装状态，或提交首次安装。接口在命令服务之外，命令服务停了也能读到。 */
export async function requestInstallation<T>(payload?: unknown): Promise<T> {
  const response = await fetch('/api/installation', {
    method: payload === undefined ? 'GET' : 'POST',
    cache: 'no-store',
    credentials: 'omit',
    redirect: 'error',
    referrerPolicy: 'no-referrer',
    signal: AbortSignal.timeout(30000),
    headers: { accept: 'application/json', 'content-type': 'application/json' },
    ...(payload === undefined ? {} : { body: JSON.stringify(payload) })
  });
  if (response.headers.get('cf-mitigated') === 'challenge')
    throw new Error('安装接口被 Cloudflare 安全验证拦截，请联系站点管理员检查网关配置。');
  const contentType = response.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase();
  if (contentType !== 'application/json' && !contentType?.endsWith('+json'))
    throw new Error(`安装接口未返回 JSON（HTTP ${response.status}），请检查站点网关或反向代理。`);
  let result: unknown;
  try {
    result = await response.json();
  } catch {
    throw new Error('安装接口返回了无效的 JSON，请联系站点管理员。');
  }
  if (!response.ok) {
    const error = (result as { error?: unknown } | null)?.error;
    throw new Error(typeof error === 'string' && error ? error : '服务暂不可用，请重试。');
  }
  return result as T;
}

export async function readInstallation(): Promise<Installation> {
  const status = await requestInstallation<InstallationStatus>();
  const sso = readMediaPlatformSso(status.auth);
  if (sso && (!status.initialized || status.bootstrapRequired)) throw new Error('统一登录部署不允许单独初始化。');
  return { status, sso, preview: sso !== null && status.business !== true };
}
