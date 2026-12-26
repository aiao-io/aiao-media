import type {
  AudioGenerationJobSummary,
  AudioResultManifest,
  MediaCapabilityCatalog,
  TextToSpeechCapability
} from '@aiao-media/api-contracts';
import { AUDIO_DURATION_MAX_MS, AUDIO_TEXT_MAX_LENGTH, AUDIO_WAV_MAX_BYTES } from '@aiao-media/api-contracts';
import type { FilmProject } from '@aiao-media/domain/film';
import { BehaviorSubject, map } from 'rxjs';
import { vi } from 'vitest';
import type {
  FilmProjectSnapshot,
  LocalAssetSummary,
  LocalFilmProjectSummary,
  LocalMediaStore,
  LocalWorkSummary
} from '../../local-data';
import type { LocalWorkQuery } from '../../local-data/index';
import { LocalMediaError } from '../../local-data/local-media-error';
import * as log from '../../local-data/media-submissions';
import { ProviderFailure } from '../local-provider';
import * as relayApi from '../relay-task-client';

/** 测试用的标识，第 n 个。 */
export const uuid = (n: number) => `00000000-0000-4000-8000-${n.toString().padStart(12, '0')}`;

/** 画布在 jsdom 里不能用，换成只会量字宽的：一个字的宽度等于字号。 */
export function stubCanvas() {
  const context = {
    font: '',
    measureText: (text: string) => ({ width: [...text].length * Number(/(\d+)px/.exec(context.font)?.[1]) }),
    fillRect: vi.fn(),
    drawImage: vi.fn(),
    strokeText: vi.fn(),
    fillText: vi.fn()
  };
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(context as never);
  return context;
}

/** 一个声音文件。jsdom 的 Blob 读不成字节，这里补上。 */
export const soundFile = () => Object.assign(new Blob(['fixture']), { arrayBuffer: async () => new ArrayBuffer(8) });

/** 浏览器出声的替身，记下打开过的和安排过的声音。 */
export function fakeAudio() {
  const sources: { started: number[]; stopped: boolean; loop: boolean }[] = [];
  const contexts: ReturnType<typeof open>[] = [];
  let refused = false;
  const param = () => ({ value: 1, setValueAtTime: vi.fn(), linearRampToValueAtTime: vi.fn() });
  const open = () => ({
    currentTime: 0,
    outputLatency: 0,
    destination: {},
    resume: vi.fn(() => (refused ? new Promise<void>(() => undefined) : Promise.resolve())),
    close: vi.fn(async () => undefined),
    decodeAudioData: vi.fn(async () => ({ duration: 1 }) as AudioBuffer),
    createGain: () => ({ gain: param(), connect: (next: unknown) => next, disconnect: () => undefined }),
    createBufferSource: () => {
      const source = {
        buffer: null,
        loop: false,
        started: [] as number[],
        stopped: false,
        connect: (next: unknown) => next,
        disconnect: () => undefined,
        start: (...at: number[]) => void (source.started = at),
        stop: () => void (source.stopped = true)
      };
      sources.push(source);
      return source;
    }
  });
  const create = () => {
    const context = open();
    contexts.push(context);
    return context as unknown as AudioContext;
  };
  return { contexts, sources, create, refuse: () => (refused = true) };
}

/** 平台开放的配音：每段 2 积分。 */
export const speech: TextToSpeechCapability = {
  providerInstanceId: uuid(90),
  providerRevision: 1,
  kind: 'audio',
  operation: 'text-to-speech',
  label: '测试配音',
  modelId: 'fixture-tts',
  credits: 2,
  input: { textMaxLength: AUDIO_TEXT_MAX_LENGTH },
  parameters: {
    languages: ['zh-CN', 'en-US'],
    voices: [
      { id: 'alloy', label: '清亮' },
      { id: 'onyx', label: '低沉' }
    ],
    speeds: [1, 1.2]
  },
  output: { mediaTypes: ['audio/wav'], maxBytes: AUDIO_WAV_MAX_BYTES, maxDurationMs: AUDIO_DURATION_MAX_MS }
};
export const speechCatalog = (...capabilities: TextToSpeechCapability[]): MediaCapabilityCatalog => ({
  revision: 1,
  capabilities
});

