import { inject } from '@angular/core';
import { Router, type RedirectFunction, type Route, type Routes } from '@angular/router';
import { deliveredSpaceRoutes, retiredSpaceRoutes } from '@rx-admin-template/collaboration/auth';
import { ConsoleGate } from './console/console-gate';
import { CONSOLE_PAGES } from './console/console-pages';
import { WorkbenchGate } from './console/workbench-gate';
import LoginPage from './pages/login-page';
import { openHome, requireLogin, requireSpaceLeave } from './shell/auth-gate';
import { orUnreachable } from './shell/workbench-unreachable';
import { SPACE_PAGES } from './space-pages';

/** 回到后台的首页，保留查询。`redirectTo` 的字符串写法不带原地址的查询，所以用函数返回完整的地址树。 */
export const consoleIndex: RedirectFunction = ({ queryParams }) => inject(Router).createUrlTree(['/'], { queryParams });

/**
 * 实体壳与实体列表页（库由工作台布局的出口组件提供，ADMIN-US-238）：取不到分包时换成说明页（{@link orUnreachable}）。
 */
const entityRoutes = (): Route => ({
  path: 'entities',
  loadComponent: orUnreachable(() => import('./pages/entity-shell')),
  children: [{ path: ':namespace/:name', loadComponent: orUnreachable(() => import('./pages/entity-list-page')) }]
});

/** 工作台里页面已交付的段。 */
const workbenchSegments = deliveredSpaceRoutes.filter(route => route.section !== 'entities');

export const routes: Routes = [
  // 登录守卫和后台外壳之外的页面。登录页随入口一起加载，其余按需加载
  { path: 'login', component: LoginPage },
  { path: 'install', loadComponent: () => import('./pages/install-page') },
  { path: 'auth/callback', loadComponent: () => import('./pages/auth-callback-page') },
  { path: 'preview', loadComponent: () => import('./pages/preview-page') },
  { path: 'no-access', loadComponent: () => import('./pages/no-access-page') },
  {
    path: '',
    canActivateChild: [requireLogin, requireSpaceLeave],
    children: [
      { path: '', pathMatch: 'full', canActivate: [openHome], children: [] },
      // 普通页面必须排在工作台前面：工作台或命令服务出问题时它们也要能打开
      {
        path: '',
        component: ConsoleGate,
        children: CONSOLE_PAGES.map(page => ({ path: page.segment, loadComponent: orUnreachable(page.load) }))
      },
      // 旧后台的地址：模板搬进了工作台，供应商策略没有了
      { path: 'templates', redirectTo: '/entities/media/PromptTemplate' },
      {
        path: '',
        component: WorkbenchGate,
        children: [
          // 工作台（ADMIN-US-237，D-25：一个部署一个工作台，占用站点根下的业务路由）：工作台布局挂协作界面、重新提供工作台库；
          // 段由协作包的路由清单生成，只收录页面已交付的段。工作台的分包取不到时换成说明页（AC#5）
          {
            path: '',
            loadComponent: orUnreachable(() => import('./pages/space-page')),
            children: [
              // 实体页（ADMIN-US-238）：库由工作台布局的出口组件重新提供（工作台库）
              entityRoutes(),
              ...workbenchSegments.map(route => ({ path: route.path, children: [] })),
              // 下线的段（ADMIN-US-265：通知并进顶栏铃铛）：旧地址转到清单给出的页面
              ...retiredSpaceRoutes.map(route => ({ path: route.path, redirectTo: route.redirect })),
              // 登记进工作台的自定义页面（ADMIN-US-242 AC#6）：站点根下的 /<段名>，渲染在工作台库的出口里
              ...SPACE_PAGES.map(page => ({ path: page.segment, loadComponent: orUnreachable(page.load) }))
            ]
          }
        ]
      },
      // 兜底，必须排在最后
      { path: '**', redirectTo: consoleIndex }
    ]
  }
];
