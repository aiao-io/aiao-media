import { createFilmProject, createFilmShot, type FilmProject } from '@aiao-media/domain/film';
import { TestBed } from '@angular/core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { stubCanvas, uuid } from './film-fixture';
import type { FilmImage } from './film-images';
import { FilmPreview } from './film-preview';

const ready: FilmImage = {
  status: 'ready',
  url: 'blob:a',
  picture: { source: {} as CanvasImageSource, width: 100, height: 100 }
};
const film = (...texts: string[]): FilmProject => ({
  ...createFilmProject(
    uuid(0),
    texts.map((text, n) => ({ ...createFilmShot(uuid(n + 1), uuid(100 + n)), text, durationMs: 1000 }))
  ),
  style: 'plain'
});

describe('成片预览', () => {
  let frames: FrameRequestCallback[];
  let context: ReturnType<typeof stubCanvas>;
  beforeEach(() => {
    frames = [];
    context = stubCanvas();
    vi.stubGlobal('requestAnimationFrame', (run: FrameRequestCallback) => frames.push(run));
    vi.stubGlobal('cancelAnimationFrame', () => (frames = []));
  });
  afterEach(() => {
    TestBed.resetTestingModule();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  function rig(project: FilmProject, images: [string, FilmImage][]) {
    const fixture = TestBed.createComponent(FilmPreview);
    fixture.componentRef.setInput('project', project);
    fixture.componentRef.setInput('images', new Map(images));
    TestBed.flushEffects();
    fixture.detectChanges();
    const element: HTMLElement = fixture.nativeElement;
    /** 让画面走到第几毫秒。 */
    const tick = (now: number) => {
      for (const run of frames.splice(0)) run(now);
      fixture.detectChanges();
    };
    const button = (name: string) => element.querySelector<HTMLButtonElement>(`button[aria-label="${name}"]`);
    return { fixture, component: fixture.componentInstance, element, tick, button };
  }
  const both: [string, FilmImage][] = [
    [uuid(100), ready],
    [uuid(101), ready]
  ];

  it('画布按画幅给 1080p，画出当前镜头，并用文字说明在放什么', () => {
    const { element } = rig({ ...film('第一句', '第二句'), frame: '9:16' }, both);
    const canvas = element.querySelector('canvas')!;
    expect([canvas.width, canvas.height]).toEqual([1080, 1920]);
    expect(canvas.getAttribute('aria-label')).toBe('第 1 个镜头：第一句');
    expect(context.fillText.mock.calls.at(-1)?.[0]).toBe('第一句');
    expect(element.textContent).toContain('0.0 / 2.0 秒');
  });

  it('播放按时间走，放完停在最后一帧，再点从头放', () => {
    const { component, element, tick, button } = rig(film('第一句', '第二句'), both);
    button('播放')!.click();
    tick(5000);
    tick(5500);
    expect(component.frame()).toBe(15);
    tick(6500);
    expect(component.frame()).toBe(45);
    expect(element.querySelector('canvas')!.getAttribute('aria-label')).toBe('第 2 个镜头：第二句');
    expect(button('暂停')).not.toBeNull();
    tick(7000);
    expect([component.frame(), component.playing(), frames.length]).toEqual([59, false, 0]);
    button('播放')!.click();
    expect(component.frame()).toBe(0);
  });

  it('下一张图片还没读好时停着等，不放空画面，也不跳过', () => {
    const { fixture, component, element, tick, button } = rig(film('第一句', '第二句'), [
      [uuid(100), ready],
      [uuid(101), { status: 'loading' }]
    ]);
    button('播放')!.click();
    tick(0);
    tick(1000);
    expect(component.frame()).toBe(30);
    tick(4000);
    expect(component.frame()).toBe(30);
    expect(element.textContent).toContain('正在读取图片');
    fixture.componentRef.setInput('images', new Map(both));
    fixture.detectChanges();
    tick(4500);
    expect(component.frame()).toBe(45);
  });

  it('拖动进度条会暂停并跳到那一帧；跳到某个镜头也一样', () => {
    const { component, element, fixture, button } = rig(film('第一句', '第二句'), both);
    button('播放')!.click();
    const range = element.querySelector<HTMLInputElement>('input[type="range"]')!;
    range.value = '40';
    range.dispatchEvent(new Event('input'));
    fixture.detectChanges();
    expect([component.frame(), component.playing()]).toEqual([40, false]);
    expect(range.getAttribute('aria-valuetext')).toBe('1.3 秒，第 2 个镜头，共 2 个');
    component.show(uuid(1));
    expect(component.frame()).toBe(0);
  });

  it('跳到叠化的镜头时，停在已经完全显示的那一帧', () => {
    const { component } = rig({ ...film('第一句', '第二句'), style: 'gentle' }, both);
    component.show(uuid(2));
    expect(component.frame()).toBe(36);
  });

  it('删掉后面的镜头后，位置退到新的片尾', () => {
    const { component, fixture } = rig(film('第一句', '第二句'), both);
    component.show(uuid(2));
    fixture.componentRef.setInput('project', film('第一句'));
    fixture.detectChanges();
    expect(component.frame()).toBe(29);
  });
});
