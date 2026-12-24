import type { GenerationJobSummary, TranscriptResult } from '@aiao-media/api-contracts';
import { strFromU8, unzipSync } from 'fflate';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LocalMediaError, LocalMediaStore } from '../local-data/index';
import { LocalImageSourceError } from '../local-data/local-media-error';
import { readLocalBackup } from './local-backup';
import { exportCopy, type CopyFile } from './previous-copy';

const createdAt = '2026-10-01T00:00:00.000Z';
const providerInstanceId = '00000000-0000-4000-8000-000000000001';
const mib = 1024 * 1024;
const stores: LocalMediaStore[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const store of stores.splice(0)) await store.close();
});

async function open(): Promise<LocalMediaStore> {
  const store = await LocalMediaStore.open(crypto.randomUUID());
  stores.push(store);
  return store;
}
async function collect(store: LocalMediaStore): Promise<{ files: CopyFile[]; skipped: number }> {
  const files: CopyFile[] = [];
  const pack = exportCopy(store);
  for (;;) {
    const next = await pack.next();
    if (next.done) return { files, skipped: next.value };
    files.push(next.value);
  }
}
async function png(size = 16): Promise<Blob> {
  const canvas = new OffscreenCanvas(size, size);
  canvas.getContext('2d')!.fillRect(0, 0, size, size);
  return canvas.convertToBlob({ type: 'image/png' });
}
/** 图片后面接上补白，凑出指定大小；解码不受影响。 */
const padded = async (bytes: number) => {
  const image = await png();
  return new Blob([image, new Uint8Array(bytes - image.size)], { type: 'image/png' });
};
function job(id: string): GenerationJobSummary {
  return {
    id,
    request: {
      kind: 'image',
      operation: 'text-to-image',
      providerRevision: 1,
      providerInstanceId,
      modelId: 'fixture',
      prompt: '旧副本里的图'
    },
    status: 'completed',
    createdAt,
    updatedAt: createdAt,
    delivery: { status: 'available', expiresAt: null, acknowledgedAt: null },
    failure: null
  };
}
async function transcriptResult(text: string): Promise<TranscriptResult> {
  const bytes = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)));
  const sha256 = Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
  return { kind: 'transcript', text, language: 'zh', detectedLanguage: true, characters: text.length, sha256 };
}
/** 不真的写入，只替换列表和读取，用来摆出大文件和坏文件。 */
function stub(store: LocalMediaStore, images: Record<string, Blob | Error>) {
  vi.spyOn(store, 'list').mockResolvedValue(
    Object.entries(images).map(([jobId, image]) => ({
      jobId,
      prompt: '旧副本里的图',
      modelId: 'fixture',
      bytes: image instanceof Blob ? image.size : 1,
      status: 'saved' as const,
      createdAt
    }))
  );
  vi.spyOn(store, 'backupImage').mockImplementation(async id => {
    const image = images[id];
    if (image instanceof Error) throw image;
    return { blob: image, prompt: '旧副本里的图', modelId: 'fixture', providerInstanceId };
  });
}

