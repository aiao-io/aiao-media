import { playedVoice, type FilmProject } from './film-project.ts';

/** 输出帧率。 */
export const FILM_FPS = 30;
/** 镜头开始到开口的留白。 */
export const FILM_VOICE_LEAD_MS = 200;
/** 说完到镜头结束的留白。 */
export const FILM_VOICE_TAIL_MS = 250;

/** 成片里的一段配音，时刻从片头算起。 */
export interface FilmVoiceSpan {
  jobId: string;
  startMs: number;
  durationMs: number;
}
/** 一个镜头在成片里的位置。 */
export interface FilmShotSpan {
  shotId: string;
  startFrame: number;
  frameCount: number;
  voice: FilmVoiceSpan | null;
}
/** 成片的时间安排。画面按整帧切换，片长以画面为准。 */
export interface FilmTimeline {
  shots: FilmShotSpan[];
  frameCount: number;
  durationMs: number;
}

const frameMs = (frame: number): number => (frame * 1000) / FILM_FPS;

/** 算出每个镜头的起止和配音时刻。有配音的镜头跟随配音，其余按手动时长；预览和导出共用。 */
export function filmTimeline(project: FilmProject): FilmTimeline {
  let frameCount = 0;
  const shots = project.shots.map((shot): FilmShotSpan => {
    const voice = playedVoice(project, shot);
    const lengthMs = voice ? FILM_VOICE_LEAD_MS + voice.durationMs + FILM_VOICE_TAIL_MS : shot.durationMs;
    const span: FilmShotSpan = {
      shotId: shot.id,
      startFrame: frameCount,
      // 不满一帧时补齐：宁可多留一点，也不截掉配音
      frameCount: Math.ceil((lengthMs * FILM_FPS) / 1000),
      voice: voice && {
        jobId: voice.jobId,
        startMs: frameMs(frameCount) + FILM_VOICE_LEAD_MS,
        durationMs: voice.durationMs
      }
    };
    frameCount += span.frameCount;
    return span;
  });
  return { shots, frameCount, durationMs: frameMs(frameCount) };
}

/** 混音要输出多少个采样。以画面长度为准，除不尽时舍去，声音不会比画面长。 */
export function filmAudioSampleCount(timeline: FilmTimeline, sampleRate: number): number {
  return Math.floor((timeline.frameCount * sampleRate) / FILM_FPS);
}
