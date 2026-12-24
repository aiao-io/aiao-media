import { inject } from '@angular/core';
import { Router, type CanActivateChildFn, type CanActivateFn } from '@angular/router';
import { canLeaveSpace, loginUrl, workbenchHome } from '@rx-admin-template/collaboration/auth';
import { ConsoleAccount } from '../console/console-account';
import { CONSOLE_SESSION } from '../console/console-session';

/** 登录页地址：门禁与账号菜单共用协作包的同一条拼法。 */
export { loginUrl };

/** 登录守卫与外壳之外的页面。退出或换账号时它们自己处理，不会被带去登录页。 */
export const PUBLIC_SEGMENTS: readonly string[] = ['login', 'install', 'auth', 'preview', 'no-access'];

/** 路由地址是不是登录守卫之外的页面。 */
export const isPublicPage = (url: string): boolean => PUBLIC_SEGMENTS.includes(url.split(/[/?#]/)[1] ?? '');

/**
 * 全站登录门禁（外壳路由的 `canActivateChild`）：依次看装没装好、登没登录、有没有后台角色，缺哪样就去哪页。
 *
 * @remarks 读不到安装状态按未登录处理，登录页会重试并显示原因。角色一时核对不出来（数据库连不上）时放行，由页面自己给出重试，
 * 不能因此把已登录的人挡在外面。
 */
export const requireLogin: CanActivateChildFn = async (_route, state) => {
  const router = inject(Router);
  const gate = inject(CONSOLE_SESSION);
  const { session } = gate;
  const account = inject(ConsoleAccount);
  const installation = await gate.load().catch(() => null);
  if (!installation) return router.parseUrl(loginUrl(state.url));
  if (!installation.status.initialized) return router.parseUrl('/install');
  await session.initialize().catch(() => undefined);
  if (!session.user) return router.parseUrl(loginUrl(state.url));
  if (installation.preview) return router.parseUrl('/preview');
  await account.ready();
  // 核对时令牌被拒会当场退出
  if (!session.user) return router.parseUrl(loginUrl(state.url));
  return account.role() === null ? router.parseUrl('/no-access') : true;
};

/**
 * 后台的首页，排在 {@link requireLogin} 之后：工作台启用了是概览，没启用或还不知道时是用户页，它不依赖工作台。
 * 断网时反过来：不知道启用没有也去概览，只有工作台在本机有数据。保留查询参数：本机测试模式靠它打开。
 */
export const openHome: CanActivateFn = ({ queryParams }) => {
  const workbench = inject(ConsoleAccount).workbench() ?? !inject(CONSOLE_SESSION).session.online;
  return inject(Router).createUrlTree([workbench ? workbenchHome : '/users'], { queryParams });
};

/**
 * 离开工作台的拦截（外壳路由的 `canActivateChild`，排在登录门禁之后，ADMIN-US-237 AC#8）：工作台里的编辑界面还有未保存的输入时，
 * 后退离开工作台与工作台里换页都不放行，留在原地。
 */
export const requireSpaceLeave: CanActivateChildFn = (_route, state) => canLeaveSpace(state.url);
