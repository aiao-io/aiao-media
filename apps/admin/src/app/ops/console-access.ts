import { InjectionToken, type Signal } from '@angular/core';
import type { ProductClient } from '../product-client';

/** `media_console_account()` 返回的角色。 */
export type ConsoleRole = 'admin' | 'merger' | 'editor' | 'reviewer' | 'viewer' | 'custom';

/** 运营页面对外壳的全部依赖。由外壳提供，页面不认识外壳和协作工作台。 */
export interface ConsoleAccess {
  readonly client: ProductClient;
  /** 当前登录的账号，退出后为 null。换账号时页面清空内容并丢掉在途结果。 */
  readonly identity: Signal<{ readonly id: string; readonly email?: string | null } | null>;
  /** 正在核对时为 undefined，没有后台角色时为 null。 */
  readonly role: Signal<ConsoleRole | null | undefined>;
}

export const CONSOLE_ACCESS = new InjectionToken<ConsoleAccess>('CONSOLE_ACCESS');
