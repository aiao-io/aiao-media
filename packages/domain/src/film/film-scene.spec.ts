import { describe, expect, it } from 'vitest';
import { createFilmProject, createFilmShot, type FilmProject, type FilmShot, type FilmStyle } from './film-project.ts';
import { filmFrameAt, filmScene, placeFilmImage, type FilmLayer } from './film-scene.ts';
import { filmFrameSize } from './film-size.ts';
import { filmTimeline } from './film-timeline.ts';

const id = (n: number) => `00000000-0000-4000-8000-${n.toString().padStart(12, '0')}`;
const film = (style: FilmStyle, ...shots: Partial<FilmShot>[]): FilmProject => ({
  ...createFilmProject(
    id(0),
    shots.map((shot, n) => ({ ...createFilmShot(id(n + 1), id(101 + n)), ...shot }))
  ),
  style
});
const scene = (project: FilmProject, frame: number) => filmScene(project, filmTimeline(project), frame);
const shown = (project: FilmProject, frame: number) =>
  scene(project, frame).layers.map(layer => [Number(layer.shotId.slice(-3)), layer.opacity]);

describe('每一帧画什么', () => {
  it('输出统一是 1080p', () => {
    expect([filmFrameSize('16:9'), filmFrameSize('9:16'), filmFrameSize('1:1')]).toEqual([
      { width: 1920, height: 1080 },
      { width: 1080, height: 1920 },
      { width: 1080, height: 1080 }
    ]);
  });

  it('硬切的样式在边界上直接换图，不叠画面', () => {
    const project = film('plain', { durationMs: 1000 }, { durationMs: 1000 });
    expect([shown(project, 29), shown(project, 30)]).toEqual([[[1, 1]], [[2, 1]]]);
  });

  it('叠化以镜头边界为中点，前后各 6 帧，不占用额外时长', () => {
    const project = film('gentle', { durationMs: 1000 }, { durationMs: 1000 });
    expect(shown(project, 23)).toEqual([[1, 1]]);
    expect(shown(project, 24).map(([shot]) => shot)).toEqual([1, 2]);
    expect(shown(project, 30)).toEqual([
      [1, 1],
      [2, 0.5]
    ]);
    expect(shown(project, 35).map(([shot]) => shot)).toEqual([1, 2]);
    expect(shown(project, 36)).toEqual([[2, 1]]);
    const opacity = Array.from({ length: 12 }, (_, n) => scene(project, 24 + n).layers[1].opacity);
    expect(opacity).toEqual([...opacity].sort((a, b) => a - b));
    expect(opacity.every(value => value >= 0 && value < 1)).toBe(true);
  });

  it('第一个镜头不淡入，最后一个镜头不淡出', () => {
    const project = film('gentle', { durationMs: 1000 }, { durationMs: 1000 });
    expect([shown(project, 0), shown(project, 59)]).toEqual([[[1, 1]], [[2, 1]]]);
  });

  it('运动从头到尾连续，叠化期间也不跳', () => {
    const project = film('gentle', { durationMs: 1000 }, { durationMs: 1000 }, { durationMs: 1000 });
    const progress = Array.from({ length: 42 }, (_, n) => {
      const layer = scene(project, 24 + n).layers.find(item => item.shotId === id(2));
      return layer!.progress;
    });
    const steps = progress.slice(1).map((value, n) => value - progress[n]);
    expect(progress[0]).toBe(0);
    expect(Math.max(...progress)).toBeLessThanOrEqual(1);
    for (const step of steps) expect(step).toBeCloseTo(steps[0], 10);
  });

  it('字幕跟着镜头换，没有文案时没有字幕', () => {
    const project = film('gentle', { text: ' 第一句 ', durationMs: 1000 }, { durationMs: 1000 });
    expect([scene(project, 0).text, scene(project, 29).text, scene(project, 30).text]).toEqual([
      ' 第一句 ',
      ' 第一句 ',
      ''
    ]);
  });

  it('时刻换成帧：片头是第 0 帧，片尾停在最后一帧', () => {
    const timeline = filmTimeline(film('plain', { durationMs: 1000 }));
    expect([-5, 0, 33.3, 33.4, 999, 1000, 5000].map(ms => filmFrameAt(timeline, ms))).toEqual([0, 0, 0, 1, 29, 29, 29]);
  });
});

describe('图片怎么放', () => {
  const frames = ['16:9', '9:16', '1:1'] as const;
  const images = [
    { width: 1024, height: 1024 },
    { width: 1536, height: 1024 },
    { width: 1024, height: 1536 },
    { width: 4096, height: 512 }
  ];
  const layer = (over: Partial<FilmLayer>): FilmLayer => ({
    shotId: id(1),
    imageJobId: id(101),
    fit: 'cover',
    opacity: 1,
    progress: 0,
    motion: 'zoom',
    reverse: false,
    ...over
  });

  it('铺满时任何时刻都盖住整个画面，比例不变', () => {
    for (const frame of frames)
      for (const image of images)
        for (const motion of ['none', 'zoom', 'pan'] as const)
          for (const reverse of [false, true])
            for (const progress of [0, 0.3, 1]) {
              const size = filmFrameSize(frame);
              const box = placeFilmImage(layer({ motion, reverse, progress }), image, size);
              expect(box.x).toBeLessThanOrEqual(1e-6);
              expect(box.y).toBeLessThanOrEqual(1e-6);
              expect(box.x + box.width).toBeGreaterThanOrEqual(size.width - 1e-6);
              expect(box.y + box.height).toBeGreaterThanOrEqual(size.height - 1e-6);
              expect(box.width / box.height).toBeCloseTo(image.width / image.height, 6);
            }
  });

  it('完整显示时整张图都在画面里并居中，不跟着运动', () => {
    for (const frame of frames)
      for (const image of images)
        for (const progress of [0, 1]) {
          const size = filmFrameSize(frame);
          const box = placeFilmImage(layer({ fit: 'contain', motion: 'pan', progress }), image, size);
          expect(box.x).toBeCloseTo((size.width - box.width) / 2, 6);
          expect(box.y).toBeCloseTo((size.height - box.height) / 2, 6);
          expect(Math.min(box.x, box.y)).toBeCloseTo(0, 6);
          expect(box.x).toBeGreaterThanOrEqual(-1e-6);
          expect(box.y).toBeGreaterThanOrEqual(-1e-6);
        }
  });

  it('平移时图片中心离画面中心不超过 6%，很宽的图也不会把主体移出去', () => {
    for (const frame of frames)
      for (const image of images)
        for (const progress of [0, 1]) {
          const size = filmFrameSize(frame);
          const box = placeFilmImage(layer({ motion: 'pan', progress }), image, size);
          expect(Math.abs(box.x + box.width / 2 - size.width / 2)).toBeCloseTo(size.width * 0.06, 6);
        }
  });

  it('相邻镜头的运动方向相反，三套样式的运动各不相同', () => {
    const size = filmFrameSize('16:9');
    const widths = (style: FilmStyle, frame: number) =>
      scene(film(style, {}, {}), frame).layers.map(item => placeFilmImage(item, images[1], size));
    expect(widths('gentle', 80)[0].width).toBeGreaterThan(widths('gentle', 0)[0].width);
    expect(widths('gentle', 179)[0].width).toBeLessThan(widths('gentle', 100)[0].width);
    expect(widths('bold', 80)[0].x).toBeLessThan(widths('bold', 0)[0].x);
    expect(widths('bold', 179)[0].x).toBeGreaterThan(widths('bold', 100)[0].x);
    expect(widths('plain', 80)).toEqual(widths('plain', 0));
  });
});
