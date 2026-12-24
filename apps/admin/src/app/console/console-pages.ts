import type { Type } from '@angular/core';
import type { ConsoleRole } from '../ops/console-access';
import { OPS_PAGES } from '../ops/ops-pages';
import { PLATFORMS_PAGE } from '../platforms/platforms-entry';

/** 添加成员页的地址段。协作包的成员页和主干保护页还没有这个去处，由 `pages/space-page.ts` 补一个入口。 */
export const ADD_MEMBER_SEGMENT = 'add-member';

/** 不属于工作台的页面在侧栏里的分组。 */
export type ConsoleMenuGroup = '能力' | '运营' | '设置' | '开发';

export interface ConsolePage {
  /** 相对于后台根地址的路径，只有一段 */
  readonly segment: string;
  readonly menu: { readonly key: string; readonly label: string; readonly group: ConsoleMenuGroup };
  readonly role: ConsoleRole;
  /** 只在工作台启用之后才有用的页面 */
  readonly workbench?: true;
  /** 图片模型和音视频能力改由工作台发布之后，这一页就没有了，地址转到这里 */
  readonly replacedBy?: string;
  readonly load: () => Promise<{ readonly default: Type<unknown> }>;
}

/**
 * 和工作台并列的普通页面：工作台或命令服务出问题时照样能打开，权限按账号函数返回的角色判断。
 *
 * @remarks 不登记成工作台页面（`space-pages.ts`），那样要等工作台在本机载入成功才能打开。
 */
export const CONSOLE_PAGES: readonly ConsolePage[] = [
  PLATFORMS_PAGE,
  {
    segment: 'credentials',
    menu: { key: 'credentials', label: '供应商密钥', group: '能力' },
    role: 'admin',
    workbench: true,
    load: () => import('../credentials/credentials-page')
  },
  ...OPS_PAGES,
  {
    segment: ADD_MEMBER_SEGMENT,
    menu: { key: 'add-member', label: '添加成员', group: '设置' },
    role: 'admin',
    workbench: true,
    load: () => import('../pages/add-member-page')
  },
  {
    segment: 'account',
    menu: { key: 'account', label: '账户资料', group: '设置' },
    role: 'admin',
    load: () => import('../pages/account-page')
  }
];

export const CONSOLE_SEGMENTS: readonly string[] = CONSOLE_PAGES.map(page => page.segment);

/** 改由工作台发布之后没有了的页面。 */
export const REPLACED_SEGMENTS: readonly string[] = CONSOLE_PAGES.filter(page => page.replacedBy).map(
  page => page.segment
);
