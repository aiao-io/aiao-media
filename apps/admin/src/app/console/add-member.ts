import type { RoleId } from '@rx-admin-template/collaboration';
import { ProductRequestError, type ProductAuthorization, type ProductClient } from '../product-client';
import type { ConsoleUser } from '../product-client-console';

/** 数据库函数在错误的 DETAIL 里给出的原因。 */
const REASONS: Readonly<Record<string, string>> = {
  workbench_inactive: '协作工作台还没有启用，现在不能添加成员。',
  email_unverified: '这个账号的邮箱还没有验证，验证之后才能加为成员。',
  account_disabled: '这个账号已经停用，恢复之后才能加为成员。',
  platform_permission_missing: '这个账号在平台上没有媒体的管理权限，先在平台授权。',
  already_member: '这个账号已经是成员，到「成员与权限」调整角色。'
};

/** 按邮箱或账号标识找可以加为成员的账号，最多十个。停用的也列出来，页面上说明为什么选不了。 */
export async function findCandidates(client: ProductClient, search: string): Promise<readonly ConsoleUser[]> {
  return (await client.consoleUsers({ search, status: '', candidates: true }, { page: 1, limit: 10 })).rows;
}

/**
 * 把已有账号加为成员（数据库函数 `media_console_add_member`，不经命令服务）。
 *
 * @remarks 六项权限按协作包的角色预设给出，用到时才加载。请求不走 `ProductClient`：它不带出 DETAIL，而拒绝的原因全在那里。
 * 没有收到回应时不能当成失败，先看成员页再重试；重复提交会得到「已经是成员」，不会加两次。
 */
export async function addMember(access: ProductAuthorization, target: string, role: RoleId): Promise<void> {
  const { rolePresets } = await import('@rx-admin-template/collaboration');
  const response = await fetch(`${access.config.url}/rest/v1/rpc/media_console_add_member`, {
    method: 'POST',
    cache: 'no-store',
    credentials: 'omit',
    redirect: 'error',
    referrerPolicy: 'no-referrer',
    signal: AbortSignal.timeout(15000),
    headers: {
      apikey: access.config.anonKey,
      authorization: `Bearer ${access.session.access_token}`,
      'content-type': 'application/json'
    },
    body: JSON.stringify({ p_target: target, p_permissions: rolePresets[role] })
  }).catch(() => null);
  if (!response) throw new Error('没有收到服务的回应，可能已经添加。请先到「成员与权限」核对，再决定要不要重试。');
  if (response.ok) return;
  const { details } = (await response.json().catch(() => ({}))) as { details?: string | null };
  throw new ProductRequestError(
    response.status,
    REASONS[details ?? ''] ??
      (response.status === 401 || response.status === 403 ? '没有权限添加成员，只有管理员可以。'
      : response.status === 404 ? '这个账号不存在，可能已被删除。'
      : '没有添加成功，请重试。')
  );
}
