import type { FilmTimeline } from './film-timeline.ts';

/** 混音的峰值上限。留出的余量给重采样和有损编码，它们会让波形略微超过原来的峰值。 */
export const FILM_PEAK_LIMIT = 0.9;

/** 配音和压低后的音乐加起来正好到上限，两边都满幅也不会削波。 */
const VOICE_GAIN = 0.75;
const MUSIC_DUCKED_GAIN = FILM_PEAK_LIMIT - VOICE_GAIN;
const MUSIC_GAIN = 0.55;
/** 开口前多久开始压低，说完后多久恢复。前者要短于镜头开头的留白。 */
const DUCK_MS = 120;
const RECOVER_MS = 150;
/** 停顿短于这个时长就一直压低，免得音乐忽大忽小。 */
const MIN_PAUSE_MS = 1000;
const FADE_OUT_MS = 2000;

/** 音量在某一时刻的取值，两点之间按直线过渡。 */
export interface GainPoint {
  atMs: number;
  gain: number;
}
/** 一条成片的音量安排。音乐的实际音量是 `musicDuck` 与 `musicFade` 的乘积。 */
export interface FilmMix {
  voiceGain: number;
  /** 说话时压低音乐。 */
  musicDuck: GainPoint[];
  /** 结尾淡出。 */
  musicFade: GainPoint[];
}

/** 需要压低音乐的时段，停顿太短的连在一起。 */
function quietSpans(timeline: FilmTimeline): [number, number][] {
  const spans: [number, number][] = [];
  let end = 0;
  for (const { voice } of timeline.shots) {
    if (!voice) continue;
    const last = spans.at(-1);
    const joined = voice.startMs - end < MIN_PAUSE_MS;
    end = voice.startMs + voice.durationMs;
    if (joined && last) last[1] = end;
    else spans.push([joined ? 0 : voice.startMs, end]);
  }
  const last = spans.at(-1);
  if (last && timeline.durationMs - end < MIN_PAUSE_MS) last[1] = timeline.durationMs;
  return spans;
}

function duckPoints(timeline: FilmTimeline): GainPoint[] {
  const spans = quietSpans(timeline);
  const points: GainPoint[] = [{ atMs: 0, gain: spans[0]?.[0] === 0 ? MUSIC_DUCKED_GAIN : MUSIC_GAIN }];
  for (const [start, end] of spans) {
    if (start > 0) points.push({ atMs: start - DUCK_MS, gain: MUSIC_GAIN }, { atMs: start, gain: MUSIC_DUCKED_GAIN });
    if (end < timeline.durationMs)
      points.push({ atMs: end, gain: MUSIC_DUCKED_GAIN }, { atMs: end + RECOVER_MS, gain: MUSIC_GAIN });
  }
  return points;
}

function fadePoints(durationMs: number): GainPoint[] {
  const start = Math.max(0, durationMs - FADE_OUT_MS);
  const points: GainPoint[] = [{ atMs: 0, gain: 1 }];
  if (start > 0) points.push({ atMs: start, gain: 1 });
  points.push({ atMs: durationMs, gain: 0 });
  return points;
}

/** 按时间安排算出配音和音乐的音量，声音预览和导出共用。 */
export function filmMix(timeline: FilmTimeline): FilmMix {
  return {
    voiceGain: VOICE_GAIN,
    musicDuck: duckPoints(timeline),
    musicFade: fadePoints(timeline.durationMs)
  };
}

/** 某一时刻的音量。第一点之前和最后一点之后保持不变。 */
export function gainAt(points: readonly GainPoint[], atMs: number): number {
  const next = points.findIndex(point => point.atMs > atMs);
  if (next === 0) return points[0].gain;
  if (next < 0) return points[points.length - 1].gain;
  const from = points[next - 1],
    to = points[next];
  return from.gain + ((to.gain - from.gain) * (atMs - from.atMs)) / (to.atMs - from.atMs);
}