describe('导出没有打开的本机副本', () => {
  it('真的存过的图片和草稿导出后，能用「导入备份」读回来；那份副本没有改动', async () => {
    const store = await open();
    const image = await png();
    const id = crypto.randomUUID();
    await store.saveResult(job(id), image);
    await store.saveStudioDraft({ document: { type: 'doc', content: [] }, fields: [], values: {} } as never, null);
    await store.savePreferences(
      [{ key: 'tasks-v1', payload: JSON.stringify([{ ...job(id), saved: true }]), revision: null }],
      true
    );
    const { files, skipped } = await collect(store);
    expect([files.map(file => file.name), skipped]).toEqual([
      [expect.stringMatching(/^aiao-previous-backup-\d{4}-\d{2}-\d{2}\.zip$/)],
      0
    ]);
    const { backup, files: images } = await readLocalBackup(new File([files[0].blob], 'backup.zip'));
    expect(backup.images.map(item => item.job.id)).toEqual([id]);
    expect(backup.tasks).toMatchObject([{ id, saved: true }]);
    expect(backup.draft).not.toBeNull();
    expect(await images[0].arrayBuffer()).toEqual(await image.arrayBuffer());
    expect(await store.list()).toHaveLength(1);
  });

  it('超过一份备份的上限时分成几份，每一份都能单独导入', async () => {
    const store = await open();
    const ids = Array.from({ length: 5 }, () => crypto.randomUUID());
    const large = await padded(15 * mib);
    stub(store, Object.fromEntries(ids.map(id => [id, large])));
    const { files } = await collect(store);
    expect(files.map(file => file.name.replace(/\d{4}-\d{2}-\d{2}/, '日期'))).toEqual([
      'aiao-previous-backup-日期-1.zip',
      'aiao-previous-backup-日期-2.zip'
    ]);
    const restored: string[] = [];
    for (const file of files) {
      const { backup } = await readLocalBackup(new File([file.blob], 'backup.zip'));
      restored.push(...backup.images.map(item => item.job.id));
    }
    expect(restored).toEqual(ids);
  });

  it('坏掉的图片跳过并计数，不拖住其他的；一时读不出来就停下，不当成坏的', async () => {
    const store = await open();
    const [good, bad] = [crypto.randomUUID(), crypto.randomUUID()];
    stub(store, { [bad]: new LocalImageSourceError('corrupt', '本地图片文件已缺失。'), [good]: await png() });
    const { files, skipped } = await collect(store);
    expect(skipped).toBe(1);
    const { backup } = await readLocalBackup(new File([files[0].blob], 'backup.zip'));
    expect(backup.images.map(item => item.job.id)).toEqual([good]);
    stub(store, { [good]: new LocalImageSourceError('unavailable', '本地图片暂不可读，未删除持久文件。') });
    await expect(collect(store)).rejects.toThrow('暂不可读');
  });

  it('音频、视频和转写文本另外打包成可以直接打开的文件', async () => {
    const store = await open();
    const [audio, video, broken] = Array.from({ length: 3 }, () => crypto.randomUUID());
    const [transcript, spoken] = [crypto.randomUUID(), crypto.randomUUID()];
    const result = await transcriptResult('转写内容');
    vi.spyOn(store, 'listMedia').mockResolvedValue([
      { kind: 'audio', jobId: audio, bytes: 3, status: 'saved' },
      { kind: 'video', jobId: video, bytes: 3, status: 'saved' },
      { kind: 'video', jobId: broken, bytes: 3, status: 'saved' },
      { kind: 'transcript', jobId: transcript, status: 'broken', result: null },
      { kind: 'transcript', jobId: spoken, status: 'saved', text: result.text, result }
    ] as never);
    vi.spyOn(store, 'assetBlob').mockImplementation(async (kind, id) => {
      if (id === broken) throw new LocalMediaError('corrupt', '本地媒体损坏。');
      return new Blob([kind]);
    });
    const { files, skipped } = await collect(store);
    expect(files.map(file => file.name)).toEqual([expect.stringMatching(/^aiao-previous-media-/)]);
    const contents = unzipSync(new Uint8Array(await files[0].blob.arrayBuffer()));
    expect(Object.fromEntries(Object.entries(contents).map(([name, bytes]) => [name, strFromU8(bytes)]))).toEqual({
      [`audio-${audio}.wav`]: 'audio',
      [`video-${video}.mp4`]: 'video',
      [`transcript-${spoken}.txt`]: '转写内容\n'
    });
    expect(skipped).toBe(2);
  });

  it('没取完的任务不放进备份：导入以后它没有令牌，只会让人核对一个取不回来的任务', async () => {
    const store = await open();
    const image = await png();
    const [saved, waiting, review, checked] = Array.from({ length: 4 }, () => crypto.randomUUID());
    await store.saveResult(job(saved), image);
    const pending = { status: 'pending', expiresAt: null, acknowledgedAt: null };
    const uncertain = {
      status: 'needs_review',
      delivery: { status: 'unavailable', expiresAt: null, acknowledgedAt: null },
      failure: { category: 'dispatch_uncertain', retryable: true }
    };
    const tasks = [
      { ...job(waiting), status: 'processing', delivery: pending },
      { ...job(review), ...uncertain },
      { ...job(checked), ...uncertain, acknowledged: true },
      { ...job(saved), saved: true }
    ];
    await store.savePreferences([{ key: 'tasks-v1', payload: JSON.stringify(tasks), revision: null }], true);
    const { files } = await collect(store);
    const { backup } = await readLocalBackup(new File([files[0].blob], 'backup.zip'));
    expect(backup.tasks.map(item => item.id)).toEqual([checked, saved]);
  });

  it('空的副本没有文件', async () => {
    expect(await collect(await open())).toEqual({ files: [], skipped: 0 });
  });
});
