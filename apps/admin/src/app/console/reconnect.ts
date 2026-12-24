import type { AuthSession } from '@rx-admin-template/collaboration/auth';
import type { ConsoleAccount } from './console-account';

/**
 * 网络恢复时把断网期间没做成的补上：先联网确认登录，再核对后台角色。
 *
 * @remarks 工作台打开时协作包自己会重连；停在运营页或登录页时没有人做这件事，页面会一直停在「要联网」。
 * @returns 停止跟随
 */
export function followNetwork(session: AuthSession, account: ConsoleAccount): () => void {
  const resume = async () => {
    if (!session.online) await session.reconnect();
    if (account.identity()) await account.ready();
  };
  window.addEventListener('online', resume);
  return () => window.removeEventListener('online', resume);
}
