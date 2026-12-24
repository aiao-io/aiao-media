import { createMemoryStorage } from '@aiao/rx-admin';
import { closeSpaceTabs } from '@rx-admin-template/collaboration/auth';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildSpaceMenu } from '../shell/workbench-menu';
import { createWorkbenchShell } from '../shell/workbench-shell';
import { CONSOLE_SEGMENTS } from './console-pages';
import { closeTabsAt } from './console-tabs';

describe('关页签', () => {
  let shell: ReturnType<typeof createWorkbenchShell>;
  const urls = () => shell.tabs.value.tabs.map(tab => tab.url);
  beforeEach(() => {
    shell = createWorkbenchShell(undefined, {
      host: {},
      storage: { local: createMemoryStorage(), session: createMemoryStorage() }
    });
    // 外壳只给菜单里有的地址开页签
    shell.setMenu([
      ...buildSpaceMenu(
        { status: 'known', permissions: ['read', 'edit', 'comment', 'review', 'merge', 'manage'] },
        { role: 'admin', workbench: true, capabilities: false }
      ),
      { id: 'archive', label: '名字相近', route: '/users-archive' }
    ]);
  });
  afterEach(() => shell.destroy());

  it('退出或换账号时，运营、账户这些普通页面的页签和工作台的一起关掉，固定过的也关', () => {
    for (const url of ['/entities/media/PromptTemplate', '/users?q=a@example.test', '/tasks', '/account', '/platforms'])
      shell.syncRoute(url);
    shell.tabs.togglePin(shell.tabs.value.tabs.find(tab => tab.url === '/tasks')!.key);
    closeSpaceTabs(shell.tabs);
    // 协作包只认识自己的页面，剩下的要后台自己关
    expect(urls()).toContain('/users?q=a@example.test');
    closeTabsAt(shell.tabs, CONSOLE_SEGMENTS);
    for (const segment of ['users', 'tasks', 'account', 'platforms', 'entities'])
      expect(urls().filter(url => url.startsWith(`/${segment}`))).toEqual([]);
  });

  it('只按地址的第一段比，不误关名字相近的页面', () => {
    shell.syncRoute('/users-archive');
    closeTabsAt(shell.tabs, ['users']);
    expect(urls()).toContain('/users-archive');
  });
});
