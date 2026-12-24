import { AiaoRx, SyncType } from '@aiao/rx';
import type { I18n } from '@aiao/rx-i18n';
import { aiaoRxPluginSearch } from '@aiao/rx-plugin-search';
import { Component, inject, provideZonelessChangeDetection, signal, type WritableSignal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideRouter, Router } from '@angular/router';
import { RouterTestingHarness } from '@angular/router/testing';
import {
  spaceAccessOf,
  type CollaborationOptions,
  type mountCollaboration,
  type TeamDatabaseFactory
} from '@rx-admin-template/collaboration';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ConsoleAccount } from '../console/console-account';
import { collaborationLabels } from '../entities/collaboration-labels';
import { WORKBENCH_SCHEMA_VERSION } from '../entities/workbench-entities';
import { createWorkbenchI18n } from '../i18n/workbench-i18n';
import type { ConsoleRole } from '../ops/console-access';
import SpacePage from './space-page';

const mocks = vi.hoisted(() => ({
  database: { name: 'workbench-database' },
  /** 同步工作台内核的替身：空间库、能否编辑、分支与有没有打开着的分支，随用例调整。 */
  workbench: {
    spaceDatabase: undefined as unknown,
    branchOpen: false,
    canEdit: false,
    /** 内核快照里命令面板读的部分：当前分支（数据记录来源随它重新登记，ADMIN-US-247） */
    state: { branch: null as { id: string } | null },
    listeners: new Set<() => void>()
  },
  /** 授权快照的替身（ADMIN-US-242：写数据与路由的门都查功能权限表），载入模块之后装上。 */
  access: undefined as unknown as (canEdit: boolean) => unknown,
  shell: {
    i18n: undefined as unknown as I18n,
    palette: { registerSource: vi.fn<(source: { id: string; search?: unknown }) => () => void>() }
  },
  offlineShell: { script: '/admin/offline-worker.js', scope: '/admin/' },
  dispose: vi.fn<() => void>(),
  mount: vi.fn<typeof mountCollaboration>(),
  createTeamDatabase: vi.fn<TeamDatabaseFactory>(),
  role: undefined as unknown as WritableSignal<ConsoleRole | null | undefined>
}));
mocks.role = signal<ConsoleRole | null | undefined>(undefined);

vi.mock('@rx-admin-template/collaboration', async importOriginal => {
  const original = await importOriginal<typeof import('@rx-admin-template/collaboration')>();
  return {
    ...original,
    mountCollaboration: mocks.mount,
    // 同步工作台内核的替身：还没进空间，没有空间库；订阅者交出来由用例通知
    defaultSyncWorkbench: () => ({
      get spaceDatabase() {
        return mocks.workbench.spaceDatabase;
      },
      get branchOpen() {
        return mocks.workbench.branchOpen;
      },
      get access() {
        return mocks.access(mocks.workbench.canEdit);
      },
      get state() {
        return mocks.workbench.state;
      },
      subscribe: (listener: () => void) => {
        mocks.workbench.listeners.add(listener);
        return () => mocks.workbench.listeners.delete(listener);
      }
    })
  };
});
// 同内核：授权没变时交出同一个快照（保持稳定的对象引用）
const accessSnapshots = new Map<boolean, unknown>();
mocks.access = canEdit => {
  if (!accessSnapshots.has(canEdit))
    accessSnapshots.set(
      canEdit,
      spaceAccessOf(null, { status: 'known', permissions: canEdit ? ['read', 'edit'] : ['read'] })
    );
  return accessSnapshots.get(canEdit);
};
vi.mock('@aiao/rx-angular', () => ({ useAiaoRx: () => mocks.database }));
// 实体页出口（SpaceDatabase）渲染时用：只翻译出口自己的提示
vi.mock('@aiao/rx-i18n-angular', () => ({ useI18n: () => ({ t: (key: string) => key }) }));
vi.mock('../rx/team-database', () => ({ createTeamDatabase: mocks.createTeamDatabase }));
vi.mock('@rx-admin-template/collaboration/auth', async importOriginal => ({
  ...(await importOriginal<typeof import('@rx-admin-template/collaboration/auth')>()),
  authSession: () => ({})
}));
vi.mock('../shell/offline-shell', () => ({ offlineShell: () => mocks.offlineShell }));
vi.mock('../shell/workbench-shell', () => ({ workbenchShell: mocks.shell }));
// 预取只 import()、不渲染：实体壳与列表页换成空模块，单测不拉进实体列表组件的依赖
vi.mock('./entity-shell', () => ({ default: class {} }));
vi.mock('./entity-list-page', () => ({ default: class {} }));