/** 一段文案的配音结果，每个字 100 毫秒。 */
export const spoken = (text: string): AudioResultManifest => ({
  kind: 'audio',
  mediaType: 'audio/wav',
  format: 'wav',
  durationMs: text.length * 100,
  sampleRate: 32_000,
  channels: 1,
  bytes: 44 + text.length * 100 * 64,
  sha256: 'b'.repeat(64)
});

/**
 * 平台的替身，记下每一次请求。默认接单并生成；`answer` 按文案换成别的结果，抛错就是没有做成。
 * `again` 是凭令牌接着取，不是新的提交。
 */
export function fakePlatform() {
  const calls: { text: string; again: boolean }[] = [];
  const answers = new Map<string, (accept: () => Promise<void>) => Promise<void>>();
  const known = new Map<string, string>();
  const confirmed: string[] = [];
  vi.spyOn(relayApi, 'deleteRelayTask').mockResolvedValue(true);
  vi.spyOn(relayApi, 'runMediaRelayTask').mockImplementation(async run => {
    if (!run.request && !run.ticket.accepted && !known.has(run.id))
      throw new ProviderFailure('请求尚未接单，原标识已封存；本次未扣积分，可以重新生成。', true);
    const text = run.request ? (run.request as { text: string }).text : (known.get(run.id) ?? '');
    calls.push({ text, again: !run.request });
    known.set(run.id, text);
    const accept = async () => {
      if (!run.ticket.accepted) await run.accepted();
    };
    const cancelled = new Promise<never>((_resolve, reject) =>
      run.signal.addEventListener('abort', () => reject(run.signal.reason))
    );
    await Promise.race([(answers.get(text) ?? (accept => accept()))(accept), cancelled]);
    run.signal.throwIfAborted();
    return {
      kind: 'audio',
      blob: new Blob([text], { type: 'audio/wav' }),
      manifest: spoken(text),
      confirm: async () => void confirmed.push(text),
      discard: async () => undefined
    };
  });
  return {
    calls,
    confirmed,
    known,
    answer: (text: string, run: (accept: () => Promise<void>) => Promise<void>) => answers.set(text, run),
    /** 新提交的文案，续接的不算。 */
    submitted: () => calls.filter(call => !call.again).map(call => call.text)
  };
}

/** 本机的一段音频，第 n 个。 */
export const clip = (n: number, prompt: string, music: boolean, seconds: number) =>
  ({
    jobId: uuid(n),
    kind: 'audio',
    prompt,
    modelId: 'fixture',
    bytes: 10,
    status: 'saved',
    music,
    result: { ...spoken('字'), durationMs: seconds * 1000 }
  }) as LocalAssetSummary;

