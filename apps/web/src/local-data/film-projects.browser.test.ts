import type {
  AudioGenerationJobSummary,
  GenerationJobSummary,
  TextToSpeechJobRequest
} from '@aiao-media/api-contracts';
import { createFilmProject, createFilmShot, type FilmProject, type FilmShot } from '@aiao-media/domain/film';
import { AiaoRx, SyncType } from '@aiao/rx';
import { firstValueFrom } from 'rxjs';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { plainPrompt } from '../app/prompts/prompt-state';
import { configureLocalAdapter, localAdapterName } from '../platform/local-backend';
import { LocalMediaStore, MediaDraft } from './browser-media';

const providerInstanceId = '00000000-0000-4000-8000-000000000001';
const receipt = () => {
  const timestamp = new Date().toISOString();
  return {
    id: crypto.randomUUID(),
    status: 'completed' as const,
    createdAt: timestamp,
    updatedAt: timestamp,
    delivery: { status: 'available' as const, expiresAt: null, acknowledgedAt: null },
    failure: null
  };
};
const speech = (text: string): TextToSpeechJobRequest => ({
  kind: 'audio',
  operation: 'text-to-speech',
  providerInstanceId,
  providerRevision: 1,
  modelId: 'speech',
  language: 'zh-CN',
  voiceId: 'voice',
  speed: 1,
  text
});
const shot = (imageJobId: string, patch: Partial<FilmShot> = {}): FilmShot => ({
  ...createFilmShot(crypto.randomUUID(), imageJobId),
  ...patch
});
const film = (...shots: FilmShot[]): FilmProject => createFilmProject(crypto.randomUUID(), shots);

let store: LocalMediaStore, profileId: string;
const marker = () => localStorage.getItem(`aiao-local-schema-${profileId}`);
async function reopen(): Promise<void> {
  await store.close();
  store = await LocalMediaStore.open(profileId);
}
async function saveImage(color: string): Promise<string> {
  const canvas = new OffscreenCanvas(64, 64),
    context = canvas.getContext('2d')!;
  context.fillStyle = color;
  context.fillRect(0, 0, 64, 64);
  const job: GenerationJobSummary = {
    ...receipt(),
    request: {
      kind: 'image',
      operation: 'text-to-image',
      providerInstanceId,
      providerRevision: 1,
      modelId: 'fixture',
      prompt: color
    }
  };
  await store.saveResult(job, await canvas.convertToBlob({ type: 'image/png' }));
  return job.id;
}
async function saveVoice(text: string): Promise<{ jobId: string; text: string; durationMs: number }> {
  const fixture = await fetch(
    new URL('../../../../packages/api-contracts/tests/fixtures/minimax-tts.wav', import.meta.url)
  );
  const blob = new Blob([await fixture.arrayBuffer()], { type: 'audio/wav' });
  const job: AudioGenerationJobSummary = {
    ...receipt(),
    request: speech(text),
    result: { mediaType: 'audio/wav', format: 'wav', durationMs: 848, sampleRate: 32000, channels: 1, bytes: 55406 }
  };
  await store.saveMediaResult(job, blob);
  return { jobId: job.id, text, durationMs: 848 };
}
beforeEach(async () => {
  profileId = crypto.randomUUID();
  store = await LocalMediaStore.open(profileId);
});
afterEach(async () => {
  await store.close();
});