/** 取最近一次挂载收到的宿主元素与接线选项。 */
function lastMount(): { host: HTMLElement; options: CollaborationOptions } {
  const call = mocks.mount.mock.lastCall;
  if (!call) throw new Error('协作界面尚未挂载');
  const [host, options] = call;
  if (!options) throw new Error('协作界面挂载时没有收到选项');
  return { host, options };
}

/** 创建页面并等首帧渲染完成，此时 afterNextRender 回调已经执行。 */
async function renderPage() {
  const fixture = TestBed.createComponent(SpacePage);
  await fixture.whenStable();
  return fixture;
}

describe('工作台布局接线（ADMIN-US-237）', () => {
  beforeEach(() => {
    mocks.workbench.spaceDatabase = undefined;
    mocks.workbench.branchOpen = false;
    mocks.workbench.canEdit = false;
    mocks.workbench.state = { branch: null };
    mocks.workbench.listeners.clear();
    mocks.shell.i18n = createWorkbenchI18n();
    mocks.shell.palette.registerSource.mockReset();
    mocks.mount.mockReset().mockReturnValue(mocks.dispose);
    mocks.dispose.mockReset();
    mocks.role.set(undefined);
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        provideRouter([{ path: '**', children: [] }]),
        { provide: ConsoleAccount, useValue: { role: mocks.role } }
      ]
    });
  });

  afterEach(() => {
    TestBed.resetTestingModule();
    mocks.shell.i18n.destroy();
  });

  it('首帧渲染后把页面自己的宿主元素交给协作界面', async () => {
    const fixture = await renderPage();
    expect(mocks.mount).toHaveBeenCalledTimes(1);
    const { host } = lastMount();
    expect(host.tagName).toBe('DIV');
    // 宿主在路由的门里（ADMIN-US-242）：门包住协作界面与实体页出口
    const root = fixture.nativeElement as HTMLElement;
    expect(host.parentElement?.parentElement).toBe(root.querySelector('[data-testid="space-access-gate"]'));
    expect(root.querySelector('[data-testid="space-page"]')?.contains(host)).toBe(true);
    expect(host.isConnected).toBe(true);
  });

  it('翻译委托后台的文案运行时，占位参数原样传递；「审计」改叫「协作审计」', async () => {
    await renderPage();
    const { translate } = lastMount().options;
    expect(translate?.('collaboration.未推送 {v0} 条记录', { v0: '2' })).toBe('未推送 2 条记录');
    expect(translate?.('collaboration.审计', {})).toBe('协作审计');
  });

  it('卸载时退订语言变化', async () => {
    const fixture = await renderPage();
    const unsubscribe = lastMount().options.subscribeLanguage?.(vi.fn());
    expect(mocks.shell.i18n.changes$.observed).toBe(true);
    unsubscribe?.();
    fixture.destroy();
    expect(mocks.shell.i18n.changes$.observed).toBe(false);
  });

  it('离线外壳用后台自己的脚本，不用协作包注册在站点根的那一个：它会顶掉用户端的', async () => {
    await renderPage();
    expect(lastMount().options.offlineShell).toBe(mocks.offlineShell);
  });

  it.each([
    ['admin', '/members', true],
    ['admin', '/protection', true],
    ['admin', '/pulls', false],
    ['editor', '/members', false],
    [undefined, '/protection', false]
  ] as const)('%s 打开 %s 时「添加成员」入口：%s', async (role, path, shown) => {
    mocks.role.set(role);
    await TestBed.inject(Router).navigateByUrl(path);
    const fixture = await renderPage();
    const link = (fixture.nativeElement as HTMLElement).querySelector('[data-testid="space-add-member"]');
    expect(link?.getAttribute('href') ?? null).toBe(shown ? '/add-member' : null);
  });

  it('把应用的实体与字段标签交给协作界面', async () => {
    await renderPage();
    expect(lastMount().options.labels).toBe(collaborationLabels);
  });

  it('把本端的团队库工厂交给协作界面', async () => {
    await renderPage();
    expect(lastMount().options.createTeamDatabase).toBe(mocks.createTeamDatabase);
  });
  it('把应用内置的数据模式编号交给协作界面', async () => {
    await renderPage();
    expect(lastMount().options.schemaVersion).toBe(WORKBENCH_SCHEMA_VERSION);
  });

  it('把实体的可见范围交给协作界面：与侧栏同一口径（ADMIN-US-247）', async () => {
    await renderPage();
    expect(lastMount().options.entityVisibility).toEqual({
      namespaces: ['media'],
      access: expect.any(Object)
    });
  });

  it('命令面板的数据记录来源（ADMIN-US-247 AC#4、AC#5）：工作台副本装了搜索才登记；切换分支或权限后重新登记；离开时注销', async () => {
    const unregister = vi.fn();
    mocks.shell.palette.registerSource.mockReset().mockReturnValue(unregister);
    const plain = new AiaoRx({
      dbName: 'space-page-spec-plain',
      entities: [],
      sync: { local: { adapter: 'sqlite-wasm' }, type: SyncType.None }
    });
    const searchable = new AiaoRx({
      dbName: 'space-page-spec-search',
      entities: [],
      sync: { local: { adapter: 'sqlite-wasm' }, type: SyncType.None }
    }).use(aiaoRxPluginSearch);
    const router = TestBed.inject(Router);
    try {
      mocks.workbench.spaceDatabase = plain;
      let fixture = await renderPage();
      expect(mocks.shell.palette.registerSource).not.toHaveBeenCalled();
      fixture.destroy();
      mocks.workbench.spaceDatabase = searchable;
      await router.navigateByUrl('/dashboard');
      fixture = await renderPage();
      expect(mocks.shell.palette.registerSource).toHaveBeenCalledTimes(1);
      expect(mocks.shell.palette.registerSource.mock.lastCall?.[0]).toMatchObject({
        id: 'records',
        groupLabelKey: 'palette.group.records'
      });
      // 内核的其他变化（保存后 ↑N 变了）交出新的、内容相同的授权快照对象：不重新登记，面板里进行中的查询不被中止
      accessSnapshots.clear();
      mocks.workbench.listeners.forEach(listener => listener());
      expect(unregister).not.toHaveBeenCalled();
      expect(mocks.shell.palette.registerSource).toHaveBeenCalledTimes(1);
      mocks.workbench.state = { branch: { id: 'branch-b' } };
      mocks.workbench.listeners.forEach(listener => listener());
      expect(unregister).toHaveBeenCalledTimes(1);
      expect(mocks.shell.palette.registerSource).toHaveBeenCalledTimes(2);
      mocks.workbench.canEdit = true;
      mocks.workbench.listeners.forEach(listener => listener());
      expect(unregister).toHaveBeenCalledTimes(2);
      expect(mocks.shell.palette.registerSource).toHaveBeenCalledTimes(3);
      mocks.workbench.spaceDatabase = undefined;
      mocks.workbench.listeners.forEach(listener => listener());
      expect(unregister).toHaveBeenCalledTimes(3);
      mocks.workbench.spaceDatabase = searchable;
      mocks.workbench.listeners.forEach(listener => listener());
      expect(mocks.shell.palette.registerSource).toHaveBeenCalledTimes(4);
      fixture.destroy();
      expect(unregister).toHaveBeenCalledTimes(4);
      expect(mocks.workbench.listeners.size).toBe(0);
      expect(mocks.shell.i18n.changes$.observed).toBe(false);
    } finally {
      mocks.workbench.spaceDatabase = undefined;
      mocks.workbench.state = { branch: null };
      await plain.destroy();
      await searchable.destroy();
    }
  });

  it('预取实体页和账号菜单要用的工作台库模块：离线时「此设备上的数据」照样能移除副本', async () => {
    await renderPage();
    const { prefetch } = lastMount().options;
    if (!prefetch) throw new Error('缺少预取接线');
    const modules = await prefetch();
    expect(modules).toContain(await import('./entity-shell'));
    expect(modules).toContain(await import('./entity-list-page'));
    expect(modules).toContain(await import('../rx/team-database'));
  });

  it('销毁时释放协作界面，且只释放一次', async () => {
    const fixture = await renderPage();
    expect(mocks.dispose).not.toHaveBeenCalled();

    fixture.destroy();
    expect(mocks.dispose).toHaveBeenCalledTimes(1);
    TestBed.resetTestingModule();
    expect(mocks.dispose).toHaveBeenCalledTimes(1);
  });

  it('首帧渲染前就销毁的页面不会挂载，也不会产生多余的释放', async () => {
    const early = TestBed.createComponent(SpacePage);
    early.destroy();
    const alive = await renderPage();

    expect(mocks.mount).toHaveBeenCalledTimes(1);
    // 宿主在路由的门里（ADMIN-US-242）
    expect(
      (alive.nativeElement as HTMLElement)
        .querySelector('[data-testid="space-access-gate"]')
        ?.contains(lastMount().host)
    ).toBe(true);
    expect(mocks.dispose).not.toHaveBeenCalled();
  });

  it('销毁后重新创建会重新接线，前一次挂载的释放不会重复', async () => {
    const first = await renderPage();
    const firstHost = lastMount().host;
    first.destroy();
    expect(mocks.dispose).toHaveBeenCalledTimes(1);

    await renderPage();
    expect(mocks.mount).toHaveBeenCalledTimes(2);
    expect(lastMount().host).not.toBe(firstHost);
    expect(mocks.dispose).toHaveBeenCalledTimes(1);
  });

  it('分区与变更请求来自站点根下的地址（工作台不进地址）；协作界面经路由桥导航后位置跟着变；段不在路由清单里或页面未交付时替换成第一段', async () => {
    const router = TestBed.inject(Router);
    await router.navigateByUrl('/pull/p1');
    await renderPage();
    const { route } = lastMount().options;
    expect(route.current()).toEqual({ section: 'pulls', changeId: 'p1', search: '' });
    const listener = vi.fn();
    route.subscribe(listener);
    route.navigate('/audit');
    await vi.waitFor(() => expect(route.current().section).toBe('audit'));
    expect(listener).toHaveBeenCalled();
    expect(route.current()).toEqual({ section: 'audit', changeId: null, search: '' });
    // 旧的历史页地址（2026-12-08 并进「我的修改」页）：换成历史页签并带上要定位的版本
    route.navigate('/history?version=v1');
    await vi.waitFor(() => expect(router.url).toBe('/my-changes/history?version=v1'));
    expect(route.current()).toEqual({ section: 'history', changeId: null, search: '?version=v1' });
    route.navigate('/retired');
    await vi.waitFor(() => expect(router.url).toBe('/entities'));
    expect(route.current().section).toBe('entities');
    // 分支页已交付（ADMIN-US-253）：不再替换成第一段
    route.navigate('/audit');
    await vi.waitFor(() => expect(route.current().section).toBe('audit'));
    route.navigate('/branches');
    await vi.waitFor(() => expect(router.url).toBe('/branches'));
    expect(route.current().section).toBe('branches');
  });

  it('「我的修改」页的页签用路径（/my-changes/history，2026-12-11），要定位的版本写在查询里（ADMIN-US-276）：切页签与只换版本都通知协作界面按新地址重绘；地址不变不再通知', async () => {
    const router = TestBed.inject(Router);
    await router.navigateByUrl('/my-changes');
    await renderPage();
    const { route } = lastMount().options;
    const listener = vi.fn();
    route.subscribe(listener);
    route.navigate('/my-changes/history');
    await vi.waitFor(() => expect(listener).toHaveBeenCalledTimes(1));
    expect(router.url).toBe('/my-changes/history');
    expect(route.current()).toEqual({ section: 'history', changeId: null, search: '' });
    route.navigate('/my-changes/history?version=v1');
    await vi.waitFor(() => expect(listener).toHaveBeenCalledTimes(2));
    expect(route.current()).toEqual({ section: 'history', changeId: null, search: '?version=v1' });
    await router.navigateByUrl('/my-changes/history?version=v1', { onSameUrlNavigation: 'reload' });
    expect(listener).toHaveBeenCalledTimes(2);
  });

  it('审计页的筛选写在查询里（ADMIN-US-259 AC#4）：直接打开带筛选的地址，位置带上查询；只换查询时位置里的查询跟着变并通知；去掉筛选后查询为空', async () => {
    const router = TestBed.inject(Router);
    await router.navigateByUrl('/audit?category=members&actor=u-yi');
    await renderPage();
    const { route } = lastMount().options;
    expect(route.current()).toEqual({ section: 'audit', changeId: null, search: '?category=members&actor=u-yi' });
    const listener = vi.fn();
    route.subscribe(listener);
    route.navigate('/audit?category=branches');
    await vi.waitFor(() => expect(listener).toHaveBeenCalledTimes(1));
    expect(route.current().search).toBe('?category=branches');
    route.navigate('/audit');
    await vi.waitFor(() => expect(listener).toHaveBeenCalledTimes(2));
    expect(route.current()).toEqual({ section: 'audit', changeId: null, search: '' });
  });
});

