import type { LocalAssetKind, LocalMediaStore } from '../local-data/index';
import { LocalMediaError, transcriptDownload } from '../local-data/index';
import { backupLimit, createArchive, packLocalBackup, type BackupSource, type BackupTask } from './local-backup';
import { publicProvider, type LocalProvider } from './local-provider';
import { unfinishedTask } from './task-journal';

export interface CopyFile {
  name: string;
  blob: Blob;
}
/** 一份 ZIP 里作品最多占这么多，留 4 MiB 给草稿、配置和任务记录。 */
const batchLimit = backupLimit - 4 * 1024 * 1024;

/**
 * 把一份没有打开的副本打包成可以下载的文件，不改动它：图片、草稿、旧版配置和任务记录打成能用「导入备份」读回的
 * ZIP，音频、视频和转写文本另外打包。每份不超过备份的上限，读完一份给一份。返回损坏、没有导出的作品数。
 */
export async function* exportCopy(store: LocalMediaStore): AsyncGenerator<CopyFile, number> {
  const date = new Date().toISOString().slice(0, 10);
  let skipped = 0;
  const works = await store.list();
  const images = works.filter(work => work.status === 'saved');
  skipped += works.length - images.length;
  let records: Records | null = await readRecords(store);
  // 每张图在 backup.json 里还有一条记录，提示词可能很长
  const batches = split(images, work => work.bytes + work.prompt.length * 4 + 1024);
  if (!batches.length && hasRecords(records)) batches.push([]);
  for (const [index, batch] of batches.entries()) {
    const sources: BackupSource[] = [];
    for (const work of batch) {
      const image = await unlessCorrupt(() => store.backupImage(work.jobId));
      if (image) sources.push({ jobId: work.jobId, createdAt: work.createdAt, image });
      else skipped++;
    }
    // 记录只放进第一份，重复导入不会多出来
    const content = records ?? emptyRecords;
    records = null;
    if (sources.length || hasRecords(content))
      yield { name: fileName('backup', date, index, batches.length), blob: await packLocalBackup(sources, content) };
  }

  const media = (await store.listMedia()).filter(work => work.kind !== 'image');
  const saved = media.filter(work => work.status === 'saved');
  skipped += media.length - saved.length;
  const groups = split(saved, work => (work.kind === 'transcript' ? work.text.length * 4 : work.bytes));
  for (const [index, group] of groups.entries()) {
    const files: Parameters<typeof createArchive>[0] = {};
    for (const work of group) {
      const blob = await unlessCorrupt(async () =>
        work.kind === 'transcript' ? transcriptDownload(work.result) : store.assetBlob(work.kind, work.jobId)
      );
      if (blob) files[mediaName(work.kind, work.jobId)] = [new Uint8Array(await blob.arrayBuffer()), { level: 0 }];
      else skipped++;
    }
    if (Object.keys(files).length)
      yield {
        name: fileName('media', date, index, groups.length),
        blob: new Blob([await createArchive(files)], { type: 'application/zip' })
      };
  }
  return skipped;
}

type Records = Parameters<typeof packLocalBackup>[1];
const emptyRecords: Records = { providers: [], defaultId: '', draft: null, tasks: [] };
const hasRecords = (records: Records): boolean =>
  !!records.draft || records.providers.length > 0 || records.tasks.length > 0;

async function readRecords(store: LocalMediaStore): Promise<Records> {
  const [draft, tasks, providers] = await Promise.all([
    store.studioDraft(),
    store.preference('tasks-v1'),
    store.preference('providers-v1')
  ]);
  const journal = (tasks ? JSON.parse(tasks.payload) : []) as BackupTask[];
  const legacy = (providers ? JSON.parse(providers.payload) : { providers: [], defaultId: '' }) as {
    providers: LocalProvider[];
    defaultId: string;
  };
  return {
    draft: draft?.state ?? null,
    tasks: journal.filter(task => task.request.kind === 'image' && !unfinishedTask(task)),
    providers: legacy.providers.map(publicProvider),
    defaultId: legacy.defaultId
  };
}

/** 按顺序分组，每组不超过上限；单个就超过上限的自己一组。 */
function split<T>(items: readonly T[], size: (item: T) => number): T[][] {
  const groups: T[][] = [];
  let used = 0;
  for (const item of items) {
    const next = size(item);
    if (!groups.length || used + next > batchLimit) {
      groups.push([]);
      used = 0;
    }
    groups[groups.length - 1].push(item);
    used += next;
  }
  return groups;
}

/** 坏掉的作品返回 null；一时读不出来照样抛出，不能当成坏的跳过。 */
async function unlessCorrupt<T>(read: () => Promise<T>): Promise<T | null> {
  try {
    return await read();
  } catch (error) {
    if (error instanceof LocalMediaError && error.code === 'corrupt') return null;
    throw error;
  }
}

function fileName(kind: 'backup' | 'media', date: string, index: number, count: number): string {
  return `aiao-previous-${kind}-${date}${count > 1 ? `-${index + 1}` : ''}.zip`;
}

function mediaName(kind: LocalAssetKind | 'transcript', id: string): string {
  if (kind === 'transcript') return `transcript-${id}.txt`;
  return kind === 'audio' ? `audio-${id}.wav` : `video-${id}.mp4`;
}
