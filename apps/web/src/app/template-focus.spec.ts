import { TestBed } from '@angular/core/testing';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { transitionImage } from './image-view-transition';
import { LocalImageMvp } from './local-image-mvp';
import { cacheFixtureCatalog } from './template-catalog.fixture';

vi.mock('./image-view-transition', () => ({ transitionImage: vi.fn() }));

beforeEach(() => cacheFixtureCatalog());
afterEach(() => {
  TestBed.resetTestingModule();
  localStorage.clear();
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
  const trigger = document.createElement('button');
  const another = document.createElement('button');
  document.body.append(trigger, another);
  let update!: () => Promise<HTMLImageElement | null>;
  vi.mocked(transitionImage).mockImplementation((_source, change) => {
    update = change;
    return Promise.resolve();
  });
  trigger.addEventListener('click', event => component.openTemplate(component.templates()[0], event));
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

it('等待工作区恢复时用户已选其他控件，不再补焦到卡片', async () => {
  vi.spyOn(LocalImageMvp.prototype, 'ngOnInit').mockImplementation(() => undefined);
  TestBed.overrideComponent(LocalImageMvp, { set: { template: '' } });
  const fixture = TestBed.createComponent(LocalImageMvp);
  const component = fixture.componentInstance;
  component.localStatus.set('ready');
  const card = document.createElement('button');
  const another = document.createElement('button');
  document.body.append(card, another);
  vi.mocked(transitionImage).mockImplementation(async (_source, change) => {
    const rendered = change();
    fixture.detectChanges();
    await rendered;
  });
  card.addEventListener('click', event => component.openTemplate(component.templates()[0], event));
  card.click();
  await fixture.whenStable();
  component.workspaceSwitching.set(true);
  component.closeTemplate();
  await fixture.whenStable();
  expect(document.activeElement).not.toBe(card);
  another.focus();
  component.workspaceSwitching.set(false);
  await fixture.whenStable();
  expect(document.activeElement).toBe(another);
});
