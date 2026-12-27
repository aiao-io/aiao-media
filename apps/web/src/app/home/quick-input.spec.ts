import { TestBed } from '@angular/core/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { QuickInput } from './quick-input';

async function rig(text = '') {
  const fixture = TestBed.createComponent(QuickInput);
  fixture.componentRef.setInput('text', text);
  const opened = vi.fn();
  fixture.componentInstance.opened.subscribe(opened);
  fixture.detectChanges();
  await fixture.whenStable();
  const element = fixture.nativeElement as HTMLElement;
  const input = element.querySelector('textarea')!;
  const press = (init: KeyboardEventInit = {}) => {
    const event = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true, ...init });
    input.dispatchEvent(event);
    return event.defaultPrevented;
  };
  return { component: fixture.componentInstance, element, input, opened, press };
}
afterEach(() => TestBed.resetTestingModule());

describe('首页快捷输入', () => {
  it('写的字和粘贴的换行原样交出去，不截断', async () => {
    const r = await rig();
    r.input.value = `第一段\n第二段${'长'.repeat(3000)}`;
    r.input.dispatchEvent(new Event('input'));
    expect(r.component.text()).toBe(r.input.value);
    expect(r.input.hasAttribute('maxlength')).toBe(false);
  });

  it('读屏软件能念出是什么；浏览器刷新后不自动填回来', async () => {
    const r = await rig();
    expect(r.input.getAttribute('aria-label')).toBe('描述你想要的图片');
    expect(r.input.getAttribute('autocomplete')).toBe('off');
  });

  it('按回车、Ctrl/⌘ + 回车和点按钮都打开创作页，回车不留在文字里', async () => {
    const r = await rig('雨后的山谷');
    expect([r.press(), r.press({ ctrlKey: true }), r.press({ metaKey: true })]).toEqual([true, true, true]);
    r.element.querySelector('button')!.click();
    expect(r.opened).toHaveBeenCalledTimes(4);
    expect(r.component.text()).toBe('雨后的山谷');
  });

  it('按住回车不放只算一次；Shift + 回车是换行；别的键不管', async () => {
    const r = await rig('雨后的山谷');
    expect(r.press({ repeat: true })).toBe(true);
    expect(r.press({ shiftKey: true })).toBe(false);
    expect(r.press({ key: 'a' })).toBe(false);
    expect(r.opened).not.toHaveBeenCalled();
  });

  it.each([
    ['组字中', { isComposing: true }],
    // Safari 先通知选字结束，再发这一次按键
    ['Safari 选完字的那一次', { keyCode: 229 }]
  ])('输入法%s按回车只选字，不离开首页', async (_name, init) => {
    const r = await rig('雨后');
    expect(r.press(init)).toBe(false);
    expect(r.opened).not.toHaveBeenCalled();
  });
});
