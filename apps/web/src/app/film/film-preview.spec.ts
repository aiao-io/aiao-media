import { createFilmProject, createFilmShot, type FilmProject } from '@aiao-media/domain/film';
import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { stubCanvas, uuid } from './film-fixture';
import type { FilmImage } from './film-images';
import { FilmPreview } from './film-preview';
import type { FilmSounds } from './film-sound';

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
  let frames: Map<number, FrameRequestCallback>;
  let context: ReturnType<typeof stubCanvas>;
  beforeEach(() => {
    frames = new Map();
    let last = 0;
    context = stubCanvas();
    vi.stubGlobal('requestAnimationFrame', (run: FrameRequestCallback) => {
      frames.set(++last, run);
      return last;
    });
    // Angular 自己也会排队和取消，只能取消指定的那一个
    vi.stubGlobal('cancelAnimationFrame', (id: number) => frames.delete(id));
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
      const due = [...frames.values()];
      frames.clear();
      for (const run of due) run(now);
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
    expect([component.frame(), component.playing(), frames.size]).toEqual([59, false, 0]);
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

  describe('有声音时', () => {
    /** 声音的替身：`hear` 是现在听到第几毫秒。 */
    function fakeSounds(ready: Promise<boolean> = Promise.resolve(true)) {
      let from: number | null = null;
      let heard = 0;
      const played: number[] = [];
      const sounds = {
        missing: signal<ReadonlySet<string>>(new Set()),
        get playing() {
          return from !== null;
        },
        prepare: vi.fn<FilmSounds['prepare']>(() => ready),
        play: vi.fn((_project: FilmProject, _timeline: unknown, fromMs: number) => {
          played.push(fromMs);
          from = heard = fromMs;
        }),
        position: () => heard,
        stop: vi.fn(() => void (from = null))
      };
      return { sounds, played, hear: (ms: number) => (heard = ms) };
    }
    const scored = (...texts: string[]): FilmProject => ({ ...film(...texts), music: { jobId: uuid(9) } });
    async function start(project: FilmProject, source: ReturnType<typeof fakeSounds>, images = both) {
      const page = rig(project, images);
      page.fixture.componentRef.setInput('sounds', source.sounds as unknown as FilmSounds);
      page.fixture.detectChanges();
      page.button('播放')!.click();
      const settle = async () => {
        await new Promise<void>(resolve => setTimeout(resolve));
        page.fixture.detectChanges();
      };
      return { ...page, settle };
    }

    it('声音读好才开始，画面跟着听到的走，不看屏幕的时间', async () => {
      let release: (allowed: boolean) => void = () => undefined;
      const source = fakeSounds(new Promise<boolean>(resolve => (release = resolve)));
      const { component, element, tick, settle } = await start(scored('第一句', '第二句'), source);
      expect(source.sounds.prepare).toHaveBeenCalledWith([uuid(9)]);
      tick(0);
      tick(3000);
      expect([component.frame(), source.played]).toEqual([0, []]);
      expect(element.textContent).toContain('正在准备声音');
      release(true);
      await settle();
      expect(element.textContent).not.toContain('正在准备声音');
      tick(3100);
      expect(source.played).toEqual([0]);
      source.hear(500);
      tick(9000);
      expect(component.frame()).toBe(15);
      // 声音的延迟还没过去，画面不往回退
      source.hear(400);
      tick(9016);
      expect(component.frame()).toBe(15);
      source.hear(2000);
      tick(9032);
      expect([component.frame(), component.playing(), source.sounds.playing]).toEqual([59, false, false]);
    });

    it('暂停、拖动和离开都停下声音；接着放时从停的地方开始', async () => {
      const source = fakeSounds();
      const { fixture, button, tick, settle } = await start(scored('第一句', '第二句'), source);
      await settle();
      tick(0);
      source.hear(1000);
      tick(16);
      button('暂停')!.click();
      fixture.detectChanges();
      expect(source.sounds.playing).toBe(false);
      button('播放')!.click();
      await settle();
      tick(32);
      expect(source.played).toEqual([0, 1000]);
      fixture.destroy();
      expect(source.sounds.playing).toBe(false);
    });

    it('读声音时点了暂停，读好以后不自己放', async () => {
      let release: (allowed: boolean) => void = () => undefined;
      const source = fakeSounds(new Promise<boolean>(resolve => (release = resolve)));
      const { button, fixture, element, tick, settle } = await start(scored('第一句'), source);
      fixture.detectChanges();
      button('暂停')!.click();
      release(true);
      await settle();
      tick(100);
      expect(source.played).toEqual([]);
      expect(element.textContent).not.toContain('正在准备声音');
    });

    it('等图片时声音也停，图片好了从那里接着放', async () => {
      const source = fakeSounds();
      const { component, fixture, tick, settle } = await start(scored('第一句', '第二句'), source, [
        [uuid(100), ready],
        [uuid(101), { status: 'loading' }]
      ]);
      await settle();
      tick(0);
      source.hear(1000);
      tick(16);
      tick(32);
      expect([component.frame(), source.sounds.playing]).toEqual([30, false]);
      fixture.componentRef.setInput('images', new Map(both));
      fixture.detectChanges();
      tick(48);
      expect(source.played).toEqual([0, 1000]);
    });

    it('放着的时候换了音乐或配音，从现在的位置用新的；只改样式不打断', async () => {
      const source = fakeSounds();
      const project = scored('第一句', '第二句');
      const { fixture, tick, settle } = await start(project, source);
      await settle();
      tick(0);
      source.hear(500);
      tick(16);
      fixture.componentRef.setInput('project', { ...project, style: 'bold' });
      await settle();
      tick(32);
      expect(source.played).toEqual([0]);
      fixture.componentRef.setInput('project', { ...project, music: { jobId: uuid(8) } });
      await settle();
      tick(48);
      expect(source.sounds.prepare).toHaveBeenLastCalledWith([uuid(8)]);
      expect(source.played).toEqual([0, 500]);
    });

    it('没有配音和音乐时不碰声音', async () => {
      const source = fakeSounds();
      const { component, tick, settle } = await start(film('第一句'), source);
      await settle();
      tick(0);
      tick(500);
      expect(component.frame()).toBe(15);
      expect(source.sounds.prepare).not.toHaveBeenCalled();
    });

    it('有声音读不出来，或者浏览器放不出声，都说明，画面照常放', async () => {
      const broken = fakeSounds();
      broken.sounds.missing.set(new Set([uuid(9)]));
      const first = await start(scored('第一句'), broken);
      await first.settle();
      expect(first.element.textContent).toContain('有 1 段声音读不出来');
      first.fixture.destroy();

      const silent = fakeSounds(Promise.resolve(false));
      const { component, element, tick, settle } = await start(scored('第一句'), silent);
      await settle();
      tick(0);
      tick(500);
      expect(component.frame()).toBe(15);
      expect(silent.played).toEqual([]);
      expect(element.textContent).toContain('现在放不出声音');
    });
  });

  it('删掉后面的镜头后，位置退到新的片尾', () => {
    const { component, fixture } = rig(film('第一句', '第二句'), both);
    component.show(uuid(2));
    fixture.componentRef.setInput('project', film('第一句'));
    fixture.detectChanges();
    expect(component.frame()).toBe(29);
  });
});