describe('真实数据库里的成片工程', () => {
  it('选图、排序、写文案、换画幅后重开，内容和顺序不变，原图摘要不变', async () => {
    const images: string[] = [];
    for (const color of ['red', 'orange', 'green', 'blue', 'purple']) images.push(await saveImage(color));
    const digests = () => Promise.all(images.map(async image => (await store.imageInfo(image)).sha256));
    const before = await digests();
    const first = film(...images.map((image, n) => shot(image, { text: `第 ${n + 1} 句` })));
    await store.saveFilmProject(first, null);
    const edited: FilmProject = {
      ...first,
      frame: '9:16',
      shots: [...[...first.shots].reverse(), shot(images[0], { fit: 'contain', durationMs: 4500 })]
    };
    await store.saveFilmProject(edited, 1);
    await reopen();
    expect(await store.filmProject(first.id)).toEqual({ project: edited, revision: 2 });
    expect(await store.filmProjects()).toMatchObject([{ id: first.id, revision: 2, status: 'saved', project: edited }]);
    expect(await digests()).toEqual(before);
  });

  it('图片或配音从作品库删除后指出是哪个镜头；删除工程不动素材和别的工程', async () => {
    const [kept, removed] = [await saveImage('red'), await saveImage('green')];
    const voice = await saveVoice('你好');
    const project = film(shot(removed), shot(kept, { text: '你好', voice }), shot(removed));
    const other = film(shot(kept));
    await store.saveFilmProject(project, null);
    await store.saveFilmProject(other, null);
    expect(await store.missingFilmSources(project)).toEqual({ shots: [], music: false });

    await store.delete(removed);
    await store.deleteAsset('audio', voice.jobId);
    expect(await store.missingFilmSources(project)).toEqual({
      shots: [
        { shotId: project.shots[0].id, image: true, voice: false },
        { shotId: project.shots[1].id, image: false, voice: true },
        { shotId: project.shots[2].id, image: true, voice: false }
      ],
      music: false
    });

    await store.deleteFilmProject(project.id);
    await reopen();
    expect((await store.filmProjects()).map(item => item.id)).toEqual([other.id]);
    expect((await store.list()).map(work => work.jobId)).toEqual([kept]);
  });

  it.each([0, 1, 3, 8, 20])('删除开始 %i 毫秒后关掉页面，重开后要么完整保留、要么已经删掉', async delay => {
    const image = await saveImage('red');
    const project = film(shot(image, { text: '一句话' }));
    const other = film(shot(image));
    await store.saveFilmProject(project, null);
    await store.saveFilmProject(other, null);
    await store.close();
    await deleteInClosingPage(project.id, delay);

    store = await LocalMediaStore.open(profileId);
    const left = await store.filmProject(project.id);
    if (left) expect(left).toEqual({ project, revision: 1 });
    await store.deleteFilmProject(project.id);
    expect((await store.filmProjects()).map(item => item.id)).toEqual([other.id]);
    expect((await store.list()).map(work => work.jobId)).toEqual([image]);
  });

  it('两个窗口同时保存只有一个成功，另一个报冲突', async () => {
    const project = film(shot(await saveImage('red')));
    await store.saveFilmProject(project, null);
    const results = await Promise.allSettled(
      (['9:16', '1:1'] as const).map(frame => store.saveFilmProject({ ...project, frame }, 1))
    );
    expect(results.map(result => result.status).sort()).toEqual(['fulfilled', 'rejected']);
    expect((await store.filmProject(project.id))?.revision).toBe(2);
  });

  it('只看得到当前工作区的工程', async () => {
    const project = film(shot(await saveImage('red')));
    await store.saveFilmProject(project, null);
    const other = await LocalMediaStore.open(crypto.randomUUID());
    try {
      expect(await other.filmProjects()).toEqual([]);
      expect(await other.filmProject(project.id)).toBeNull();
      await other.deleteFilmProject(project.id);
      expect(localStorage.getItem(`aiao-local-schema-${other.userId}`)).toBe('1');
    } finally {
      await other.close();
    }
    expect((await store.filmProject(project.id))?.project).toEqual(project);
  });

  it('旧版本的数据升级后草稿和作品都在，保存第一个工程时才提高版本标记', async () => {
    const image = await saveImage('red');
    const voice = await saveVoice('你好');
    await store.saveDraft('旧草稿', null);
    await store.saveStudioDraft(plainPrompt('旧编辑稿'), null);
    await store.close();
    await dropFilmTable(profileId);

    store = await LocalMediaStore.open(profileId);
    const old = async () => ({
      draft: await store.draft(),
      studio: (await store.studioDraft())?.revision,
      works: (await store.listMedia()).map(work => [work.kind, work.jobId, work.status])
    });
    const expected = {
      draft: { prompt: '旧草稿', revision: 1 },
      studio: 1,
      works: [
        ['image', image, 'saved'],
        ['audio', voice.jobId, 'saved']
      ]
    };
    expect(await old()).toEqual(expected);
    expect(await store.filmProjects()).toEqual([]);
    expect(marker()).toBe('1');

    await store.saveFilmProject(film(shot(image, { text: '你好', voice })), null);
    expect(marker()).toBe('3');
    await reopen();
    expect(await old()).toEqual(expected);
    expect(await store.filmProjects()).toHaveLength(1);
  });

  it('后来的提交把记录挤掉后，镜头与配音的对应仍在', async () => {
    const image = await saveImage('red');
    const voice = await saveVoice('第一个工程');
    const project = film(shot(image, { text: '第一个工程', voice }));
    const submit = async (text: string, jobId: string) => {
      const { key } = await store.createMediaSubmission(speech(text));
      await store.markMediaSubmissionSent(key);
      const job = { ...receipt(), id: jobId, request: speech(text), status: 'queued' as const, result: null };
      await store.confirmMediaSubmission(key, {
        ...job,
        delivery: { status: 'pending', expiresAt: null, acknowledgedAt: null }
      });
      await store.markMediaSubmissionHandled(jobId);
    };
    await submit('第一个工程', voice.jobId);
    await store.saveFilmProject(project, null);
    for (let n = 0; n < 32; n++) await submit(`第二个工程第 ${n + 1} 句`, crypto.randomUUID());
    expect((await store.mediaSubmissions()).some(item => item.jobId === voice.jobId)).toBe(false);
    await reopen();
    expect((await store.filmProject(project.id))?.project).toEqual(project);
    expect(await store.missingFilmSources(project)).toEqual({ shots: [], music: false });
  });
});

