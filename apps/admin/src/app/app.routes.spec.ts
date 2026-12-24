import { Component, provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideRouter, Router, RouterOutlet, type Route } from '@angular/router';
import { RouterTestingHarness } from '@angular/router/testing';
import { deliveredSpaceRoutes, retiredSpaceRoutes, workbenchPath } from '@rx-admin-template/collaboration/auth';
import { describe, expect, it } from 'vitest';
import { routes } from './app.routes';
import { ConsoleAccount } from './console/console-account';
import { ConsoleGate } from './console/console-gate';
import { CONSOLE_PAGES, CONSOLE_SEGMENTS } from './console/console-pages';
import { CONSOLE_SESSION } from './console/console-session';
import { EMPTY, fakeConsole } from './console/console.testing';
import { WorkbenchGate } from './console/workbench-gate';
import { orUnreachable } from './shell/workbench-unreachable';

/** 页面的替身：记下创建过哪些页面，带出口好让子路由照样激活。 */
@Component({
  selector: 'app-page-stub',
  imports: [RouterOutlet],
  template: '<i data-testid="page"></i><router-outlet />'
})
class PageStub {}

const guarded = routes.find(route => route.path === '' && route.children)!;
const layer = (component: unknown) => guarded.children!.find(route => route.component === component)!;
const paths = (list: Route[] | undefined) => list?.map(route => route.path);

/** 真实路由表，只把按需加载的页面换成替身；守卫、两道门和重定向都是真的。 */
function stubPages(route: Route, loadWorkbench: () => Promise<unknown>): Route {
  const isWorkbench = route === layer(WorkbenchGate).children?.[0];
  return {
    ...route,
    ...(route.loadComponent && {
      loadComponent:
        isWorkbench ?
          orUnreachable(async () => {
            await loadWorkbench();
            return { default: PageStub };
          })
        : () => PageStub
    }),
    ...(route.path === 'login' && { component: PageStub }),
    ...(route.children && { children: route.children.map(child => stubPages(child, loadWorkbench)) })
  };
}

async function setup({
  installation,
  loadWorkbench = async () => undefined
}: { installation?: typeof EMPTY; loadWorkbench?: () => Promise<unknown> } = {}) {
  const parts = fakeConsole(installation);
  TestBed.configureTestingModule({
    providers: [
      provideZonelessChangeDetection(),
      provideRouter(routes.map(route => stubPages(route, loadWorkbench))),
      { provide: CONSOLE_SESSION, useValue: parts.gate },
      { provide: ConsoleAccount, useValue: parts.account }
    ]
  });
  const harness = await RouterTestingHarness.create();
  const element = harness.fixture.nativeElement as HTMLElement;
  return {
    ...parts,
    async open(url: string) {
      await harness.navigateByUrl(url);
      await harness.fixture.whenStable();
      return TestBed.inject(Router).url;
    },
    settle: () => harness.fixture.whenStable(),
    find: (id: string) => element.querySelector<HTMLElement>(`[data-testid="${id}"]`),
    element
  };
}

describe('路由的先后', () => {
  it('普通页面整层排在工作台前面，兜底在最后', () => {
    const children = guarded.children!;
    expect(children.indexOf(layer(ConsoleGate))).toBeLessThan(children.indexOf(layer(WorkbenchGate)));
    expect(children.at(-1)?.path).toBe('**');
    expect(paths(layer(ConsoleGate).children)).toEqual([...CONSOLE_SEGMENTS]);
  });

  it('普通页面的地址和工作台的段不重名，不会挡住协作包以后加的页面', () => {
    const taken = [...deliveredSpaceRoutes, ...retiredSpaceRoutes].map(route => route.path.split('/')[0]);
    expect(CONSOLE_SEGMENTS.filter(segment => taken.includes(segment))).toEqual([]);
  });

  it('登录、安装、回调、预览和无权限页在守卫和外壳之外', () => {
    expect(paths(routes.slice(0, -1))).toEqual(['login', 'install', 'auth/callback', 'preview', 'no-access']);
    expect(routes.slice(0, -1).every(route => !route.canActivate && !route.canActivateChild)).toBe(true);
    expect(guarded.canActivateChild).toHaveLength(2);
  });
});

