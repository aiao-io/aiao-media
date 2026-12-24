import { Component, provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { RouterTestingHarness } from '@angular/router/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ProductRequestError } from '../product-client';
import { ConsoleAccount } from './console-account';
import { ConsoleGate } from './console-gate';
import { fakeConsole } from './console.testing';
import { followNetwork } from './reconnect';

@Component({ selector: 'app-opened', template: '<p>页面内容</p>' })
class Opened {}

const offline = new ProductRequestError(0, '连接不上服务，请检查网络后重试。');

/** 断网时打开用户页；`network` 换成在线并让浏览器发出事件。 */
async function open(error: Error = offline) {
  const parts = fakeConsole();
  const { account, session, answerWith } = parts;
  const onLine = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
  const stop = followNetwork(session as never, account);
  cleanups.push(stop);
  session.online = false;
  answerWith(error);
  session.become('alice');
  await account.ready();
  TestBed.configureTestingModule({
    providers: [
      provideZonelessChangeDetection(),
      provideRouter([{ path: '', component: ConsoleGate, children: [{ path: 'users', component: Opened }] }]),
      { provide: ConsoleAccount, useValue: account }
    ]
  });
  const harness = await RouterTestingHarness.create();
  const element = harness.fixture.nativeElement as HTMLElement;
  const settle = async () => {
    await new Promise(resolve => setTimeout(resolve));
    await harness.fixture.whenStable();
  };
  await harness.navigateByUrl('/users');
  await settle();
  return {
    ...parts,
    element,
    settle,
    async network() {
      onLine.mockReturnValue(true);
      window.dispatchEvent(new Event('online'));
      await settle();
    },
    async retry() {
      [...element.querySelectorAll('button')].find(item => item.textContent?.trim() === '重试')!.click();
      await settle();
    }
  };
}
const cleanups: (() => void)[] = [];

afterEach(() => {
  for (const stop of cleanups.splice(0)) stop();
  vi.restoreAllMocks();
});

describe('断网时打开运营页', () => {
  it('说明哪一页要联网，给重试；重试成功就打开', async () => {
    const { element, retry, answerWith } = await open();
    expect(element.textContent).toContain('「用户与积分」要联网才能打开');
    expect(element.textContent).not.toContain('页面内容');
    await retry();
    expect(element.textContent).toContain('「用户与积分」要联网才能打开');
    answerWith({ role: 'admin', workbench: true });
    await retry();
    expect(element.textContent).toContain('页面内容');
  });

  it('网络恢复后先确认登录，再自己打开，不用点重试', async () => {
    const { element, network, answerWith, session } = await open();
    answerWith({ role: 'admin', workbench: true });
    await network();
    expect(session.reconnects).toBe(1);
    expect(element.textContent).toContain('页面内容');
  });

  it('服务器报错不说成断网', async () => {
    const { element } = await open(new ProductRequestError(503, '产品服务暂不可用，原数据保留。'));
    expect(element.textContent).toContain('产品服务暂不可用，原数据保留。');
    expect(element.textContent).not.toContain('要联网');
  });
});

describe('网络恢复', () => {
  it('已经核对过角色、登录也确认过的不再问', async () => {
    const { account, session, signInAs } = fakeConsole();
    await signInAs('admin');
    const check = vi.spyOn(account, 'check');
    cleanups.push(followNetwork(session as never, account));
    window.dispatchEvent(new Event('online'));
    await Promise.resolve();
    expect([session.reconnects, check.mock.calls.length]).toEqual([0, 0]);
  });
});
