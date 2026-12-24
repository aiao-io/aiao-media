import { Component, provideZonelessChangeDetection, type Type } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideRouter, Router } from '@angular/router';
import { RouterTestingHarness } from '@angular/router/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ConsoleAccount } from '../console/console-account';
import { CONSOLE_SESSION } from '../console/console-session';
import { EMPTY, fakeConsole, JOINT, STANDALONE } from '../console/console.testing';
import { InstallationUnreachable, type Installation } from '../console/installation';
import { ProductRequestError } from '../product-client';
import { pageAddress } from '../shell/page-address';
import AuthCallbackPage from './auth-callback-page';
import InstallPage from './install-page';
import LoginPage from './login-page';
import NoAccessPage from './no-access-page';
import PreviewPage from './preview-page';

@Component({ selector: 'app-elsewhere', template: '<p>别的页面</p>' })
class Elsewhere {}

const PAGES: [string, Type<unknown>][] = [
  ['login', LoginPage],
  ['install', InstallPage],
  ['auth/callback', AuthCallbackPage],
  ['preview', PreviewPage],
  ['no-access', NoAccessPage]
];

async function setup(installation: Installation | Error = STANDALONE, extra: Record<string, unknown> = {}) {
  const parts = fakeConsole(installation);
  Object.assign(parts.gate, extra);
  const open = vi.spyOn(pageAddress, 'open').mockImplementation(() => undefined);
  const leave = vi.spyOn(pageAddress, 'leave').mockImplementation(() => undefined);
  TestBed.configureTestingModule({
    providers: [
      provideZonelessChangeDetection(),
      provideRouter([...PAGES.map(([path, component]) => ({ path, component })), { path: '**', component: Elsewhere }]),
      { provide: CONSOLE_SESSION, useValue: parts.gate },
      { provide: ConsoleAccount, useValue: parts.account }
    ]
  });
  const harness = await RouterTestingHarness.create();
  const element = harness.fixture.nativeElement as HTMLElement;
  const settle = async () => {
    await new Promise(resolve => setTimeout(resolve));
    await harness.fixture.whenStable();
  };
  return {
    ...parts,
    open,
    leave,
    element,
    settle,
    async visit(url: string) {
      await harness.navigateByUrl(url);
      await settle();
    },
    url: () => TestBed.inject(Router).url,
    button: (text: string) =>
      [...element.querySelectorAll('button')].find(item => item.textContent?.trim() === text) ?? null,
    async fill(values: Record<string, string>) {
      for (const [name, value] of Object.entries(values)) {
        const input = element.querySelector<HTMLInputElement>(`[name="${name}"]`)!;
        input.value = value;
        input.dispatchEvent(new Event('input'));
      }
      await settle();
    },
    async submit() {
      element.querySelector('form')!.dispatchEvent(new Event('submit'));
      await settle();
    }
  };
}

afterEach(() => {
  sessionStorage.clear();
  vi.restoreAllMocks();
});

