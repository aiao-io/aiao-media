import {
  AUDIO_DURATION_MAX_MS,
  AUDIO_TEXT_MAX_LENGTH,
  isGenerationUuid,
  validateAudioJobRequest,
  type TextToSpeechJobRequest
} from '@aiao-media/api-contracts';

/** 画幅，输出统一是 1080p。 */
export type FilmFrame = '16:9' | '9:16' | '1:1';
/** 图片的铺放方式：铺满画面，或完整显示。 */
export type FilmImageFit = 'cover' | 'contain';

/** 内置样式，决定图片运动、镜头切换和字幕外观。 */
export type FilmStyle = 'gentle' | 'plain' | 'bold';

/** 用谁来念：哪个模型、什么语言、哪个声音和多快。 */
export interface FilmSpeaker {
  providerInstanceId: string;
  modelId: string;
  language: string;
  voiceId: string;
  speed: number;
}
/** 镜头用的那一次配音。记在工程里，平台任务的提交记录被清理后仍然对得上。 */
export interface FilmVoice {
  /** 配音任务，也是作品库里那段音频的标识。 */
  jobId: string;
  /** 配音时用的文案，用来判断后来有没有改过。 */
  text: string;
  /** 配音时用的声音，用来判断后来有没有换过。 */
  speaker: FilmSpeaker;
  /** 实际时长，可能不是整数毫秒。 */
  durationMs: number;
}
/** 一个镜头：一张图片加一句文案，文案同时是配音稿和字幕。 */
export interface FilmShot {
  id: string;
  /** 作品库里的图片。同一张图片可以用在多个镜头里。 */
  imageJobId: string;
  fit: FilmImageFit;
  text: string;
  /** 手动时长，没有配音可用时按它算。 */
  durationMs: number;
  voice: FilmVoice | null;
}
/** 背景音乐，来自作品库里的一段音频。 */
export interface FilmMusic {
  jobId: string;
}
/** 图文成片工程。镜头按数组顺序播放。 */
export interface FilmProject {
  version: 1;
  id: string;
  frame: FilmFrame;
  style: FilmStyle;
  /** 是否使用配音。关掉后全部按手动时长算，已有的配音仍然留着。 */
  narration: boolean;
  /** 全片统一用的声音，还没有选过时为空。 */
  speaker: FilmSpeaker | null;
  shots: FilmShot[];
  music: FilmMusic | null;
}

/** 一个工程最多几个镜头。 */
export const FILM_SHOT_LIMIT = 20;
/** 手动时长的步长。正好是 3 帧，所以总时长等于各镜头之和，不用取整。 */
export const FILM_SHOT_STEP_MS = 100;
/** 手动时长的下限。 */
export const FILM_SHOT_MIN_MS = 1000;
/** 手动时长的上限。 */
export const FILM_SHOT_MAX_MS = 60_000;

/** 工程数据无效。调用方不能用空工程覆盖原数据。 */
export class FilmProjectError extends Error {
  constructor(message = '成片工程数据无效，原数据未更改。') {
    super(message);
    this.name = 'FilmProjectError';
  }
}

/** 新镜头：铺满画面，没有文案和配音，时长 3 秒。 */
export function createFilmShot(id: string, imageJobId: string): FilmShot {
  return { id, imageJobId, fit: 'cover', text: '', durationMs: 3000, voice: null };
}

/** 新工程：横屏、舒缓样式，没有选声音和音乐。 */
export function createFilmProject(id: string, shots: FilmShot[]): FilmProject {
  return { version: 1, id, frame: '16:9', style: 'gentle', narration: true, speaker: null, shots, music: null };
}

function record(value: unknown, keys: readonly string[]): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new FilmProjectError();
  const input = value as Record<string, unknown>;
  if (Object.keys(input).length !== keys.length || keys.some(key => input[key] === undefined))
    throw new FilmProjectError();
  return input;
}
function check(valid: boolean): void {
  if (!valid) throw new FilmProjectError();
}
const isText = (value: unknown): value is string => typeof value === 'string' && value.length <= AUDIO_TEXT_MAX_LENGTH;

function checkSpeaker(value: unknown): void {
  const speaker = record(value, ['providerInstanceId', 'modelId', 'language', 'voiceId', 'speed']);
  try {
    filmVoiceRequest(speaker as unknown as FilmSpeaker, 1, '字');
  } catch {
    throw new FilmProjectError();
  }
}
function checkVoice(value: unknown): void {
  const voice = record(value, ['jobId', 'text', 'durationMs', 'speaker']);
  const duration = voice['durationMs'];
  check(isGenerationUuid(voice['jobId']));
  check(isText(voice['text']) && voice['text'].trim() !== '');
  check(typeof duration === 'number' && duration > 0 && duration <= AUDIO_DURATION_MAX_MS);
  checkSpeaker(voice['speaker']);
}
function checkShot(value: unknown): string {
  const shot = record(value, ['id', 'imageJobId', 'fit', 'text', 'durationMs', 'voice']);
  const duration = shot['durationMs'];
  check(isGenerationUuid(shot['id']) && isGenerationUuid(shot['imageJobId']));
  check(shot['fit'] === 'cover' || shot['fit'] === 'contain');
  check(isText(shot['text']));
  check(typeof duration === 'number' && duration >= FILM_SHOT_MIN_MS && duration <= FILM_SHOT_MAX_MS);
  check((duration as number) % FILM_SHOT_STEP_MS === 0);
  if (shot['voice'] !== null) checkVoice(shot['voice']);
  return shot['id'] as string;
}

