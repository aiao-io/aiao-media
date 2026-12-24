import {
  createAdminShell,
  pickThemes,
  type AdminShell,
  type AdminShellOptions,
  type PreferenceExtension,
  type WidgetDefinition,
  type WidgetKey
} from '@aiao/rx-admin';
import type { AdminIcon } from '@aiao/rx-admin-angular';
import { spaceTabKey } from '@rx-admin-template/collaboration/auth';
import { appConfig, type AppConfig } from '../app-config';
import { closeTabsAt, RETIRED_SEGMENTS } from '../console/console-tabs';
import { createWorkbenchI18n } from '../i18n/workbench-i18n';
import { pageAddress } from './page-address';

/** 工作台偏好、页签等本机存储的键前缀（与同源其他应用隔离）。 */
export const WORKBENCH_STORAGE_PREFIX = appConfig.storagePrefix;

/**
 * 顶栏默认收起的平台部件（D-26 第 1 项，ADMIN-US-227）：顶栏只留全局入口（搜索和同步按钮），时区、主题、
 * 全屏、刷新、锁屏在模板的默认偏好里收起，用户仍可在偏好里打开；主题改在偏好里切换。后台只有中文，语言也收起。
 */
export const HIDDEN_WIDGETS: readonly WidgetKey[] = ['language', 'timezone', 'theme', 'fullscreen', 'refresh', 'lock'];

/** 全文搜索页的每页条数：作为「拓展」偏好注册，演示应用如何接入自己的设置项。 */
export const SEARCH_PAGE_SIZE_KEY = 'searchPageSize';
export const DEFAULT_SEARCH_PAGE_SIZE = 20;

/**
 * 模板自己提供的三个顶栏部件（2026-12-10 拍板）：检查更新（同步组）、在线成员、通知铃铛。它们与平台部件一起在偏好「顶栏部件」列表里
 * 拖动或用上下方向键排序，都不可隐藏，没有各自的显隐开关。键同时是同步槽位的部件名（`SyncSlot` 的 `part`）。
 */
export const HEADER_WIDGET_KEYS = ['sync', 'presence', 'bell'] as const;

/** 模板登记的顶栏部件键。 */
export type HeaderWidgetKey = (typeof HEADER_WIDGET_KEYS)[number];

/** 登记给外壳的顶栏部件：按这个顺序排在平台部件之后，名称词条在 `rx-admin` 命名空间。 */
export const HEADER_WIDGETS: readonly WidgetDefinition[] = HEADER_WIDGET_KEYS.map(key => ({
  key,
  labelKey: `workbench.widget.${key}`,
  pinned: true
}));

/**
 * 判断顶栏部件键是否是模板登记的部件。
 * @param key - 外壳传来的部件键。
 * @returns 是模板登记的部件。
 */
export function isHeaderWidgetKey(key: string): key is HeaderWidgetKey {
  return (HEADER_WIDGET_KEYS as readonly string[]).includes(key);
}

/** 顶栏/侧栏「显示账号菜单」开关的偏好键（2026-12-10 拍板：剩下的顶栏按钮也都能在偏好里配置）。 */
export const SHOW_ACCOUNT_KEY = 'showAccount';

/** 顶栏/侧栏「显示设置按钮」开关的偏好键（同 2026-12-10 拍板）。 */
export const SHOW_SETTINGS_KEY = 'showSettings';

/** 顶栏「显示切换导航按钮」开关的偏好键（同 2026-12-10 拍板）；移动端不受影响。 */
export const SHOW_MENU_TOGGLE_KEY = 'showMenuToggle';

/** 将持久化偏好归一化为搜索插件可接受的整数范围。 */
export function normalizeSearchPageSize(value: unknown): number {
  const candidate =
    typeof value === 'number' ? value
    : typeof value === 'string' && value.trim() ? Number(value)
    : Number.NaN;
  return Number.isFinite(candidate) ? Math.min(50, Math.max(5, Math.round(candidate))) : DEFAULT_SEARCH_PAGE_SIZE;
}

const EXTENSIONS: readonly PreferenceExtension[] = [
  {
    key: SEARCH_PAGE_SIZE_KEY,
    type: 'number',
    labelKey: 'workbench.search.label',
    hintKey: 'workbench.search.hint',
    section: 'search',
    sectionKey: 'workbench.search.section',
    defaultValue: 20,
    min: 5,
    max: 50,
    step: 5
  },
  {
    key: SHOW_ACCOUNT_KEY,
    type: 'switch',
    labelKey: 'workbench.account.label',
    hintKey: 'workbench.account.hint',
    section: 'header',
    sectionKey: 'workbench.header.section',
    defaultValue: true
  },
  {
    key: SHOW_SETTINGS_KEY,
    type: 'switch',
    labelKey: 'workbench.settings.label',
    hintKey: 'workbench.settings.hint',
    section: 'header',
    sectionKey: 'workbench.header.section',
    defaultValue: true
  },
  {
    key: SHOW_MENU_TOGGLE_KEY,
    type: 'switch',
    labelKey: 'workbench.menuToggle.label',
    hintKey: 'workbench.menuToggle.hint',
    section: 'header',
    sectionKey: 'workbench.header.section',
    defaultValue: true
  }
];

let navigator: (url: string) => void = url => pageAddress.open(url);

/**
 * 绑定路由器的跳转函数。路由器要等 `main.ts` 经 `provideRouter` 引导应用时才创建，外壳先于它存在，
 * 因此跳转延迟绑定（由根组件在构造时调用）。
 * @param navigate - 路由器的跳转函数。
 */
export function bindWorkbenchNavigator(navigate: (url: string) => void): void {
  navigator = navigate;
}

/** 按应用配置创建后台外壳；宿主与存储可在测试中隔离。 */
export function createWorkbenchShell(
  config: AppConfig = appConfig,
  environment: Pick<AdminShellOptions<AdminIcon>, 'storage' | 'host'> = {}
): AdminShell<AdminIcon> {
  const i18n = createWorkbenchI18n(config);
  const shell = createAdminShell<AdminIcon>({
    ...environment,
    brand: { title: config.brandTitle, titleKey: 'app.brandTitle', documentTitleKey: 'app.title' },
    i18n,
    navigate: url => navigator(url),
    initialUrl: pageAddress.current(),
    // 「我的修改」页的历史页签（/my-changes/history）与修改页签共用页签栏里的一个页签
    tabKey: spaceTabKey,
    storagePrefix: config.storagePrefix,
    themes: pickThemes(['light', 'dark', 'corporate', 'business', 'dracula', 'nord', 'emerald']),
    defaults: { widget: { hidden: [...HIDDEN_WIDGETS] } },
    extensions: EXTENSIONS,
    widgets: HEADER_WIDGETS
  });
  // 旧后台在这台设备上留下的页签
  closeTabsAt(shell.tabs, RETIRED_SEGMENTS);
  const destroy = shell.destroy;
  shell.destroy = () => {
    destroy();
    i18n.destroy();
  };
  return shell;
}

/** 工作台的后台外壳：主题 / 布局 / 页签 / 快捷键 / 命令面板 / 锁屏全部由它统一管理。 */
export const workbenchShell = createWorkbenchShell();
