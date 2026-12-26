import {
  createFilmProject,
  createFilmShot,
  filmAudioSampleCount,
  filmTimeline,
  type FilmProject
} from '@aiao-media/domain/film';
import { describe, expect, it } from 'vitest';
import { scheduleFilmSound } from './film-sound';

const rate = 48_000;
const uuid = (n: number) => `00000000-0000-4000-8000-${n.toString().padStart(12, '0')}`;
const music = uuid(1);
const speaker = { providerInstanceId: uuid(90), modelId: 'speech', language: 'zh-CN', voiceId: 'voice', speed: 1 };

/** 一段声音，`level` 按时刻给出波形。都给 1 时，混音的结果就是音量本身。 */
function sound(seconds: number, level: (atMs: number) => number = () => 1): AudioBuffer {
  const buffer = new AudioBuffer({ length: seconds * rate, sampleRate: rate, numberOfChannels: 1 });
  buffer.getChannelData(0).forEach((_, n, samples) => (samples[n] = level((n * 1000) / rate)));
  return buffer;
}
/** 每个镜头给手动时长（秒），或者给配音时长（秒）。第 n 个镜头的配音标识是 `uuid(10 + n)`。 */
function film(...shots: ({ silent: number } | { voice: number })[]): FilmProject {
  return {
    ...createFilmProject(
      uuid(0),
      shots.map((shot, n) => {
        const base = { ...createFilmShot(uuid(20 + n), uuid(30)), text: `第 ${n} 句` };
        if ('silent' in shot) return { ...base, durationMs: shot.silent * 1000 };
        const voice = { jobId: uuid(10 + n), text: base.text, speaker, durationMs: shot.voice * 1000 };
        return { ...base, voice };
      })
    ),
    music: { jobId: music }
  };
}
/** 混出整条声音，返回某一时刻的左声道。`fromMs` 是从中间开始放。 */
async function render(project: FilmProject, sounds: [string, AudioBuffer][], fromMs = 0) {
  const timeline = filmTimeline(project);
  const context = new OfflineAudioContext(2, filmAudioSampleCount(timeline, rate), rate);
  scheduleFilmSound(context, project, timeline, new Map(sounds), fromMs);
  const mixed = await context.startRendering();
  const [left, right] = [mixed.getChannelData(0), mixed.getChannelData(1)];
  return { mixed, left, right, at: (ms: number) => left[Math.round((ms * rate) / 1000)] };
}

describe('成片的声音', () => {
  it('音乐比成片短就循环，结尾淡出到没有', async () => {
    // 前半段响、后半段轻，看得出循环到哪了
    const { at, left, right, mixed } = await render(film({ silent: 5 }), [
      [music, sound(0.8, ms => (ms < 400 ? 1 : 0.5))]
    ]);
    expect(mixed.duration).toBe(5);
    for (const start of [0, 800, 1600, 2400]) expect(at(start + 200)).toBeCloseTo(0.55, 3);
    for (const start of [0, 800, 1600]) expect(at(start + 600)).toBeCloseTo(0.275, 3);
    // 最后两秒按直线淡出，4 秒正好是循环的开头，音量剩一半
    expect(at(4100)).toBeCloseTo(0.55 * 0.45, 3);
    expect(Math.abs(left.at(-1)!)).toBeLessThan(0.001);
    expect(right).toEqual(left);
  });

  it('音乐比成片长就截断，结尾一样淡出', async () => {
    const { at, left, mixed } = await render(film({ silent: 4 }), [[music, sound(30)]]);
    expect(mixed.duration).toBe(4);
    expect(at(1900)).toBeCloseTo(0.55, 3);
    expect(at(3000)).toBeCloseTo(0.275, 3);
    expect(Math.abs(left.at(-1)!)).toBeLessThan(0.001);
  });

  it('说话时音乐压低，说完恢复', async () => {
    const project = film({ silent: 3 }, { voice: 2 }, { silent: 5 });
    const { at } = await render(project, [
      [music, sound(30)],
      [uuid(11), sound(2, () => 0)]
    ]);
    expect(at(1500)).toBeCloseTo(0.55, 3);
    expect(at(3300)).toBeCloseTo(0.15, 3);
    expect(at(5100)).toBeCloseTo(0.15, 3);
    expect(at(6000)).toBeCloseTo(0.55, 3);
  });

  it('每段配音都从自己的时刻开始，两边满幅叠在一起也不削波', async () => {
    const project = film({ voice: 1 }, { voice: 1 });
    const voices: [string, AudioBuffer][] = [
      [uuid(10), sound(1)],
      [uuid(11), sound(1)]
    ];
    const alone = await render({ ...project, music: null }, voices);
    const starts = filmTimeline(project).shots.map(shot => shot.voice!.startMs);
    expect(starts[0]).toBe(200);
    for (const start of starts) {
      expect(alone.at(start - 1)).toBe(0);
      expect(alone.at(start + 1)).toBeCloseTo(0.75, 3);
      expect(alone.at(start + 999)).toBeCloseTo(0.75, 3);
      expect(alone.at(start + 1001)).toBe(0);
    }
    const { left } = await render(project, [...voices, [music, sound(30)]]);
    const peak = left.reduce((most, value) => Math.max(most, Math.abs(value)), 0);
    expect(peak).toBeCloseTo(0.9, 3);
  });

  it.each([700, 3100, 4000, 5200])('从第 %i 毫秒开始放，和从头放到那里一样', async fromMs => {
    const project = film({ silent: 3 }, { voice: 2 }, { silent: 3 });
    const wave = (hz: number) => (ms: number) => Math.sin((2 * Math.PI * hz * ms) / 1000);
    const sounds: [string, AudioBuffer][] = [
      [music, sound(0.7, wave(110))],
      [uuid(11), sound(2, wave(170))]
    ];
    const whole = await render(project, sounds);
    const part = await render(project, sounds, fromMs);
    const { durationMs } = filmTimeline(project);
    for (let ms = 0; ms < durationMs - fromMs; ms += 37)
      expect(Math.abs(part.at(ms) - whole.at(ms + fromMs)), `第 ${ms} 毫秒`).toBeLessThan(0.01);
    expect(part.at(durationMs - fromMs + 5)).toBe(0);
  });

  it('缺的声音不放，别的照常', async () => {
    const { at } = await render(film({ voice: 1 }, { voice: 1 }), [[uuid(11), sound(1)]]);
    expect(at(700)).toBe(0);
    expect(at(2200)).toBeCloseTo(0.75, 3);
  });
});
