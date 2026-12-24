import { isDevMode } from '@angular/core';
import { prepareOfflineShell, type OfflineShellLocation } from '@rx-admin-template/collaboration/offline-shell';

/**
 * 后台自己的离线脚本（`apps/admin/scripts/offline-worker.js`）。协作包自带的那个注册在站点根，会顶掉用户端的。
 *
 * @returns 开发服务器不产出这个脚本，为 false
 */
export const offlineShell = (development = isDevMode()): OfflineShellLocation | false =>
  development ? false : { script: '/admin/offline-worker.js', scope: '/admin/' };

/** 打开后台任何一页都准备好离线用的文件。装不上不影响在线使用；工作台会再确认一次，没成时告诉用户。 */
export async function prepareOffline(development = isDevMode()): Promise<void> {
  const location = offlineShell(development);
  if (location) await prepareOfflineShell(undefined, location).catch(() => undefined);
}
