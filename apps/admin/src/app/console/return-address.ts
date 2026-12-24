import { redirectTarget } from '@rx-admin-template/collaboration/auth';

/** 平台统一登录期间暂存要回去的地址。放在标签页自己的存储里，两个标签页同时登录不会互相覆盖。 */
const RETURN_KEY = 'aiao-media-admin-return-v1';

/** 登录之后要回到哪里。 */
export interface ReturnAddress {
  /** 登录页地址里的 `redirect` 参数 */
  readonly path: string | null;
  /** 停在这一页时退出的账号，由外壳随跳转带到登录页；不是退出来的没有 */
  readonly leftBy?: string;
}

/** 离开本站之前记下来。没有地址也要记，盖掉上一次没用上的。 */
export function keepReturnAddress(address: ReturnAddress): void {
  sessionStorage.setItem(RETURN_KEY, JSON.stringify(address));
}

/** 取出记下的地址，只能取一次。 */
export function takeReturnAddress(): ReturnAddress {
  const kept = sessionStorage.getItem(RETURN_KEY);
  sessionStorage.removeItem(RETURN_KEY);
  return kept ? (JSON.parse(kept) as ReturnAddress) : { path: null };
}

/** 登录成功之后打开哪一页。换了一个人就从首页开始：上一个账号停在哪一页，不带给下一个账号。 */
export function returnTarget({ path, leftBy }: ReturnAddress, userId: string | undefined): string {
  return redirectTarget(leftBy === undefined || leftBy === userId ? path : null);
}
