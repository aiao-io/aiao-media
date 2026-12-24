import type { SpaceTabs } from '@rx-admin-template/collaboration/auth';

/** 旧后台的两页，已经没有了：配置提交和供应商策略。 */
export const RETIRED_SEGMENTS: readonly string[] = ['templates', 'policies'];

/**
 * 关掉这些页面的页签。固定的页签先取消固定，否则关不掉。
 *
 * @param segments - 地址的第一段
 */
export function closeTabsAt(tabs: SpaceTabs, segments: readonly string[]): void {
  for (const tab of tabs.value.tabs.filter(item => segments.includes(item.url.split(/[/?#]/)[1] ?? ''))) {
    if (tab.pinned) tabs.togglePin(tab.key);
    tabs.close(tab.key);
  }
}