/** 核对保存或读回的工程，返回副本。字段多了、少了或取值不对都拒绝，不猜也不补。 */
export function validateFilmProject(value: unknown): FilmProject {
  const project = record(value, ['version', 'id', 'frame', 'style', 'narration', 'speaker', 'shots', 'music']);
  const shots = project['shots'];
  check(project['version'] === 1 && isGenerationUuid(project['id']));
  check(project['frame'] === '16:9' || project['frame'] === '9:16' || project['frame'] === '1:1');
  check(project['style'] === 'gentle' || project['style'] === 'plain' || project['style'] === 'bold');
  check(typeof project['narration'] === 'boolean');
  if (project['speaker'] !== null) checkSpeaker(project['speaker']);
  if (!Array.isArray(shots) || shots.length < 1 || shots.length > FILM_SHOT_LIMIT) throw new FilmProjectError();
  check(new Set(shots.map(checkShot)).size === shots.length);
  if (project['music'] !== null) check(isGenerationUuid(record(project['music'], ['jobId'])['jobId']));
  return structuredClone(project) as unknown as FilmProject;
}

/** 提交给平台的配音请求，首尾空白不念。`revision` 是现在的能力修订号。 */
export function filmVoiceRequest(speaker: FilmSpeaker, revision: number, text: string): TextToSpeechJobRequest {
  return validateAudioJobRequest({
    kind: 'audio',
    operation: 'text-to-speech',
    ...speaker,
    providerRevision: revision,
    text
  });
}

/** 是不是同一个声音，语速和语言也要一样。 */
export function sameSpeaker(left: FilmSpeaker, right: FilmSpeaker): boolean {
  return (
    left.providerInstanceId === right.providerInstanceId &&
    left.modelId === right.modelId &&
    left.language === right.language &&
    left.voiceId === right.voiceId &&
    left.speed === right.speed
  );
}

/**
 * 镜头的配音状态。
 *
 * - `silent`：没有文案，不用配音
 * - `missing`：有文案，还没有配音
 * - `reworded`：配音之后改过文案，要重做或改回
 * - `recast`：配音之后全片换了声音，要重做或换回
 * - `ready`：配音与文案、声音都一致
 */
export type FilmVoiceState = 'silent' | 'missing' | 'reworded' | 'recast' | 'ready';

/** 判断一个镜头的配音状态。首尾空白不影响配音，不算改过。 */
export function filmVoiceState(project: FilmProject, shot: FilmShot): FilmVoiceState {
  const text = shot.text.trim();
  if (!text) return 'silent';
  if (!shot.voice) return 'missing';
  if (shot.voice.text.trim() !== text) return 'reworded';
  return !project.speaker || sameSpeaker(project.speaker, shot.voice.speaker) ? 'ready' : 'recast';
}

/** 这个镜头实际会播放的配音。工程不用配音，或镜头没有文案时没有。 */
export function playedVoice(project: FilmProject, shot: FilmShot): FilmVoice | null {
  return project.narration && filmVoiceState(project, shot) !== 'silent' ? shot.voice : null;
}

/** 本机现有、可以读取的素材。 */
export interface FilmSources {
  images: ReadonlySet<string>;
  audio: ReadonlySet<string>;
}
/** 缺素材的镜头，`true` 表示缺。 */
export interface FilmMissingShot {
  shotId: string;
  image: boolean;
  voice: boolean;
}
/** 工程缺少的素材。`shots` 只列有缺失的镜头，按播放顺序。 */
export interface FilmMissingSources {
  shots: FilmMissingShot[];
  music: boolean;
}

/** 找出素材已经不在本机的镜头。只看会用到的：不播放的配音不算缺。 */
export function missingFilmSources(project: FilmProject, sources: FilmSources): FilmMissingSources {
  const shots = project.shots.map(shot => {
    const voice = playedVoice(project, shot);
    return {
      shotId: shot.id,
      image: !sources.images.has(shot.imageJobId),
      voice: voice !== null && !sources.audio.has(voice.jobId)
    };
  });
  return {
    shots: shots.filter(shot => shot.image || shot.voice),
    music: project.music !== null && !sources.audio.has(project.music.jobId)
  };
}
