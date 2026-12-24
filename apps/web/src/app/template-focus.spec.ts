import { TestBed } from '@angular/core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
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

describe('焦点在灵感卡片上时核对账号', () => {
  async function rig() {
    vi.spyOn(LocalImageMvp.prototype, 'ngOnInit').mockImplementation(() => undefined);
    TestBed.overrideComponent(LocalImageMvp, { set: { template: '' } });
    const fixture = TestBed.createComponent(LocalImageMvp);
    const component = fixture.componentInstance;
    component.localStatus.set('ready');
    const card = document.createElement('button');
    card.id = `template-card-${component.templates()[0].id}`;
    document.body.append(card);
    vi.mocked(transitionImage).mockImplementation(async (_source, change) => {
      const rendered = change();
      fixture.detectChanges();
      await rendered;
    });
    card.addEventListener('click', event => component.openTemplate(component.templates()[0], event));
    card.click();
    await fixture.whenStable();
    component.workspaceChecking.set(true);
    component.closeTemplate();
    await vi.waitFor(() => expect(document.activeElement).toBe(card));
    return { fixture, component, card };
  }

  it('真的换了副本，页面收起来过，焦点还能回到原卡片', async () => {
    const { fixture, component, card } = await rig();
    await (component as unknown as { leaveWorkspace(): Promise<void> }).leaveWorkspace();
    expect(component.workspaceSwitching()).toBe(true);
    card.blur();
    await fixture.whenStable();
    expect(document.activeElement).toBe(document.body);
    component.workspaceSwitching.set(false);
    component.workspaceChecking.set(false);
    await fixture.whenStable();
    expect(document.activeElement).toBe(card);
  });

  it('还是同一份副本，用户已经点了别处，不把页面拉回卡片', async () => {
    const { fixture, component, card } = await rig();
    card.blur();
    component.workspaceChecking.set(false);
    await fixture.whenStable();
    expect(document.activeElement).toBe(document.body);
  });
});
