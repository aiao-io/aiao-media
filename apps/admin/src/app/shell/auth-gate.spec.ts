import { provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideRouter, type ActivatedRouteSnapshot, type RouterStateSnapshot, type UrlTree } from '@angular/router';
import { describe, expect, it } from 'vitest';
import { ConsoleAccount } from '../console/console-account';
import { CONSOLE_SESSION } from '../console/console-session';
import { EMPTY, fakeConsole, STANDALONE } from '../console/console.testing';
import { ProductRequestError } from '../product-client';
import { isPublicPage, openHome, requireLogin } from './auth-gate';

const url = '/tasks?status=failed';

function setup(installation = STANDALONE as Parameters<typeof fakeConsole>[0]) {
  const parts = fakeConsole(installation);
  TestBed.configureTestingModule({
    providers: [
      provideZonelessChangeDetection(),
      provideRouter([]),
      { provide: CONSOLE_SESSION, useValue: parts.gate },
      { provide: ConsoleAccount, useValue: parts.account }
    ]
  });
  /** 门禁的结果：放行是 true，跳转是地址。 */
  const enter = async (): Promise<true | string> => {
    const result = (await TestBed.runInInjectionContext(() =>
      requireLogin({} as ActivatedRouteSnapshot, { url } as RouterStateSnapshot)
    )) as true | UrlTree;
    return result === true ? result : String(result);
  };
  const home = (queryParams = {}) =>
    String(
      TestBed.runInInjectionContext(() =>
        openHome({ queryParams } as unknown as ActivatedRouteSnapshot, {} as RouterStateSnapshot)
      )
    );
  return { ...parts, enter, home };
}
const login = `/login?redirect=${encodeURIComponent(url)}`;

describe('进后台的门', () => {
  it('还没有初始化的部署去安装页，已经登录也一样', async () => {
    const { enter, session } = setup(EMPTY);
    session.become('alice');
    expect(await enter()).toBe('/install');
  });

  it('没有登录时带着原地址去登录页', async () => {
    const { enter, session } = setup();
    expect(await enter()).toBe(login);
    expect(session.initialized).toBe(1);
  });

  it('读不到安装状态时去登录页，由它重试', async () => {
    expect(await setup(new Error('服务暂不可用')).enter()).toBe(login);
  });

  it.each(['admin', 'editor', 'viewer', 'custom'] as const)('%s 能进后台', async role => {
    const { enter, signInAs } = setup();
    await signInAs(role);
    expect(await enter()).toBe(true);
  });

  it('没有后台角色的账号去无权限页', async () => {
    const { enter, signInAs } = setup();
    await signInAs(null);
    expect(await enter()).toBe('/no-access');
  });

  it('核对时令牌已失效，回登录页', async () => {
    const { enter, session, answerWith } = setup();
    answerWith(new ProductRequestError(401, '登录已失效'));
    session.become('alice');
    expect(await enter()).toBe(login);
  });

  it('一时核对不出角色不挡人，页面自己给重试', async () => {
    const { enter, session, answerWith } = setup();
    answerWith(new Error('连不上'));
    session.become('alice');
    expect(await enter()).toBe(true);
  });

  it('联合部署的登录预发环境只到预览页，不查后台角色', async () => {
    const { enter, session, account } = setup({ ...STANDALONE, preview: true });
    session.become('alice');
    expect(await enter()).toBe('/preview');
    expect(account.role()).toBeUndefined();
  });
});

describe('后台的首页', () => {
  it('工作台启用了去概览，没启用或还不知道去用户页；查询保留', async () => {
    const { home, signInAs } = setup();
    expect(home()).toBe('/users');
    await signInAs('admin', false, 'bob');
    expect(home({ billing: 'test' })).toBe('/users?billing=test');
    await signInAs('admin', true, 'carol');
    expect(home()).toBe('/dashboard');
  });

  it('断网时去概览：只有工作台在本机有数据，用户页要联网', async () => {
    const { home, session, answerWith, account } = setup();
    session.online = false;
    answerWith(new ProductRequestError(0, '连接不上服务，请检查网络后重试。'));
    session.become('alice');
    await account.ready();
    expect(home()).toBe('/dashboard');
  });
});

describe('外壳之外的页面', () => {
  it.each(['/login?redirect=%2Fusers', '/install', '/auth/callback?code=x', '/preview', '/no-access'])(
    '%s 不带外壳',
    address => expect(isPublicPage(address)).toBe(true)
  );
  it.each(['/', '/users', '/entities/media/PromptTemplate', '/logins', '/tasks?next=/login'])('%s 带外壳', address =>
    expect(isPublicPage(address)).toBe(false)
  );
});
