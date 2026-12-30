export const mediaSsoCallbacks = ['/auth/callback', '/admin/auth/callback'] as const;
export type MediaSsoSurface = 'web' | 'admin';
export interface MediaPlatformSso {
  mode: 'platform-sso';
  appId: string;
  loginUrl: string;
  exchangeUrl: string;
  oauthClientId: string;
  url: string;
  anonKey: string;
  redirectUris: [string, string];
  previousDataOrigin?: string;
}

function https(value: unknown): URL {
  if (typeof value !== 'string') throw new Error('统一登录地址未配置。');
  const url = URL.parse(value);
  if (
    url?.protocol !== 'https:' ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    url.hostname.includes('*')
  )
    throw new Error('统一登录地址无效。');
  return url;
}

/** 只接受部署方签入清单的公开设置；无效模式不能回退到旧密码登录。 */
export function readMediaPlatformSso(value: unknown): MediaPlatformSso | null {
  if (!value || typeof value !== 'object' || !('mode' in value)) return null;
  if (value.mode !== 'platform-sso') throw new Error('不支持的账号模式。');
  const { appId, oauthClientId, url, anonKey, loginUrl, exchangeUrl, redirectUris } = value as Record<string, unknown>;
  if (typeof appId !== 'string' || !/^[a-z][a-z0-9-]{0,62}$/.test(appId)) throw new Error('统一登录应用标识无效。');
  if (typeof oauthClientId !== 'string' || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(oauthClientId))
    throw new Error('统一登录客户端无效。');
  if (typeof anonKey !== 'string' || !/^sb_publishable_[\w-]+$/.test(anonKey))
    throw new Error('统一登录公开 Key 无效。');
  const identity = https(url);
  const login = https(loginUrl);
  const exchange = https(exchangeUrl);
  if (identity.origin !== url || login.pathname !== '/' || exchange.pathname !== `/v1/apps/${appId}/exchange`)
    throw new Error('统一登录服务地址无效。');
  if (!Array.isArray(redirectUris) || redirectUris.length !== 2) throw new Error('统一登录回调未配置。');
  const callback = https(redirectUris[0]);
  const web = `${callback.origin}${mediaSsoCallbacks[0]}`;
  const admin = `${callback.origin}${mediaSsoCallbacks[1]}`;
  if (redirectUris[0] !== web || redirectUris[1] !== admin) throw new Error('统一登录回调必须精确登记。');
  if (new Set([callback.origin, identity.origin, login.origin, exchange.origin]).size !== 4)
    throw new Error('统一登录的公开来源必须独立。');
  const previousDataOrigin = (value as Record<string, unknown>)['previousDataOrigin'];
  if (
    previousDataOrigin !== undefined &&
    (https(previousDataOrigin).origin !== previousDataOrigin || previousDataOrigin === url)
  )
    throw new Error('旧同步来源配置无效。');
  return {
    mode: value.mode,
    appId,
    oauthClientId,
    url: identity.origin,
    anonKey,
    loginUrl: login.href,
    exchangeUrl: exchange.href,
    redirectUris: [web, admin],
    ...(typeof previousDataOrigin === 'string' ? { previousDataOrigin } : {})
  };
}

/** 按当前入口选择精确回调，不允许把另一部署环境的配置用于本页面。 */
export function mediaSsoRedirect(config: MediaPlatformSso, surface: MediaSsoSurface, page: URL) {
  const redirectUri = config.redirectUris[surface === 'web' ? 0 : 1];
  if (new URL(redirectUri).origin !== page.origin) throw new Error('统一登录配置不属于当前站点。');
  return redirectUri;
}

type MediaAccess = 'use' | 'admin';

/** 明确不让用：没登录、会话失效、没有权限或组织。断网、超时和 5xx 不是这一类，过一会儿可能就好了。 */
export class MediaAccessRefused extends Error {}

const exchangeFailures: Record<string, string> = {
  app_unavailable: '没有此应用权限，或应用已停用，请联系平台管理员。',
  app_retired: '这个应用已经下架。',
  network_unavailable: '现在连不上平台，请稍后重新登录。',
  session_error: '现在连不上平台，请稍后重新登录。'
};

/** 向平台换会话没成的原因。没列出来的都是授权码过期、用过或不匹配，重新登录就行。 */
export const mediaSsoExchangeFailure = (code: string): string =>
  exchangeFailures[code] ?? '登录回调已失效，请重新登录。';

async function platformRpc(
  config: MediaPlatformSso,
  token: string,
  procedure: string,
  parameters: object,
  send: typeof fetch
) {
  const unavailable = (cause: unknown) => {
    throw new Error('平台授权服务暂不可用。', { cause });
  };
  const response = await send(`${config.url}/rest/v1/rpc/${procedure}`, {
    method: 'POST',
    headers: { apikey: config.anonKey, authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    credentials: 'omit',
    redirect: 'error',
    cache: 'no-store',
    referrerPolicy: 'no-referrer',
    signal: AbortSignal.timeout(5000),
    body: JSON.stringify(parameters)
  }).catch((cause: unknown) => {
    // 只换掉浏览器自己的英文错误；调用方的 send 已经说明过的，它还要按类型显示
    if (cause instanceof TypeError || cause instanceof DOMException) return unavailable(cause);
    throw cause;
  });
  if (response.status === 401 || response.status === 403)
    throw new MediaAccessRefused('已失去此应用权限，请重新登录。');
  if (!response.ok) return unavailable(response.status);
  return (await response.json().catch(unavailable)) as unknown;
}

/**
 * 使用当前应用会话向平台复核角色；业务 API 和 RLS 仍须独立执行授权。
 * 用户端（`use`）还要问 Media 自己：账号在 Media 停用时平台权限还在。
 *
 * @throws MediaAccessRefused 平台明确拒绝；其他错误是一时连不上
 */
export async function checkMediaPlatformAccess(
  config: MediaPlatformSso,
  token: string,
  access: MediaAccess,
  send: typeof fetch = fetch
): Promise<void> {
  const context = await platformRpc(config, token, 'platform_get_tenant_context', {}, send);
  const tenant = context && typeof context === 'object' && 'tenant_id' in context ? context.tenant_id : null;
  if (typeof tenant !== 'string' || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(tenant))
    throw new MediaAccessRefused('请先在平台选择有效组织。');
  const allowed = await platformRpc(
    config,
    token,
    'platform_has_shared_app_permission',
    {
      app_id: config.appId,
      tenant_id: tenant,
      permission: `${config.appId}:workspace:${access}`
    },
    send
  );
  if (allowed !== true) throw new MediaAccessRefused('没有此应用权限，请联系平台管理员。');
  // 后台不用问：停用账号之前必须先撤掉管理角色
  if (access === 'use' && (await platformRpc(config, token, 'media_sso_member_authorized', {}, send)) !== true)
    throw new MediaAccessRefused('账号已停用或没有此应用权限，请联系平台管理员。');
}
