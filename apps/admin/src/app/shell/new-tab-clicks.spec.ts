import { Component, provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { describe, expect, it, vi } from 'vitest';
import { NewTabClicks } from './new-tab-clicks';

@Component({ selector: 'rx-admin-layout', template: '<ng-content />' })
class LayoutProbe {}

@Component({
  selector: 'app-clicks-host',
  imports: [LayoutProbe, NewTabClicks],
  template: `<rx-admin-layout appNewTabClicks>
    <a href="/admin/pull/p1"><span>变更请求</span></a>
    <button type="button">合并</button>
  </rx-admin-layout>`
})
class ClicksHost {}

/** 协作包的写法：链接自己处理点击，取消浏览器的默认动作，再在当前页跳转。 */
async function setup() {
  TestBed.configureTestingModule({ providers: [provideZonelessChangeDetection()] });
  const fixture = TestBed.createComponent(ClicksHost);
  const host = fixture.nativeElement as HTMLElement;
  document.body.append(host);
  await fixture.whenStable();
  const navigate = vi.fn((event: Event) => event.preventDefault());
  host.querySelector('a')!.addEventListener('click', navigate);
  host.querySelector('button')!.addEventListener('click', navigate);
  // 测试页面自己不能被链接带走
  const stay = (event: Event) => event.preventDefault();
  window.addEventListener('click', stay, { capture: true });
  const click = (selector: string, init: MouseEventInit = {}) =>
    host.querySelector(selector)!.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, ...init }));
  return {
    navigate,
    click,
    done: () => {
      window.removeEventListener('click', stay, { capture: true });
      fixture.destroy();
    }
  };
}

describe('按住修饰键点链接，交给浏览器开新标签页', () => {
  it.each([{ ctrlKey: true }, { metaKey: true }, { shiftKey: true }])('%o：链接自己的点击处理不执行', async init => {
    const { navigate, click, done } = await setup();
    click('a span', init);
    expect(navigate).not.toHaveBeenCalled();
    done();
  });

  it('普通点击照旧，按钮也不受影响', async () => {
    const { navigate, click, done } = await setup();
    click('a span');
    click('button', { ctrlKey: true });
    expect(navigate).toHaveBeenCalledTimes(2);
    done();
  });
});
