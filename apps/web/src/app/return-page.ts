/** 平台统一登录期间暂存的页面。放在标签页自己的存储里，两个标签页同时登录不会互相覆盖。 */
const RETURN_KEY = 'aiao-media-return-v1';

export interface ReturnPage {
  readonly path: string;
  readonly hash: string;
  /** 媒体页里还没提交的文字 */
  readonly text: string;
  /** 首页快捷输入里还没带走的文字，旧版本记下的没有这一项 */
  readonly quickText?: string;
  /** 离开前最后核对过的账号：回来的是别人，文字就不给看。没登录过是 null */
  readonly account: string | null;
}

/** 离开本站之前记下来。浏览器不让存时返回 false。 */
export function keepReturnPage(page: ReturnPage): boolean {
  try {
    sessionStorage.setItem(RETURN_KEY, JSON.stringify(page));
    return true;
  } catch {
    return false;
  }
}

/** 取出记下的页面，只能取一次。浏览器不让读、内容坏了都当成没有记下，不能让页面打不开。 */
export function takeReturnPage(): ReturnPage | null {
  try {
    const kept = sessionStorage.getItem(RETURN_KEY);
    sessionStorage.removeItem(RETURN_KEY);
    return kept ? (JSON.parse(kept) as ReturnPage) : null;
  } catch {
    return null;
  }
}
