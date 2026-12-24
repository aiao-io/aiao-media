import type { I18n } from '@aiao/rx-i18n';
import { provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import type { AccountMenuOptions } from '@rx-admin-template/collaboration/auth';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ConsoleAccount } from '../console/console-account';
import { fakeConsole } from '../console/console.testing';
import { createWorkbenchI18n } from '../i18n/workbench-i18n';
import { createTeamDatabase } from '../rx/team-database';
import { AccountMenu } from './account-menu';

const mocks = vi.hoisted(() => ({
  shell: { i18n: undefined as unknown as I18n, navigate: vi.fn<(url: string) => void>() },
  dispose: vi.fn<() => void>(),
  mount: vi.fn<(host: HTMLElement, options: AccountMenuOptions) => () => void>()
}));

vi.mock('@rx-admin-template/collaboration/auth', async importOriginal => ({
  ...(await importOriginal<typeof import('@rx-admin-template/collaboration/auth')>()),
  mountAccount: mocks.mount
}));
vi.mock('./workbench-shell', () => ({ workbenchShell: mocks.shell }));

/** 取最近一次挂载收到的宿主元素与选项。 */
function lastMount(): { host: HTMLElement; options: AccountMenuOptions } {
  const call = mocks.mount.mock.lastCall;
  if (!call) throw new Error('账号菜单尚未挂载');
  return { host: call[0], options: call[1] };
}

describe('顶栏的账号菜单（ADMIN-US-237 AC#12）', () => {
  let parts: ReturnType<typeof fakeConsole>;
  beforeEach(() => {
    mocks.shell.i18n = createWorkbenchI18n();
    mocks.shell.navigate.mockReset();
    mocks.mount.mockReset().mockReturnValue(mocks.dispose);
    mocks.dispose.mockReset();
    parts = fakeConsole();
    TestBed.configureTestingModule({
      providers: [provideZonelessChangeDetection(), { provide: ConsoleAccount, useValue: parts.account }]
    });
  });
  afterEach(() => {
    TestBed.resetTestingModule();
    mocks.shell.i18n.destroy();
  });

  async function render() {
    const fixture = TestBed.createComponent(AccountMenu);
    await fixture.whenStable();
    return fixture;
  }

  it('本机工作台库已下线（ADMIN-US-267）：「此设备上的数据」只给工作台库的移除入口，没有本机数据的入口', async () => {
    await render();
    const { options } = lastMount();
    expect(Object.keys(options)).not.toContain('localDataPath');
    expect(Object.keys(options.deviceData ?? {})).toEqual(['teamDatabase']);
    expect(await options.deviceData!.teamDatabase!()).toBe(createTeamDatabase);
  });

  it('侧栏模式：placement 是 sidebar，触发器带侧栏样式', async () => {
    const fixture = TestBed.createComponent(AccountMenu);
    fixture.componentRef.setInput('sidebar', true);
    await fixture.whenStable();
    expect(lastMount().options.placement).toBe('sidebar');
    expect(lastMount().host.classList.contains('workbench-account-trigger')).toBe(true);
  });

  it('顶栏模式（缺省）：placement 是 header，触发器没有侧栏样式', async () => {
    await render();
    expect(lastMount().options.placement).toBe('header');
    expect(lastMount().host.classList.contains('workbench-account-trigger')).toBe(false);
  });

  it('跳转经外壳，当前地址不带 /admin，保留查询与片段', async () => {
    await render();
    const { options } = lastMount();
    options.navigate('/login?redirect=%2F');
    expect(mocks.shell.navigate).toHaveBeenCalledWith('/login?redirect=%2F');
    history.replaceState(null, '', '/admin/tasks?status=failed#row');
    expect(options.currentUrl()).toBe('/tasks?status=failed#row');
    history.replaceState(null, '', '/');
  });

  it('MEDIA-US-207 AC1、AC2：管理员有名称时给出名称，没有时为空，由菜单显示邮箱', async () => {
    await parts.signInAs('admin');
    const fixture = await render();
    const { options } = lastMount();
    expect(options.displayName?.()).toBeNull();
    const redraw = vi.fn();
    const stop = options.subscribeDisplayName?.(redraw);
    await fixture.whenStable();
    redraw.mockClear();
    parts.account.displayName.set('小明');
    await fixture.whenStable();
    expect(redraw).toHaveBeenCalled();
    expect(options.displayName?.()).toBe('小明');
    stop?.();
    redraw.mockClear();
    parts.account.displayName.set('小红');
    await fixture.whenStable();
    expect(redraw).not.toHaveBeenCalled();
  });

  it('MEDIA-US-207 AC3：只有管理员的菜单里有「账户详情」', async () => {
    await parts.signInAs('admin');
    await render();
    const { options } = lastMount();
    expect(options.links?.()).toEqual([{ label: '账户详情', url: '/account' }]);
    await parts.signInAs('editor', true, 'bob');
    expect(options.links?.()).toEqual([]);
  });

  it('MEDIA-US-207 AC1、AC3：真的菜单里有名称、邮箱和「账户详情」，链接带 /admin', async () => {
    const { mountAccount, setBasePath } = await vi.importActual<typeof import('@rx-admin-template/collaboration/auth')>(
      '@rx-admin-template/collaboration/auth'
    );
    setBasePath('/admin/');
    mocks.mount.mockImplementation((host, options) => mountAccount(host, { ...options, session: parts.gate.session }));
    await parts.signInAs('admin');
    parts.account.displayName.set('小明');
    const fixture = TestBed.createComponent(AccountMenu);
    fixture.componentRef.setInput('sidebar', true);
    document.body.append(fixture.nativeElement);
    await fixture.whenStable();
    const menu = (fixture.nativeElement as HTMLElement).querySelector('[data-testid="account-menu"]');
    expect(menu?.querySelector('summary')?.textContent).toContain('小明');
    expect(menu?.textContent).toContain('alice@example.test');
    const link = menu?.querySelector('[data-testid="account-link"]');
    expect(link?.textContent?.trim()).toBe('账户详情');
    expect(link?.getAttribute('href')).toBe('/admin/account');
    fixture.nativeElement.remove();
  });

  it('销毁时释放菜单', async () => {
    const fixture = await render();
    fixture.destroy();
    expect(mocks.dispose).toHaveBeenCalledTimes(1);
  });
});