/** 实体页出口里的探针：读出最近的注入器交给它的库名。 */
@Component({ selector: 'app-entity-probe', template: '<p data-testid="entity-probe">{{ name }}</p>' })
class EntityProbe {
  readonly name = inject(AiaoRx).config.dbName;
}

describe('实体页出口的分区门控（ADMIN-US-238）：只有实体分区渲染出口', () => {
  let harness: RouterTestingHarness;
  let database: AiaoRx;
  beforeEach(async () => {
    database = new AiaoRx({
      dbName: 'space-page-spec-team',
      entities: [],
      sync: { local: { adapter: 'sqlite-wasm' }, type: SyncType.None }
    });
    mocks.workbench.spaceDatabase = database;
    mocks.workbench.branchOpen = false;
    mocks.workbench.canEdit = false;
    mocks.workbench.state = { branch: null };
    mocks.workbench.listeners.clear();
    mocks.shell.i18n = createWorkbenchI18n();
    mocks.shell.palette.registerSource.mockReset();
    mocks.mount.mockReset().mockReturnValue(mocks.dispose);
    mocks.dispose.mockReset();
    mocks.role.set(undefined);
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        { provide: ConsoleAccount, useValue: { role: mocks.role } },
        provideRouter([
          { path: 'entities', component: SpacePage, children: [{ path: ':namespace/:name', component: EntityProbe }] },
          { path: '**', component: SpacePage }
        ])
      ]
    });
    harness = await RouterTestingHarness.create();
  });
  afterEach(async () => {
    TestBed.resetTestingModule();
    mocks.workbench.spaceDatabase = undefined;
    mocks.shell.i18n.destroy();
    await database.destroy();
  });

  it('实体分区渲染出口并提供工作台库；变更请求等其他分区不渲染出口', async () => {
    await harness.navigateByUrl('/entities/media/PromptTemplate');
    await harness.fixture.whenStable();
    expect(harness.routeNativeElement?.querySelector('[data-testid="entity-probe"]')?.textContent).toContain(
      'space-page-spec-team'
    );
    await harness.navigateByUrl('/pulls');
    await harness.fixture.whenStable();
    expect(harness.routeNativeElement?.querySelector('[data-testid="entity-probe"]')).toBeNull();
  });
});