describe('登录页', () => {
  it('邮箱密码登录后整页打开原来要去的地址', async () => {
    const signIn = vi.fn(async () => session.become('alice'));
    const { session, visit, fill, submit, open, element } = await setup(STANDALONE, { signIn });
    await visit('/login?redirect=%2Ftasks%3Fstatus%3Dfailed');
    expect(element.textContent).toContain('管理员登录');
    expect(document.title).toBe('管理员登录 · Aiao Media');
    await fill({ email: 'owner@example.test', password: 'password' });
    await submit();
    expect(signIn).toHaveBeenCalledWith('owner@example.test', 'password');
    expect(open).toHaveBeenCalledExactlyOnceWith('/tasks?status=failed');
  });

  it.each(['https://evil.example', '//evil.example'])('跳转目标 %s 不是后台里的页面就回首页', async target => {
    const { session, visit, open } = await setup();
    session.become('alice');
    await visit(`/login?redirect=${encodeURIComponent(target)}`);
    expect(open).toHaveBeenCalledExactlyOnceWith('/');
  });

  it.each([
    ['alice', '/operations'],
    ['bob', '/']
  ])('alice 退出之后 %s 登录，打开 %s：上一个账号停在哪一页不带给下一个账号', async (next, target) => {
    const { session, settle, open } = await setup();
    await TestBed.inject(Router).navigateByUrl('/login?redirect=%2Foperations', { state: { leftBy: 'alice' } });
    await settle();
    session.become(next);
    expect(open).toHaveBeenCalledExactlyOnceWith(target);
  });

  it('登录失败显示原因，可以再试', async () => {
    const signIn = vi.fn(async () => Promise.reject(new Error('邮箱或密码不正确。')));
    const { visit, fill, submit, element, open, button } = await setup(STANDALONE, { signIn });
    await visit('/login');
    await fill({ email: 'owner@example.test', password: 'wrong' });
    await submit();
    expect(element.querySelector('.alert')?.textContent).toContain('邮箱或密码不正确。');
    expect(button('登录后台')?.disabled).toBe(false);
    expect(open).not.toHaveBeenCalled();
  });

  it('别的标签页登录了，这一页也接着走', async () => {
    const { session, visit, open } = await setup();
    await visit('/login');
    session.become('alice');
    expect(open).toHaveBeenCalledExactlyOnceWith('/');
  });

  it('还没初始化去安装页', async () => {
    const { visit, url } = await setup(EMPTY);
    await visit('/login');
    expect(url()).toBe('/install');
  });

  it('读不到安装状态时说明原因，重新检查成功后出现登录表单', async () => {
    const { visit, element, install, button, settle } = await setup(new Error('服务暂不可用，请重试。'));
    await visit('/login');
    expect(element.textContent).toContain('服务暂不可用，请重试。');
    expect(element.querySelector('form')).toBeNull();
    install(STANDALONE);
    button('重新检查')!.click();
    await settle();
    expect(element.querySelector('form')).not.toBeNull();
  });

  it('联合部署只有平台统一登录；别的标签页登录了，也整页打开原来要去的地址', async () => {
    const startPlatformLogin = vi.fn(async () => 'https://login.example.test/start');
    const { visit, element, button, settle, leave, open, session, url } = await setup(JOINT, { startPlatformLogin });
    await visit('/login?redirect=%2Fusers');
    expect(element.querySelector('form')).toBeNull();
    button('前往平台统一登录')!.click();
    await settle();
    expect(leave).toHaveBeenCalledExactlyOnceWith('https://login.example.test/start');
    session.become('alice');
    await settle();
    expect(open).toHaveBeenCalledExactlyOnceWith('/users');
    expect(url()).toBe('/login?redirect=%2Fusers');
  });
});

describe('断网时的登录页', () => {
  const network = (onLine: boolean) => vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(onLine);

  it.each([
    ['独立部署', STANDALONE],
    ['联合部署', JOINT]
  ])('%s：说明要联网，不给填了也登录不了的表单；没恢复时重新检查还停在这里', async (_case, installation) => {
    const { session, visit, element, button, settle } = await setup(installation);
    session.online = false;
    network(false);
    await visit('/login');
    expect(element.textContent).toContain('联网后才能登录');
    expect(element.querySelector('form')).toBeNull();
    expect(button('前往平台统一登录')).toBeNull();
    button('重新检查')!.click();
    await settle();
    expect(session.reconnects).toBeGreaterThan(0);
    expect(element.textContent).toContain('联网后才能登录');
  });

  it('联网以后重新检查：登录还有效就接着打开原来的页面，否则给出表单', async () => {
    const { session, visit, element, button, settle, open } = await setup();
    session.online = false;
    network(false);
    await visit('/login?redirect=%2Ftasks');
    network(true);
    button('重新检查')!.click();
    await settle();
    expect(element.querySelector('form')).not.toBeNull();
    expect(open).not.toHaveBeenCalled();
    session.online = false;
    session.renewed = 'alice';
    await session.reconnect();
    expect(open).toHaveBeenCalledExactlyOnceWith('/tasks');
  });

  it('网络恢复时自己再检查一次', async () => {
    const { visit, element, install, settle } = await setup(new InstallationUnreachable());
    await visit('/login');
    expect(element.textContent).toContain('连接不上服务，请检查网络后重试。');
    install(STANDALONE);
    window.dispatchEvent(new Event('online'));
    await settle();
    expect(element.querySelector('form')).not.toBeNull();
  });
});

