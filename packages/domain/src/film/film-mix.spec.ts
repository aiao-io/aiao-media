import { describe, expect, it } from 'vitest';
import { FILM_PEAK_LIMIT, filmMix, gainAt } from './film-mix.ts';
import { createFilmProject, createFilmShot, type FilmShot } from './film-project.ts';
import { filmTimeline } from './film-timeline.ts';

const id = (n: number) => `00000000-0000-4000-8000-${n.toString().padStart(12, '0')}`;
const timeline = (...shots: Partial<FilmShot>[]) =>
  filmTimeline(
    createFilmProject(
      id(0),
      shots.map((shot, n) => ({ ...createFilmShot(id(n + 1), id(101)), ...shot }))
    )
  );
const speaker = { providerInstanceId: id(800), modelId: 'speech-1', language: 'zh-CN', voiceId: 'warm', speed: 1 };
const said = (durationMs: number) => ({ text: '话', voice: { jobId: id(900), text: '话', durationMs, speaker } });
const silent = (durationMs: number) => ({ durationMs });
const musicAt = (mix: ReturnType<typeof filmMix>, ms: number) => gainAt(mix.musicDuck, ms) * gainAt(mix.musicFade, ms);

describe('音量曲线', () => {
  it('说话时音乐压低，说完恢复', () => {
    const mix = filmMix(timeline(silent(3000), said(2550), silent(6000)));
    const [before, during, after] = [1500, 4500, 7500].map(ms => musicAt(mix, ms));
    expect(during).toBeLessThan(before / 3);
    expect(after).toBe(before);
    // 开口之前已经压到位
    expect(musicAt(mix, 3200)).toBe(during);
    expect(musicAt(mix, 5750)).toBe(during);
    // 逐渐过渡，不突然变化
    expect(musicAt(mix, 3140)).toBeCloseTo((before + during) / 2);
    expect(musicAt(mix, 5825)).toBeCloseTo((before + during) / 2);
  });

  it('两句话之间只隔一小会儿时不恢复，免得音乐忽大忽小', () => {
    const mix = filmMix(timeline(said(2000), said(2000), said(2000), silent(6000)));
    const duringVoices = Array.from({ length: 70 }, (_, n) => gainAt(mix.musicDuck, n * 100));
    expect(new Set(duringVoices).size).toBe(1);
  });

  it('中间有不说话的镜头时恢复', () => {
    const mix = filmMix(timeline(said(2000), silent(2000), said(2000)));
    expect(gainAt(mix.musicDuck, 3400)).toBeGreaterThan(gainAt(mix.musicDuck, 1000));
  });

  it('没有配音时音乐不压低，结尾淡出到零', () => {
    const film = timeline(silent(10_000));
    const mix = filmMix(film);
    expect(mix.musicDuck).toHaveLength(1);
    expect(musicAt(mix, 7999)).toBe(musicAt(mix, 0));
    expect(musicAt(mix, 9000)).toBeCloseTo(musicAt(mix, 0) / 2);
    expect(musicAt(mix, film.durationMs)).toBe(0);
  });

  it('比淡出还短的片子从头淡到尾', () => {
    const mix = filmMix(timeline(silent(1000)));
    expect(mix.musicFade).toEqual([
      { atMs: 0, gain: 1 },
      { atMs: 1000, gain: 0 }
    ]);
  });

  it.each([
    ['连续说话', timeline(said(800), said(1500.5), said(3000))],
    ['说话与停顿交替', timeline(silent(1000), said(800), silent(1000), said(2000), silent(5000))],
    ['只有一句短话', timeline(said(1))]
  ])('配音和音乐都满幅时叠加也不超过上限：%s', (_name, film) => {
    const mix = filmMix(film);
    for (let ms = 0; ms <= film.durationMs; ms += 5) {
      const speaking = film.shots.some(
        ({ voice }) => voice && ms >= voice.startMs && ms <= voice.startMs + voice.durationMs
      );
      expect(musicAt(mix, ms) + (speaking ? mix.voiceGain : 0)).toBeLessThanOrEqual(FILM_PEAK_LIMIT + 1e-9);
    }
    expect(FILM_PEAK_LIMIT).toBeLessThan(1);
  });

  it('各点按时间先后排列，都在片长之内', () => {
    for (const film of [timeline(said(1)), timeline(silent(1000), said(500), silent(1000)), timeline(silent(60_000))]) {
      const mix = filmMix(film);
      for (const points of [mix.musicDuck, mix.musicFade]) {
        expect(points[0].atMs).toBe(0);
        expect(points.at(-1)!.atMs).toBeLessThanOrEqual(film.durationMs);
        expect(points.every((point, n) => n === 0 || point.atMs > points[n - 1].atMs)).toBe(true);
      }
    }
  });
});