/** 旧版本的库里没有成片工程这张表，删掉它就是升级前的样子。 */
async function dropFilmTable(profile: string): Promise<void> {
  const db = new AiaoRx({
    dbName: `am1-${profile.replaceAll('-', '')}`,
    context: { userId: profile },
    entities: [MediaDraft],
    sync: { local: { adapter: localAdapterName }, type: SyncType.None }
  });
  await configureLocalAdapter(db);
  await db.connect(localAdapterName);
  const adapter = await firstValueFrom(db.localAdapter$);
  const tables = async () => {
    const found = await adapter.rawQuery!(
      `SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE '%local_film_project%'`
    );
    return found.rows.flat().map(String);
  };
  const [name] = await tables();
  await adapter.rawQuery!(`DROP TABLE "${name}"`);
  expect(await tables()).toEqual([]);
  await db.disconnectAll();
}

/** 另开一个同源页面打开这个工作区，开始删除工程后把页面整个关掉。 */
async function deleteInClosingPage(projectId: string, delay: number): Promise<void> {
  const page = document.createElement('iframe');
  const started = new Promise<void>((resolve, reject) => {
    const listen = (event: MessageEvent) => {
      if (event.source !== page.contentWindow) return;
      removeEventListener('message', listen);
      if (event.data === 'started') resolve();
      else reject(new Error(String(event.data)));
    };
    addEventListener('message', listen);
  });
  const source = new URL('./browser-media.ts', import.meta.url).href;
  // Vitest 把动态导入改写成经它的运行器加载，新开的页面里没有，按它给 Worker 准备的写法补上
  page.srcdoc = `<script type="module">
    globalThis.__vitest_browser_runner__ = { wrapDynamicImport: (load, specifier) => load(specifier) };
    try {
      const { LocalMediaStore } = await import(${JSON.stringify(source)});
      const store = await LocalMediaStore.open(${JSON.stringify(profileId)});
      const deleting = store.deleteFilmProject(${JSON.stringify(projectId)});
      parent.postMessage('started', '*');
      await deleting;
    } catch (error) {
      parent.postMessage(String(error), '*');
    }
  </script>`;
  document.body.append(page);
  await started;
  await new Promise(resolve => setTimeout(resolve, delay));
  page.remove();
}