describe('首次安装页', () => {
  it('装好之后带着提示去登录页，密码和密钥不留在表单里', async () => {
    const post = vi.fn<typeof fetch>(async () => {
      install(STANDALONE);
      return Response.json({ ok: true });
    });
    vi.stubGlobal('fetch', post);
    const { visit, fill, submit, install, url, element } = await setup(EMPTY);
    await visit('/install');
    await fill({
      email: 'owner@example.test',
      password: 'long-test-password',
      confirmation: 'long-test-password',
      bootstrapSecret: 'one-time'
    });
    await submit();
    expect(post).toHaveBeenCalledOnce();
    expect(JSON.parse(post.mock.calls[0][1]?.body as string)).toEqual({
      email: 'owner@example.test',
      password: 'long-test-password',
      bootstrapSecret: 'one-time'
    });
    expect(url()).toBe('/login');
    expect(element.textContent).toContain('初始化完成，请使用管理员账号登录。');
    vi.unstubAllGlobals();
  });

  it('两次密码不一致不提交', async () => {
    const post = vi.fn();
    vi.stubGlobal('fetch', post);
    const { visit, fill, submit, element } = await setup(EMPTY);
    await visit('/install');
    await fill({
      email: 'a@example.test',
      password: 'long-test-password',
      confirmation: 'other',
      bootstrapSecret: 'x'
    });
    await submit();
    expect(element.textContent).toContain('两次输入的密码不一致。');
    expect(post).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  });

  it('已经装好的部署直接去登录页', async () => {
    const { visit, url } = await setup();
    await visit('/install');
    expect(url()).toBe('/login');
  });
});

describe('没有后台权限', () => {
  it('显示服务端给的原因，并退出这个账号', async () => {
    const { visit, session, account, answerWith, element, url } = await setup();
    answerWith({ role: null });
    session.become('alice');
    await account.ready();
    await visit('/no-access');
    expect(url()).toBe('/no-access');
    expect(session.exits).toEqual(['logout']);
    expect(element.textContent).toContain('没有后台权限');
    expect(element.textContent).toContain('这个账号不是后台成员。');
    expect(element.textContent).toContain('加为成员');
    expect(element.querySelector('a')?.getAttribute('href')).toBe('/login');
  });

  it('平台拒绝的只说平台给的原因，不让他去找人加为成员', async () => {
    const { visit, session, account, answerWith, element } = await setup();
    answerWith(new ProductRequestError(403, '当前账号没有有效组织。'));
    session.become('alice');
    await account.ready();
    await visit('/no-access');
    expect(element.textContent).toContain('当前账号没有有效组织。');
    expect(element.textContent).toContain('已经退出登录');
    expect(element.textContent).not.toContain('加为成员');
  });

  it('本机已经退出、通知服务器失败时照样说明原因', async () => {
    const { visit, session, account, answerWith, element } = await setup();
    answerWith({ role: null });
    session.become('alice');
    await account.ready();
    vi.spyOn(session, 'logout').mockImplementation(async () => {
      session.become(null);
      throw new Error('Failed to fetch');
    });
    await visit('/no-access');
    expect(element.textContent).toContain('这个账号不是后台成员。');
    expect(element.textContent).toContain('已经退出登录');
    expect(element.querySelector('a')?.getAttribute('href')).toBe('/login');
  });

  it('有权限的人直接打开这个地址，回后台，不退出', async () => {
    const { visit, session, signInAs, url } = await setup();
    await signInAs('viewer');
    await visit('/no-access');
    expect(url()).toBe('/');
    expect(session.exits).toEqual([]);
  });

  it('刷新或从收藏打开时先恢复会话再核对：有权限的人回后台，不说他已经退出', async () => {
    const { visit, session, url } = await setup();
    session.stored = 'alice';
    await visit('/no-access');
    expect(url()).toBe('/');
    expect(session.exits).toEqual([]);
    expect(session.user?.id).toBe('alice');
  });

  it('刷新或从收藏打开时，没有权限的账号真的退出之后才说已经退出', async () => {
    const { visit, session, answerWith, element, settle, url } = await setup();
    session.stored = 'alice';
    answerWith(new ProductRequestError(403, '没有此应用权限，请联系平台管理员。'));
    let leave!: () => void;
    const logout = vi.spyOn(session, 'logout').mockReturnValue(new Promise<void>(resolve => (leave = resolve)));
    await visit('/no-access');
    expect(logout).toHaveBeenCalledOnce();
    expect(element.textContent).toContain('正在核对权限');
    expect(element.textContent).not.toContain('已经退出登录');
    leave();
    await settle();
    expect(element.textContent).toContain('没有此应用权限，请联系平台管理员。');
    expect(element.textContent).toContain('已经退出登录');
    expect(url()).toBe('/no-access');
  });

  it.each([
    ['没有登录', null, STANDALONE],
    ['一时核对不出角色', 'alice', STANDALONE],
    ['登录预发环境不查角色', 'alice', { ...JOINT, preview: true }]
  ])('%s时不下结论，交给后台的登录守卫', async (_name, stored, installation) => {
    const { visit, session, answerWith, url } = await setup(installation);
    session.stored = stored;
    answerWith(new Error('服务暂不可用，请重试。'));
    await visit('/no-access');
    expect(url()).toBe('/');
    expect(session.exits).toEqual([]);
  });
});

