import { localBillingPreview } from '@aiao-media/api-contracts';
import type { Type } from '@angular/core';
import type { ConsoleRole } from './console-access';

export interface OpsPage {
  /** 相对于后台根地址的路径 */
  readonly segment: string;
  readonly menu: { readonly key: string; readonly label: string; readonly group: '运营' | '开发' };
  /** 没有这个角色时外壳不显示入口；直接打开地址时页面自己也会说明没有权限 */
  readonly role: ConsoleRole;
  readonly load: () => Promise<{ readonly default: Type<unknown> }>;
}

/** 运营页面的登记表，外壳据此生成路由和菜单。页面只依赖 `CONSOLE_ACCESS`，工作台停用时照样能用。 */
export function opsPagesFor(url: URL): readonly OpsPage[] {
  const pages: OpsPage[] = [
    {
      segment: 'users',
      menu: { key: 'users', label: '用户与积分', group: '运营' },
      role: 'admin',
      load: () => import('./users-page')
    },
    {
      segment: 'tasks',
      menu: { key: 'tasks', label: '任务与用量', group: '运营' },
      role: 'admin',
      load: () => import('./tasks-page')
    },
    {
      segment: 'generation-settings',
      menu: { key: 'generation-settings', label: '生成设置', group: '运营' },
      role: 'admin',
      load: () => import('./generation-settings-page')
    },
    {
      segment: 'operations',
      menu: { key: 'operations', label: '操作记录', group: '运营' },
      role: 'admin',
      load: () => import('./operations-page')
    }
  ];
  if (localBillingPreview(url))
    pages.push({
      segment: 'dev-ledger',
      menu: { key: 'dev-ledger', label: '测试账本', group: '开发' },
      role: 'admin',
      load: () => import('./dev-ledger-page')
    });
  return pages;
}

/** 按打开后台时的地址判断一次。站内跳转会丢掉 `?billing=test`，之后再判断入口就会消失。 */
export const OPS_PAGES = opsPagesFor(new URL(location.href));
