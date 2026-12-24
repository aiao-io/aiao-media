import { routerPath, siteHref } from '@rx-admin-template/collaboration/auth';
import './package-setup';

/** 与浏览器地址打交道的几处都经这里：路由里用的地址不带 `/admin`，整页跳转的要带。 */
export const pageAddress = {
  /** 当前地址换成路由用的写法（路径、查询和片段）。 */
  current: (): string => `${routerPath(window.location.pathname)}${window.location.search}${window.location.hash}`,
  /** 整页打开后台里的一个地址，不留下当前这条历史。 */
  open: (path: string): void => window.location.replace(window.location.origin + siteHref(path)),
  /** 整页打开站外的地址。 */
  leave: (url: string): void => window.location.assign(url),
  reload: (): void => window.location.reload()
};