describe('平台登录的回调和预发预览', () => {
  it('回调成功进后台；失败把原因带到登录页', async () => {
    const completePlatformLogin = vi.fn(async () => undefined);
    const first = await setup(JOINT, { completePlatformLogin });
    await first.visit('/auth/callback?code=once');
    expect(completePlatformLogin).toHaveBeenCalledOnce();
    expect(first.url()).toBe('/');

    completePlatformLogin.mockRejectedValueOnce(new Error('登录回调已失效，请重新登录。'));
    await first.visit('/auth/callback?code=twice');
    expect(first.url()).toBe('/login');
    expect(first.element.textContent).toContain('登录回调已失效，请重新登录。');
  });

  describe('登录前要去的页面', () => {
    /** 从登录页去平台再回来。跳转是整页的，页面里的状态都不在了，只剩这个标签页的存储。 */
    async function roundTrip(login: string, state?: Record<string, unknown>) {
      const completePlatformLogin = vi.fn(async () => session.become('alice'));
      const parts = await setup(JOINT, {
        startPlatformLogin: async () => 'https://login.example.test/start',
        completePlatformLogin
      });
      const { session, visit, settle, button } = parts;
      const depart = async (address: string) => {
        await TestBed.inject(Router).navigateByUrl(address, { state });
        await settle();
        button('前往平台统一登录')!.click();
        await settle();
      };
      await depart(login);
      return { ...parts, completePlatformLogin, depart, comeBack: () => visit('/auth/callback?code=once') };
    }

    it('登录回来接着打开它，只用一次', async () => {
      const { comeBack, url } = await roundTrip('/login?redirect=%2Foperations%3Fpage%3D2');
      await comeBack();
      expect(url()).toBe('/operations?page=2');
      await comeBack();
      expect(url()).toBe('/');
    });

    it('不是后台里的地址就回首页', async () => {
      const { comeBack, url } = await roundTrip('/login?redirect=%2F%2Fevil.example');
      await comeBack();
      expect(url()).toBe('/');
    });

    it('没带地址再登录一次，不会用上一次留下的', async () => {
      const { depart, comeBack, url } = await roundTrip('/login?redirect=%2Foperations');
      await depart('/login');
      await comeBack();
      expect(url()).toBe('/');
    });

    it('登录没有完成时地址留在登录页上，再登录一次还能回去', async () => {
      const { completePlatformLogin, comeBack, url, button, settle, element } = await roundTrip(
        '/login?redirect=%2Foperations'
      );
      completePlatformLogin.mockRejectedValueOnce(new Error('登录回调已失效，请重新登录。'));
      await comeBack();
      expect(url()).toBe('/login?redirect=%2Foperations');
      expect(element.textContent).toContain('登录回调已失效，请重新登录。');
      button('前往平台统一登录')!.click();
      await settle();
      await comeBack();
      expect(url()).toBe('/operations');
    });

    it.each([
      ['alice', '/operations'],
      ['bob', '/']
    ])('%s 停在那一页时退出，alice 登录回来打开 %s：不把上一个人停留的页面带给下一个人', async (leftBy, target) => {
      const { comeBack, url } = await roundTrip('/login?redirect=%2Foperations', { leftBy });
      await comeBack();
      expect(url()).toBe(target);
    });
  });

  it.each([
    [null, '/login', ''],
    ['bob', '/preview', 'bob@example.test']
  ])('预览页开着时会话在别处变成 %s，页面跟着变，不留着上一个人的邮箱', async (next, address, email) => {
    const { visit, session, element, settle, url } = await setup({ ...JOINT, preview: true });
    session.become('alice');
    await visit('/preview');
    expect(element.textContent).toContain('alice@example.test');
    session.become(next);
    await settle();
    expect(url()).toBe(address);
    expect(element.textContent).not.toContain('alice@example.test');
    expect(element.textContent).toContain(email);
  });

  describe('预览页每次打开都向平台核对权限', () => {
    const PREVIEW = { ...JOINT, preview: true };
    const verified = '平台管理员身份已验证';

    it.each([
      [403, '没有此应用权限，请联系平台管理员。'],
      [401, '登录已失效，请重新登录。']
    ])('恢复的会话被拒绝（%s）：退出，去登录页说明原因', async (status, reason) => {
      const authorization = vi.fn(async () => Promise.reject(new ProductRequestError(status, reason)));
      const { visit, session, element, url } = await setup(PREVIEW, { authorization });
      session.stored = 'alice';
      await visit('/preview');
      expect(session.exits).toEqual(['logout']);
      expect(url()).toBe('/login');
      expect(element.textContent).toContain(reason);
      expect(element.textContent).not.toContain(verified);
    });

    it('平台连不上：不说已验证，不显示账号，也不退出；重试成功才显示', async () => {
      const authorization = vi.fn(async () => ({}));
      authorization.mockRejectedValue(new ProductRequestError(0, '连接不上服务，请检查网络后重试。'));
      const { visit, session, element, button, settle, url } = await setup(PREVIEW, { authorization });
      session.stored = 'alice';
      await visit('/preview');
      expect(element.textContent).toContain('连接不上服务，请检查网络后重试。');
      expect(element.textContent).not.toMatch(new RegExp(`${verified}|alice@example.test`));
      expect([url(), session.user?.id, session.exits.length]).toEqual(['/preview', 'alice', 0]);
      authorization.mockResolvedValue({});
      button('重试')!.click();
      await settle();
      expect(element.textContent).toContain(verified);
      expect(element.textContent).not.toContain('连接不上服务');
    });

    it('核对期间换了账号，上一个账号的结果不算数', async () => {
      let refuse!: (error: Error) => void;
      const authorization = vi.fn(async () => ({}));
      authorization.mockReturnValueOnce(new Promise((_resolve, reject) => (refuse = reject)));
      const { visit, session, element, settle } = await setup(PREVIEW, { authorization });
      session.stored = 'alice';
      await visit('/preview');
      expect(element.textContent).toContain('正在核对权限');
      session.become('bob');
      await settle();
      refuse(new ProductRequestError(403, '没有此应用权限，请联系平台管理员。'));
      await settle();
      expect(session.exits).toEqual([]);
      expect(element.textContent).toContain('bob@example.test');
    });
  });

  it('预发环境只显示已验证的身份，可以退出', async () => {
    const { visit, session, element, button, settle, url } = await setup({ ...JOINT, preview: true });
    session.become('alice');
    await visit('/preview');
    expect(element.textContent).toContain('平台管理员身份已验证');
    expect(element.textContent).toContain('alice@example.test');
    button('退出后台会话')!.click();
    await settle();
    expect(session.exits).toEqual(['logout']);
    expect(url()).toBe('/login');
  });

  it('不是预发环境时没有预览页', async () => {
    const { visit, session, url } = await setup(JOINT);
    session.become('alice');
    await visit('/preview');
    expect(url()).toBe('/');
  });
});
