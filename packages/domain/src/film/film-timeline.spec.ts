import { describe, expect, it } from 'vitest';
import { createFilmProject, createFilmShot, type FilmProject, type FilmShot } from './film-project.ts';
import { filmAudioSampleCount, filmTimeline } from './film-timeline.ts';

const id = (n: number) => `00000000-0000-4000-8000-${n.toString().padStart(12, '0')}`;
const film = (...shots: Partial<FilmShot>[]): FilmProject =>
  createFilmProject(
    id(0),
    shots.map((shot, n) => ({ ...createFilmShot(id(n + 1), id(101)), ...shot }))
  );
const speaker = { providerInstanceId: id(800), modelId: 'speech-1', language: 'zh-CN', voiceId: 'warm', speed: 1 };
const said = (durationMs: number, text = '一句话') => ({ text, voice: { jobId: id(900), text, durationMs, speaker } });

describe('时长', () => {
  it('没有配音时用手动时长，总时长正好是各镜头之和', () => {
    const timeline = filmTimeline(film({ durationMs: 1000 }, { durationMs: 3300 }, { durationMs: 2700 }));
    expect(timeline.shots.map(shot => [shot.startFrame, shot.frameCount])).toEqual([
      [0, 30],
      [30, 99],
      [129, 81]
    ]);
    expect(timeline).toMatchObject({ frameCount: 210, durationMs: 7000 });
    expect(timeline.shots.every(shot => shot.voice === null)).toBe(true);
  });

  it('有配音时跟随配音：前面留 0.2 秒，后面留 0.25 秒，不满一帧的补齐一帧', () => {
    const timeline = filmTimeline(film({ ...said(2550), durationMs: 9000 }, said(848), said(1234.5)));
    // 3000、1298、1684.5 毫秒
    expect(timeline.shots.map(shot => shot.frameCount)).toEqual([90, 39, 51]);
    expect(timeline.shots[0].voice).toEqual({ jobId: id(900), startMs: 200, durationMs: 2550 });
    expect(timeline.shots[1].voice?.startMs).toBe(3200);
  });

  it('配音不会超出自己的镜头，镜头比配音加留白最多长一帧', () => {
    for (let ms = 1; ms <= 1500; ms += 0.5) {
      const [shot] = filmTimeline(film(said(ms))).shots;
      const length = (shot.frameCount * 1000) / 30;
      expect(length).toBeGreaterThanOrEqual(ms + 450);
      expect(length - (ms + 450)).toBeLessThan(1000 / 30);
    }
  });

  it('整个工程不用配音时，已有的配音不出声也不影响时长', () => {
    const timeline = filmTimeline({ ...film({ ...said(5000), durationMs: 2000 }), narration: false });
    expect(timeline).toMatchObject({ frameCount: 60, shots: [{ voice: null }] });
  });

  it('清空文案的镜头不出声；改过文案的镜头在重新配音前仍按原配音算', () => {
    const timeline = filmTimeline(film({ ...said(5000), text: ' ' }, { ...said(2550), text: '改过了' }));
    expect(timeline.shots.map(shot => [shot.frameCount, shot.voice?.durationMs])).toEqual([
      [90, undefined],
      [90, 2550]
    ]);
  });

  it('声音以画面长度为准，不会比画面长', () => {
    const timeline = filmTimeline(film(said(848), { durationMs: 1000 }));
    expect(filmAudioSampleCount(timeline, 48_000)).toBe(69 * 1600);
    expect(filmAudioSampleCount(timeline, 44_100)).toBe(69 * 1470);
    expect(filmAudioSampleCount(filmTimeline(film(said(848))), 32_000)).toBe(41_600);
    expect(filmAudioSampleCount(filmTimeline(film(said(849))), 11_025) / 11_025).toBeLessThanOrEqual(1.3);
  });
});