/** 本机存储的替身：图片、工程、配音、任务记录和版本核对。 */
export function fakeStore(images: number) {
  const works = new BehaviorSubject<LocalWorkSummary[]>(
    Array.from({ length: images }, (_, n) => ({
      jobId: uuid(100 + n),
      prompt: `图片 ${n + 1}`,
      modelId: 'fixture',
      bytes: 10,
      status: 'saved',
      createdAt: '2026-12-24T00:00:00.000Z'
    }))
  );
  const audio = new BehaviorSubject<LocalAssetSummary[]>([]);
  const preferences = new Map<string, { payload: string; revision: number }>();
  const book: log.MediaSubmissionBook = { version: 1, submissions: [] };
  const checkRevision = (key: string, revision: number | null) => {
    if ((preferences.get(key)?.revision ?? null) !== revision) throw new LocalMediaError('conflict', '别的窗口改过');
  };
  const saved = new Map<string, FilmProjectSnapshot>();
  const broken = new Set<string>();
  const store = {
    works$: ({ offset = 0, limit = 24 }: LocalWorkQuery = {}) =>
      works.pipe(map(items => items.slice(offset, offset + limit))),
    workCount$: () => works.pipe(map(items => items.length)),
    previewImage: vi.fn(async (jobId: string) => {
      if (!works.value.some(work => work.jobId === jobId)) throw new Error('gone');
      return { url: `blob:${jobId}`, mimeType: 'image/png' as const };
    }),
    release: vi.fn(),
    assets$: () => audio,
    listAssets: vi.fn(async () => audio.value),
    previewAsset: vi.fn(async (_kind: string, jobId: string) => `blob:${jobId}`),
    preference: vi.fn(async (key: string) => preferences.get(key) ?? null),
    savePreference: vi.fn(async (key: string, payload: string, revision: number | null) => {
      checkRevision(key, revision);
      preferences.set(key, { payload, revision: (revision ?? 0) + 1 });
    }),
    savePreferences: vi.fn(async (changes: { key: string; payload: string; revision: number | null }[]) => {
      for (const { key, revision } of changes) checkRevision(key, revision);
      for (const { key, payload, revision } of changes)
        preferences.set(key, { payload, revision: (revision ?? 0) + 1 });
    }),
    collection: vi.fn(async () =>
      (JSON.parse(preferences.get('tasks-v1')?.payload ?? '[]') as { id: string }[]).map(task => ({
        id: task.id,
        payload: JSON.stringify(task)
      }))
    ),
    mediaSubmissions: vi.fn(async () => structuredClone(book.submissions)),
    createMediaSubmission: vi.fn(async (request: log.MediaSubmissionRequest) =>
      log.createMediaSubmission(book, request)
    ),
    markMediaSubmissionSent: vi.fn(async (key: string) => log.markMediaSubmissionSent(book, key)),
    discardUnsentMediaSubmission: vi.fn(async (key: string) => log.discardUnsentMediaSubmission(book, key)),
    confirmMediaSubmission: vi.fn(async (key: string, job: log.MediaSubmissionJob) =>
      log.confirmMediaSubmission(book, key, job)
    ),
    markMediaSubmissionHandled: vi.fn(async (jobId: string) => log.markMediaSubmissionHandled(book, jobId)),
    saveMediaResult: vi.fn(async (job: AudioGenerationJobSummary) => {
      const work = { jobId: job.id, kind: 'audio', status: 'saved', result: job.result } as LocalAssetSummary;
      audio.next([...audio.value.filter(item => item.jobId !== job.id), work]);
    }),
    assetBlob: vi.fn(async (_kind: string, jobId: string) => {
      if (!audio.value.some(item => item.jobId === jobId)) throw new LocalMediaError('corrupt', '没有这段音频');
      return soundFile();
    }),
    filmProjects: vi.fn(async (): Promise<LocalFilmProjectSummary[]> => [
      ...[...saved].map(([id, { project, revision }]) => ({
        id,
        revision,
        updatedAt: '2026-12-24T00:00:00.000Z',
        status: 'saved' as const,
        project
      })),
      ...[...broken].map(id => ({
        id,
        revision: 1,
        updatedAt: '2026-12-24T00:00:00.000Z',
        status: 'broken' as const,
        project: null
      }))
    ]),
    filmProject: vi.fn(async (id: string) => saved.get(id) ?? null),
    saveFilmProject: vi.fn(async (project: FilmProject, revision: number | null) => {
      const old = saved.get(project.id);
      if ((old?.revision ?? null) !== revision) throw new LocalMediaError('conflict', '别的窗口改过');
      // 和真的一样：内容没有变就不写，版本也不变
      if (old && JSON.stringify(old.project) === JSON.stringify(project)) return old;
      const snapshot = { project, revision: (revision ?? 0) + 1 };
      saved.set(project.id, snapshot);
      return snapshot;
    }),
    deleteFilmProject: vi.fn(async (id: string) => {
      saved.delete(id);
      broken.delete(id);
    })
  };
  return { store: store as unknown as LocalMediaStore, calls: store, saved, broken, works, audio, preferences, book };
}