describe('打开地址', () => {
  it('首页：工作台启用了是概览，没启用是用户页；查询保留', async () => {
    const { open, signInAs } = await setup();
    await signInAs('admin');
    expect(await open('/?billing=test')).toBe('/dashboard?billing=test');
    await signInAs('admin', false, 'bob');
    expect(await open('/')).toBe('/users');
  });

  it('协作包交付的每个页面都打得开，不被重定向', async () => {
    const { open, signInAs } = await setup();
    await signInAs('editor');
    for (const route of deliveredSpaceRoutes) {
      const address = workbenchPath(
        route.path.replace(':namespace', 'media').replace(':name', 'PromptTemplate').replace(':id', 'p1')
      );
      expect(await open(address), route.path).toBe(address);
    }
  });

  it.each([
    ['/templates', '/entities/media/PromptTemplate'],
    ['/policies', '/dashboard'],
    ['/no/such/page?x=1', '/dashboard?x=1']
  ])('旧地址和不存在的地址 %s → %s', async (from, to) => {
    const { open, signInAs } = await setup();
    await signInAs('admin');
    expect(await open(from)).toBe(to);
  });

  it('媒体平台：能力改由工作台发布之后转到图片模型，看不了它的角色也一样；没改之前照常打开', async () => {
    const { open, find, signInAs } = await setup();
    await signInAs('admin');
    expect(await open('/platforms')).toBe('/platforms');
    expect(find('page')).not.toBeNull();
    await signInAs('admin', true, 'bob', true);
    expect(await open('/platforms?tab=import')).toBe('/entities/media/ImageModel');
    await signInAs('viewer', true, 'carol', true);
    expect(await open('/platforms')).toBe('/entities/media/ImageModel');
  });

  it.each(CONSOLE_SEGMENTS)('没有登录直达 /%s 去登录页，还没初始化去安装页', async segment => {
    const { open, install } = await setup();
    expect(await open(`/${segment}?q=1`)).toBe(`/login?redirect=%2F${segment}%3Fq%3D1`);
    install(EMPTY);
    expect(await open(`/${segment}`)).toBe('/install');
  });
});

describe('工作台或命令服务不可用时', () => {
  it('工作台的代码载入失败：工作台显示说明，普通页面照常打开', async () => {
    const { open, find, signInAs } = await setup({
      loadWorkbench: () => Promise.reject(new TypeError('Failed to fetch dynamically imported module: x'))
    });
    await signInAs('admin');
    await open('/pulls');
    expect(find('space-unavailable')).not.toBeNull();
    for (const url of ['/users', '/credentials']) {
      await open(url);
      expect(find('page'), url).not.toBeNull();
      expect(find('space-unavailable'), url).toBeNull();
    }
  });

  it('工作台没启用：工作台的地址说明一句，不载入它；普通页面照常打开', async () => {
    let loads = 0;
    const { open, find, signInAs } = await setup({ loadWorkbench: async () => void (loads += 1) });
    await signInAs('admin', false);
    await open('/entities/media/PromptTemplate');
    expect(find('workbench-off')?.textContent).toContain('还没有启用');
    expect(find('page')).toBeNull();
    for (const { segment, workbench } of CONSOLE_PAGES) {
      expect(await open(`/${segment}`)).toBe(`/${segment}`);
      // 添加成员和供应商密钥要用到工作台：直接打开地址也说明一句，不给一张提交不了的表单
      expect(find('page') === null, segment).toBe(workbench === true);
      expect(find('workbench-off') !== null, segment).toBe(workbench === true);
    }
    expect(loads).toBeLessThanOrEqual(1);
  });
});

describe('按角色', () => {
  it.each(['merger', 'editor', 'reviewer', 'viewer', 'custom'] as const)(
    '%s 直达只给管理员的地址：地址不变，页面不创建，说明需要管理员',
    async role => {
      const { open, find, signInAs } = await setup();
      await signInAs(role);
      for (const segment of CONSOLE_SEGMENTS) {
        expect(await open(`/${segment}`)).toBe(`/${segment}`);
        expect(find('page'), segment).toBeNull();
        expect(find('console-refused')?.textContent, segment).toContain('需要管理员角色');
      }
    }
  );

  it('没有后台角色的账号哪一页都进不去', async () => {
    const { open, signInAs } = await setup();
    await signInAs(null);
    for (const url of ['/', '/users', '/pulls']) expect(await open(url)).toBe('/no-access');
  });

  it('停在媒体平台上才核对出账号，能力已经改由工作台发布：不显示旧页面，转到图片模型', async () => {
    const { open, find, session, answerWith, account, settle } = await setup();
    answerWith(new Error('服务暂不可用，请重试。'));
    session.become('alice');
    expect(await open('/platforms')).toBe('/platforms');
    answerWith({ role: 'admin', workbench: true, capabilities: true });
    await account.check();
    await settle();
    expect(TestBed.inject(Router).url).toBe('/entities/media/ImageModel');
    expect(find('console-gate')).toBeNull();
  });

  it('核对不出角色时给出原因和重试，重试成功后当场放行', async () => {
    const { open, find, element, session, answerWith, account, settle } = await setup();
    answerWith(new Error('服务暂不可用，请重试。'));
    session.become('alice');
    await open('/users');
    expect(find('page')).toBeNull();
    expect(element.querySelector('[role="alert"]')?.textContent).toBe('服务暂不可用，请重试。');
    answerWith({ role: 'admin', workbench: true });
    element.querySelector<HTMLButtonElement>('button')!.click();
    await account.ready();
    await settle();
    expect(find('page')).not.toBeNull();
  });
});
