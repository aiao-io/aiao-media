import { TestBed } from '@angular/core/testing';
import { afterEach, expect, it, vi } from 'vitest';
import { transitionImage } from './image-view-transition';
import { LocalImageMvp } from './local-image-mvp';

vi.mock('./image-view-transition', () => ({ transitionImage: vi.fn() }));

afterEach(() => {
  TestBed.resetTestingModule();
  document.body.replaceChildren();
  vi.restoreAllMocks();
});

it.each([
  { title: '关闭模板的图片过渡结束后恢复原卡片焦点', renderBeforeOpening: false },
  { title: '打开图片过渡等待渲染时不丢失原卡片，关闭后仍能恢复焦点', renderBeforeOpening: true }
])('$title', async ({ renderBeforeOpening }) => {
  vi.spyOn(LocalImageMvp.prototype, 'ngOnInit').mockImplementation(() => undefined);
  TestBed.overrideComponent(LocalImageMvp, { set: { template: '' } });
  const fixture = TestBed.createComponent(LocalImageMvp);
  const component = fixture.componentInstance;
  // 卡片按模板 id 标识（data-template-id），关闭后按 id 重新定位，不依赖打开时捕获的节点。
  const trigger = document.createElement('button');
  trigger.dataset['templateId'] = component.templates()[0].id;
  const another = document.createElement('button');
  document.body.append(trigger, another);
  let update!: () => Promise<HTMLImageElement | null>;
  vi.mocked(transitionImage).mockImplementation((_source, change) => {
    update = change;
    return Promise.resolve();
  });
  trigger.addEventListener('click', () => component.openTemplate(component.templates()[0]));
  trigger.click();
  if (renderBeforeOpening) fixture.detectChanges();
  const shown = update();
  fixture.detectChanges();
  await shown;
  let finish!: () => void;
  vi.mocked(transitionImage).mockImplementation((_source, change) => {
    update = change;
    return new Promise(resolve => (finish = resolve));
  });

  component.closeTemplate();
  const hidden = update();
  fixture.detectChanges();
  await hidden;
  another.focus();
  expect(document.activeElement).toBe(another);
  finish();

  await vi.waitFor(() => expect(document.activeElement).toBe(trigger));
});

// 关闭时如果正在切换本机工作区（<main> 处于 hidden + inert，浏览器拒绝聚焦），切换结束前不还焦点，
// 结束后按模板 id 找到卡片还焦点；不预先捕获节点，所以关闭期间卡片被重建也能找到。
it('关闭模板时正在切换工作区：切换结束后才按模板 id 把焦点还给卡片', async () => {
  vi.spyOn(LocalImageMvp.prototype, 'ngOnInit').mockImplementation(() => undefined);
  TestBed.overrideComponent(LocalImageMvp, { set: { template: '' } });
  const fixture = TestBed.createComponent(LocalImageMvp);
  const component = fixture.componentInstance;
  const template = component.templates()[0];
  const card = () => {
    const element = document.createElement('button');
    element.dataset['templateId'] = template.id;
    return element;
  };
  const opened = card();
  const elsewhere = document.createElement('button');
  document.body.append(opened, elsewhere);
  vi.mocked(transitionImage).mockImplementation(async (_source, change) => {
    const pending = change();
    fixture.detectChanges();
    await pending;
  });
  opened.addEventListener('click', () => component.openTemplate(template));
  opened.click();
  await fixture.whenStable();

  component.workspaceSwitching.set(true);
  component.closeTemplate();
  await fixture.whenStable();
  // 关闭期间卡片被重新渲染：原节点已不在文档里，同一个模板换了新节点。
  const rebuilt = card();
  opened.replaceWith(rebuilt);
  elsewhere.focus();
  fixture.detectChanges();
  await fixture.whenStable();
  expect(document.activeElement).toBe(elsewhere);

  component.workspaceSwitching.set(false);
  fixture.detectChanges();
  await fixture.whenStable();
  expect(document.activeElement).toBe(rebuilt);
});
