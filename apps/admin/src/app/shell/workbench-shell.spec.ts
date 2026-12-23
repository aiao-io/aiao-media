import { createMemoryStorage, visibleWidgets } from '@aiao/rx-admin';
import { describe, expect, it } from 'vitest';
import {
  bindWorkbenchNavigator,
  createWorkbenchShell,
  HEADER_WIDGET_KEYS,
  HIDDEN_WIDGETS,
  isHeaderWidgetKey,
  normalizeSearchPageSize,
  SEARCH_PAGE_SIZE_KEY,
  SHOW_ACCOUNT_KEY,
  SHOW_MENU_TOGGLE_KEY,
  SHOW_SETTINGS_KEY,
  WORKBENCH_STORAGE_PREFIX,
  workbenchShell
} from './workbench-shell';

describe('workbench-shell', () => {
  it('七个主题和旧后台一样，选过的下次打开还在', () => {
    const local = createMemoryStorage();
    const shell = createWorkbenchShell(undefined, { storage: { local }, host: {} });
    expect(shell.theme.options.map(theme => theme.name)).toEqual([
      'light',
      'dark',
      'corporate',
      'business',
      'dracula',
      'nord',
      'emerald'
    ]);
    shell.preferences.setPath('theme.name', 'dracula');
    shell.preferences.flush();
    shell.destroy();
    const restored = createWorkbenchShell(undefined, { storage: { local }, host: {} });
    expect(restored.theme.resolved.value).toBe('dracula');
    restored.destroy();
  });

  it('旧后台留下的模板页和策略页页签，打开时就关掉', () => {
    const storage = { local: createMemoryStorage(), session: createMemoryStorage() };
    const menu = [
      { id: 'templates', label: '模板', route: '/templates' },
      { id: 'policies', label: '策略', route: '/policies' },
      { id: 'users', label: '用户', route: '/users' }
    ];
    const before = createWorkbenchShell(undefined, { host: {}, storage });
    before.setMenu(menu);
    for (const { route } of menu) before.syncRoute(route);
    before.destroy();
    const after = createWorkbenchShell(undefined, { host: {}, storage });
    expect(after.tabs.value.tabs.map(tab => tab.url)).not.toContain('/templates');
    expect(after.tabs.value.tabs.map(tab => tab.url)).not.toContain('/policies');
    after.destroy();
  });

  it('页签键用协作包的 spaceTabKey：「我的修改」页的历史页签 /my-changes/history 与修改页签共用一个页签，点页签回到最近访问的地址（2026-12-11）', () => {
    const shell = createWorkbenchShell(undefined, {
      host: {},
      storage: { local: createMemoryStorage(), session: createMemoryStorage() }
    });
    try {
      shell.setMenu([
        { id: 'space-my-changes', label: '我的修改', route: '/my-changes' },
        { id: 'space-changes', label: '变更请求', route: '/pulls', aliases: ['/pull'] }
      ]);
      shell.syncRoute('/my-changes');
      shell.syncRoute('/pulls');
      shell.syncRoute('/my-changes/history?version=v1');
      expect(shell.tabs.value.tabs.map(tab => [tab.key, tab.url, tab.title])).toEqual([
        ['/my-changes', '/my-changes/history?version=v1', '我的修改'],
        ['/pulls', '/pulls', '变更请求']
      ]);
      expect(shell.tabs.value.activeKey).toBe('/my-changes');
      // 变更请求的每条详情仍各一个页签
      shell.syncRoute('/pull/p1');
      expect(shell.tabs.value.tabs.map(tab => tab.key)).toEqual(['/my-changes', '/pulls', '/pull/p1']);
    } finally {
      shell.destroy();
    }
  });

  it('顶栏只留全局入口：语言、时区、主题、全屏、刷新、锁屏默认收起，偏好里打开语言后它回到顶栏（D-26，ADMIN-US-227 AC#1）', () => {
    expect([...HIDDEN_WIDGETS].sort()).toEqual(['fullscreen', 'language', 'lock', 'refresh', 'theme', 'timezone']);
    const shell = createWorkbenchShell(undefined, { storage: { local: createMemoryStorage() }, host: {} });
    try {
      // 平台部件只剩搜索与偏好入口；模板自己的检查更新、在线成员、通知三个部件排在搜索之后，偏好入口默认最后
      expect(visibleWidgets(shell.preferences.value.widget)).toEqual([
        'search',
        'sync',
        'presence',
        'bell',
        'preferences'
      ]);
      shell.preferences.setPath(
        'widget.hidden',
        shell.preferences.value.widget.hidden.filter(key => key !== 'language')
      );
      expect(visibleWidgets(shell.preferences.value.widget)).toEqual([
        'search',
        'language',
        'sync',
        'presence',
        'bell',
        'preferences'
      ]);
    } finally {
      shell.destroy();
    }
  });

  it('外壳带搜索条数扩展，默认 20；账号菜单、设置按钮与切换导航默认显示', () => {
    expect(workbenchShell.preferences.value.extension[SEARCH_PAGE_SIZE_KEY]).toBe(20);
    expect(workbenchShell.preferences.value.extension[SHOW_ACCOUNT_KEY]).toBe(true);
    expect(workbenchShell.preferences.value.extension[SHOW_SETTINGS_KEY]).toBe(true);
    expect(workbenchShell.preferences.value.extension[SHOW_MENU_TOGGLE_KEY]).toBe(true);
  });

  it('拓展页签的顶栏分组只列三个开关：账号菜单、设置按钮与切换导航；检查更新、在线成员、通知不可隐藏，没有开关', async () => {
    const shell = createWorkbenchShell(undefined, { storage: { local: createMemoryStorage() }, host: {} });
    try {
      const header = shell.drawer.value
        .find(tab => tab.id === 'extension')!
        .sections.find(section => section.title === '顶栏');
      expect(header?.rows.map(row => row.id)).toEqual([
        'extension.showAccount',
        'extension.showSettings',
        'extension.showMenuToggle'
      ]);
      expect(header?.rows.map(row => row.label)).toEqual(['显示账号菜单', '显示设置按钮', '显示切换导航按钮']);
    } finally {
      shell.destroy();
    }
  });

  it('检查更新、在线成员、通知登记为外壳的顶栏部件（2026-12-10 拍板）：排在平台部件之后、设置入口之前，可排序、不可隐藏，名称随语言', async () => {
    expect(HEADER_WIDGET_KEYS).toEqual(['sync', 'presence', 'bell']);
    expect(['sync', 'bell', 'search'].map(isHeaderWidgetKey)).toEqual([true, true, false]);
    const shell = createWorkbenchShell(undefined, { storage: { local: createMemoryStorage() }, host: {} });
    try {
      expect(shell.preferences.value.widget.order.slice(-4)).toEqual(['sync', 'presence', 'bell', 'preferences']);
      expect(shell.widgetCatalog.pinned).toEqual(['preferences', 'sync', 'presence', 'bell']);
      expect(visibleWidgets(shell.preferences.value.widget)).toEqual([
        'search',
        'sync',
        'presence',
        'bell',
        'preferences'
      ]);
      expect(HEADER_WIDGET_KEYS.map(key => shell.widgetInfo(key))).toEqual([
        { label: '同步（检查更新）', pinned: true },
        { label: '在线成员', pinned: true },
        { label: '通知', pinned: true }
      ]);
      // 隐藏记录（比如旧版本留下的）不生效，顺序可以调整并保留
      shell.preferences.update({ widget: { hidden: ['sync', 'lock'] } });
      expect(shell.preferences.value.widget.hidden).not.toContain('sync');
      shell.preferences.setPath('widget.order', [
        'bell',
        ...shell.preferences.value.widget.order.filter(k => k !== 'bell')
      ]);
      expect(visibleWidgets(shell.preferences.value.widget)[0]).toBe('bell');
    } finally {
      shell.destroy();
    }
  });

  it('旧版本留下的显隐开关（showSync、showPresence、showBell）被忽略：三个部件照常显示', () => {
    const local = createMemoryStorage({
      [`${WORKBENCH_STORAGE_PREFIX}.preferences`]: JSON.stringify({
        version: 1,
        values: { extension: { showSync: false, showPresence: false, showBell: false } }
      })
    });
    const shell = createWorkbenchShell(undefined, { storage: { local }, host: {} });
    try {
      expect(visibleWidgets(shell.preferences.value.widget)).toEqual([
        'search',
        'sync',
        'presence',
        'bell',
        'preferences'
      ]);
    } finally {
      shell.destroy();
    }
  });

  it.each([
    [Number.NaN, 20],
    [3, 5],
    [55, 50],
    [7.4, 7],
    [' 30 ', 30],
    ['', 20]
  ])('运行时归一化被篡改的搜索条数 %s 为 %s', (value, expected) => {
    expect(normalizeSearchPageSize(value)).toBe(expected);
  });

  it('跳转延迟绑定到路由器', () => {
    const urls: string[] = [];
    bindWorkbenchNavigator(url => void urls.push(url));
    workbenchShell.navigate('/search');
    expect(urls).toEqual(['/search']);
  });
});
