import { createFilmProject, createFilmShot, filmTimeline, type FilmProject } from '@aiao-media/domain/film';
import { describe, expect, it } from 'vitest';
import { drawFilmFrame, filmSubtitleLayout, type FilmPicture } from './film-canvas';

const id = (n: number) => `00000000-0000-4000-8000-${n.toString().padStart(12, '0')}`;
const film = (over: Partial<FilmProject>, ...texts: string[]): FilmProject => ({
  ...createFilmProject(
    id(0),
    texts.map((text, n) => ({ ...createFilmShot(id(n + 1), id(100 + n)), text, durationMs: 1000 }))
  ),
  ...over
});
const picture = (name: string): FilmPicture => ({
  source: name as unknown as CanvasImageSource,
  width: 1000,
  height: 1000
});

/** 记下画了什么。一个字的宽度等于字号。 */
function canvas() {
  const calls: { kind: string; what: unknown; box: number[]; alpha: number; fill: string }[] = [];
  const context = {
    globalAlpha: 1,
    fillStyle: '',
    strokeStyle: '',
    font: '',
    measureText: (text: string) => ({ width: [...text].length * Number(/(\d+)px/.exec(context.font)?.[1]) }),
    fillRect: (...box: number[]) => push('rect', '', box),
    drawImage: (what: unknown, ...box: number[]) => push('image', what, box),
    strokeText: (what: string, ...box: number[]) => push('stroke', what, box),
    fillText: (what: string, ...box: number[]) => push('text', what, box)
  };
  const push = (kind: string, what: unknown, box: number[]) =>
    void calls.push({ kind, what, box, alpha: context.globalAlpha, fill: context.fillStyle });
  return { calls, context: context as unknown as CanvasRenderingContext2D };
}
function draw(project: FilmProject, frame: number, missing: string[] = []) {
  const { calls, context } = canvas();
  drawFilmFrame(context, project, filmTimeline(project), frame, jobId =>
    missing.includes(jobId) ? null : picture(jobId)
  );
  return calls;
}
const kinds = (calls: { kind: string }[]) => calls.map(call => call.kind);

describe('画一帧', () => {
  it('先铺底色，再画图片，字幕在最上面', () => {
    const calls = draw(film({}, '你好'), 0);
    expect(kinds(calls)).toEqual(['rect', 'image', 'stroke', 'text']);
    expect(calls[0].box).toEqual([0, 0, 1920, 1080]);
    expect(calls[1]).toMatchObject({ what: id(100), alpha: 1 });
    expect(calls[3].what).toBe('你好');
  });

  it('叠化时后一张按透明度盖在前一张上面，字幕不透明', () => {
    const calls = draw(film({}, '前', '后'), 30);
    expect(calls.filter(call => call.kind === 'image').map(call => [call.what, call.alpha])).toEqual([
      [id(100), 1],
      [id(101), 0.5]
    ]);
    expect(calls.at(-1)).toMatchObject({ what: '后', alpha: 1 });
  });

  it('完整显示的图片叠化时，两侧的底色跟着一起淡入，不露出前一张', () => {
    const project = film({}, '', '');
    project.shots[1].fit = 'contain';
    const calls = draw(project, 30);
    const image = calls.findIndex(call => call.what === id(101));
    const bars = calls.slice(image - 2, image);
    expect(kinds(bars)).toEqual(['rect', 'rect']);
    expect(bars.map(bar => bar.alpha)).toEqual([0.5, 0.5]);
    expect(bars.map(bar => bar.box)).toEqual([
      [0, 0, 420, 1080],
      [1500, 0, 420, 1080]
    ]);
  });

  it('读不到的图片只留底色，字幕照样画', () => {
    expect(kinds(draw(film({}, '你好'), 0, [id(100)]))).toEqual(['rect', 'stroke', 'text']);
  });

  it('没有文案时不画字幕，也不画字幕的底', () => {
    expect(kinds(draw(film({ style: 'plain' }, ' '), 0))).toEqual(['rect', 'image']);
  });

  it.each(['16:9', '9:16', '1:1'] as const)('%s 的字幕不超出画面，长句分成两行', frame => {
    const width = frame === '16:9' ? 1920 : 1080;
    const height = frame === '9:16' ? 1920 : 1080;
    for (const style of ['gentle', 'plain', 'bold'] as const) {
      const text =
        frame === '16:9' ? '春天的风吹过山谷和田野，把昨天留下的雨水轻轻带走了' : '春天的风吹过山谷，把雨水带走';
      const { calls, context } = canvas();
      const project = film({ frame, style }, text + text.slice(0, 4));
      drawFilmFrame(context, project, filmTimeline(project), 0, () => null);
      const lines = calls.filter(call => call.kind === 'text');
      expect(lines.length).toBeLessThanOrEqual(2);
      for (const line of lines) {
        const half = context.measureText(line.what as string).width / 2;
        expect(line.box[0] - half).toBeGreaterThan(0);
        expect(line.box[0] + half).toBeLessThan(width);
        expect(line.box[1]).toBeLessThan(height);
      }
    }
  });

  it('放不下时说明放不下，画面里只画前两行', () => {
    const { calls, context } = canvas();
    const project = film({ frame: '9:16' }, '这句话特别长。'.repeat(12));
    expect(filmSubtitleLayout(context, project, project.shots[0].text).fits).toBe(false);
    drawFilmFrame(context, project, filmTimeline(project), 0, () => null);
    expect(calls.filter(call => call.kind === 'text')).toHaveLength(2);
  });
});
