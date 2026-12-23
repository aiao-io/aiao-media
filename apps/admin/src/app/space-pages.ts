import type { WorkbenchPage } from './space-pages.types';

export type { WorkbenchPage } from './space-pages.types';

/**
 * 登记进工作台的自定义页面：要等工作台在本机载入成功才能打开。现在没有这样的页面。
 *
 * @remarks 用户、任务、媒体平台这些页面不登记在这里：工作台或命令服务出问题时它们也要能用，见 `console/console-pages.ts`。
 */
export const SPACE_PAGES: readonly WorkbenchPage[] = [];
