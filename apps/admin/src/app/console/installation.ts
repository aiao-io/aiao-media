import { readMediaPlatformSso, type InstallationStatus, type MediaPlatformSso } from '@aiao-media/api-contracts';

/** 部署的安装状态，加上从它推出来的登录方式。 */
export interface Installation {
  readonly status: InstallationStatus;
  /** 联合部署的统一登录配置；独立部署和本地开发为 null。 */
  readonly sso: MediaPlatformSso | null;
  /** 联合部署的登录预发环境：只验证平台身份，不开放后台。 */
  readonly preview: boolean;
  /** 连不上，用的是上次存下的那份：部署可能已经变了，恢复联网要重新读 */
  readonly remembered?: boolean;
}

/** 上次读到的安装状态，断网时靠它启动。里面只有公开配置；用户端另存一份，两边互不读写。 */
export const INSTALLATION_KEY = 'aiao-media-admin-installation-v1';

/** 请求没有得到回应：断网、连不上或超时。服务器答复了错误不算。 */
export class InstallationUnreachable extends Error {
  constructor() {
    super('连接不上服务，请检查网络后重试。');
  }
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
  }).catch(() => {
    throw new InstallationUnreachable();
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

function installationOf(status: InstallationStatus): Installation {
  const sso = readMediaPlatformSso(status.auth);
  if (sso && (!status.initialized || status.bootstrapRequired)) throw new Error('统一登录部署不允许单独初始化。');
  return { status, sso, preview: sso !== null && status.business !== true };
}

/** 没有存过，或存的那份坏了时为 null。 */
function lastInstallation(): Installation | null {
  try {
    const status = JSON.parse(localStorage.getItem(INSTALLATION_KEY) ?? 'null') as InstallationStatus | null;
    if (status?.initialized && status.auth) return { ...installationOf(status), remembered: true };
  } catch {
    // 坏了和没有一样，下面删掉
  }
  localStorage.removeItem(INSTALLATION_KEY);
  return null;
}

/** 存下来给断网时用。存不下（本机存储满了）只是断网时打不开，不影响现在；旧的那份不能留，断网时会拿它启动。 */
function remember(status: InstallationStatus): void {
  try {
    localStorage.setItem(INSTALLATION_KEY, JSON.stringify(status));
  } catch {
    localStorage.removeItem(INSTALLATION_KEY);
  }
}

/** 部署的安装状态。连不上时用这台设备上次读到的，没有才算失败。 */
export async function readInstallation(): Promise<Installation> {
  try {
    const status = await requestInstallation<InstallationStatus>();
    const installation = installationOf(status);
    if (status.initialized) remember(status);
    else localStorage.removeItem(INSTALLATION_KEY);
    return installation;
  } catch (error) {
    const last = error instanceof InstallationUnreachable ? lastInstallation() : null;
    if (!last) throw error;
    return last;
  }
}
