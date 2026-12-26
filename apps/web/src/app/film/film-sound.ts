import { filmMix, gainAt, type FilmProject, type FilmTimeline, type GainPoint } from '@aiao-media/domain/film';
import { signal } from '@angular/core';

/** 读取本机声音要用到的存储，`LocalMediaStore` 就是。 */
export interface FilmSoundPort {
  assetBlob(kind: 'audio', jobId: string): Promise<Blob>;
}

/** 浏览器多久还不肯出声就算不行。 */
const RESUME_LIMIT_MS = 3000;

/** 这部成片会播放的声音：各镜头的配音，最后是背景音乐。 */
export function filmSoundIds(project: FilmProject, timeline: FilmTimeline): string[] {
  const voices = timeline.shots.flatMap(({ voice }) => (voice ? [voice.jobId] : []));
  return [...new Set([...voices, ...(project.music ? [project.music.jobId] : [])])];
}

/** 让音量从 `fromMs` 起按这些点变化。 */
function automate(param: AudioParam, points: readonly GainPoint[], fromMs: number, at: number): void {
  param.setValueAtTime(gainAt(points, fromMs), at);
  for (const { atMs, gain } of points)
    if (atMs > fromMs) param.linearRampToValueAtTime(gain, at + (atMs - fromMs) / 1000);
}

/**
 * 从第 `fromMs` 毫秒起，把配音和音乐按时间安排接到输出上，马上开始。`sounds` 里没有的不放。返回停下的办法。
 *
 * 预览和导出共用，所以听到的和成片一样：音乐短了循环，长了截断，说话时压低，结尾淡出。
 */
export function scheduleFilmSound(
  context: BaseAudioContext,
  project: FilmProject,
  timeline: FilmTimeline,
  sounds: ReadonlyMap<string, AudioBuffer>,
  fromMs: number
): () => void {
  const at = context.currentTime;
  const { voiceGain, musicDuck, musicFade } = filmMix(timeline);
  const sources: AudioBufferSourceNode[] = [];
  const open = (buffer: AudioBuffer, output: AudioNode) => {
    const source = context.createBufferSource();
    source.buffer = buffer;
    source.connect(output);
    sources.push(source);
    return source;
  };

  const speech = context.createGain();
  speech.gain.value = voiceGain;
  speech.connect(context.destination);
  for (const { voice } of timeline.shots) {
    const buffer = voice && sounds.get(voice.jobId);
    if (!buffer || voice.startMs + voice.durationMs <= fromMs) continue;
    const skippedMs = Math.max(0, fromMs - voice.startMs);
    const startsAt = at + Math.max(0, voice.startMs - fromMs) / 1000;
    open(buffer, speech).start(startsAt, skippedMs / 1000, (voice.durationMs - skippedMs) / 1000);
  }

  const music = project.music && sounds.get(project.music.jobId);
  if (music) {
    const duck = context.createGain();
    const fade = context.createGain();
    automate(duck.gain, musicDuck, fromMs, at);
    automate(fade.gain, musicFade, fromMs, at);
    duck.connect(fade);
    fade.connect(context.destination);
    const source = open(music, duck);
    source.loop = true;
    source.start(at, (fromMs / 1000) % music.duration);
    source.stop(at + (timeline.durationMs - fromMs) / 1000);
  }

  return () => {
    for (const source of sources) {
      source.stop();
      source.disconnect();
    }
  };
}

/** 预览的声音：读取、播放和现在放到哪了。一份本机副本用一个。 */
export class FilmSounds {
  private context: AudioContext | null = null;
  private readonly buffers = new Map<string, AudioBuffer>();
  private current: { stop: () => void; startedAt: number; fromMs: number } | null = null;

  /** 读不出来的声音，预览里没有。 */
  readonly missing = signal<ReadonlySet<string>>(new Set());

  get playing(): boolean {
    return this.current !== null;
  }

  constructor(
    private readonly port: FilmSoundPort,
    private readonly create = () => new AudioContext()
  ) {}

  /**
   * 读好这些声音，别的丢掉。要在点击时调用，浏览器才肯出声。返回能不能放：浏览器一直不肯出声，或途中已经离开时不能。
   */
  async prepare(jobIds: readonly string[]): Promise<boolean> {
    const context = (this.context ??= this.create());
    let timer = 0;
    const allowed = Promise.race([
      // 没有能用的输出设备时，有的浏览器会直接报错
      context.resume().then(
        () => true,
        () => false
      ),
      new Promise<boolean>(resolve => (timer = window.setTimeout(() => resolve(false), RESUME_LIMIT_MS)))
    ]).finally(() => clearTimeout(timer));
    for (const jobId of this.buffers.keys()) if (!jobIds.includes(jobId)) this.buffers.delete(jobId);
    const missing = new Set<string>();
    for (const jobId of jobIds) {
      const buffer = this.buffers.get(jobId) ?? (await this.read(context, jobId));
      if (context !== this.context) return false;
      if (buffer) this.buffers.set(jobId, buffer);
      else missing.add(jobId);
    }
    this.missing.set(missing);
    return (await allowed) && context === this.context;
  }

  /** 从第 `fromMs` 毫秒开始放，先要 `prepare` 好。 */
  play(project: FilmProject, timeline: FilmTimeline, fromMs: number): void {
    this.stop();
    if (!this.context) return;
    const startedAt = this.context.currentTime;
    this.current = {
      stop: scheduleFilmSound(this.context, project, timeline, this.buffers, fromMs),
      startedAt,
      fromMs
    };
  }

  /** 现在听到的是第几毫秒。声音从算好到放出来有延迟，蓝牙耳机上很明显，画面要等它。 */
  position(): number {
    if (!this.context || !this.current) return 0;
    const { currentTime, outputLatency } = this.context;
    return this.current.fromMs + (currentTime - this.current.startedAt - (outputLatency || 0)) * 1000;
  }

  stop(): void {
    this.current?.stop();
    this.current = null;
  }

  /** 停下并放掉读好的声音，下次要用再读。 */
  release(): void {
    this.stop();
    this.buffers.clear();
    this.missing.set(new Set());
    void this.context?.close();
    this.context = null;
  }

  private async read(context: AudioContext, jobId: string): Promise<AudioBuffer | null> {
    try {
      const blob = await this.port.assetBlob('audio', jobId);
      return await context.decodeAudioData(await blob.arrayBuffer());
    } catch {
      return null;
    }
  }
}
