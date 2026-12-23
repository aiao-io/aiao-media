import { Component, inject } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { afterEach, describe, expect, it } from 'vitest';
import { ProductRequestError } from '../product-client';
import { CONSOLE_ACCESS } from './console-access';
import { describeFailure, OpsSession } from './ops-session';
import { fakeAccess } from './testing';

@Component({ template: '<button type="button">扣减积分</button>', providers: [OpsSession] })
class Host {
  readonly session = inject(OpsSession);
}
const request = {
  title: '扣减积分',
  description: '确认后立即生效。',
  facts: [{ label: '账号', value: 'member@example.test' }],
  action: '扣减 20 积分',
  danger: true
};

function mount() {
  const access = fakeAccess();
  TestBed.configureTestingModule({ providers: [{ provide: CONSOLE_ACCESS, useValue: access }] });
  const fixture = TestBed.createComponent(Host);
  document.body.append(fixture.nativeElement);
  fixture.detectChanges();
  const trigger = (fixture.nativeElement as HTMLElement).querySelector('button')!;
  trigger.focus();
  return { access, fixture, trigger, session: fixture.componentInstance.session };
}
const dialog = () => document.querySelector<HTMLElement>('[role="alertdialog"]');
const button = (name: string) =>
  [...dialog()!.querySelectorAll('button')].find(item => item.textContent?.trim() === name)!;

afterEach(() => document.body.replaceChildren());

describe('确认对话框', () => {
  it('列出要核对的内容，有名称和说明，焦点先落在取消上', async () => {
    const { fixture, session } = mount();
    const answer = session.confirm(request);
    await fixture.whenStable();
    const label = (name: string) => document.getElementById(dialog()!.getAttribute(name)!)?.textContent;
    expect(label('aria-labelledby')).toBe('扣减积分');
    expect(label('aria-describedby')).toBe('确认后立即生效。');
    expect(dialog()!.getAttribute('aria-modal')).toBe('true');
    expect(dialog()!.textContent).toContain('member@example.test');
    expect(document.activeElement).toBe(button('取消'));
    button('扣减 20 积分').click();
    expect(await answer).toBe(true);
  });

  it.each(['取消', 'Escape'])('%s 等于没有确认，焦点回到原来的按钮', async way => {
    const { fixture, session, trigger } = mount();
    const answer = session.confirm(request);
    await fixture.whenStable();
    if (way === '取消') button(way).click();
    else document.body.dispatchEvent(new KeyboardEvent('keydown', { key: way, keyCode: 27, bubbles: true }));
    expect(await answer).toBe(false);
    await fixture.whenStable();
    expect(document.activeElement).toBe(trigger);
  });

  it('确认期间换了账号或离开页面，对话框自己关上，不算确认', async () => {
    const { access, fixture, session } = mount();
    const switched = session.confirm(request);
    access.identity.set(null);
    fixture.detectChanges();
    expect(await switched).toBe(false);
    const left = session.confirm(request);
    fixture.destroy();
    expect(await left).toBe(false);
  });
});

describe('失败归类', () => {
  it.each([
    [new ProductRequestError(401, '账号或权限已失效，远程操作已暂停。'), '登录已失效，请重新登录。', true, false],
    [
      new ProductRequestError(403, '账号或权限已失效，远程操作已暂停。'),
      '账号或权限已失效，远程操作已暂停。',
      true,
      false
    ],
    [new ProductRequestError(409, '数据版本已变化，请重试。'), '数据版本已变化，请重试。', false, false],
    [new ProductRequestError(0, '服务没有及时响应，请重试。'), '服务没有及时响应，请重试。', false, true],
    [new ProductRequestError(504, '产品服务暂不可用，原数据保留。'), '产品服务暂不可用，原数据保留。', false, true],
    [new Error('登录已过期，请重新登录。'), '登录已过期，请重新登录。', true, false],
    [new Error('账号服务暂不可用，请重试。'), '账号服务暂不可用，请重试。', false, false],
    [new TypeError('undefined is not a function'), '操作没有完成，请重试。', false, false]
  ] as const)('%s', (error, message, denied, unsettled) => {
    expect(describeFailure(error)).toMatchObject({ message, denied, unsettled });
  });
});
