import type { LocalMediaStore } from '../local-data';
import { LocalMediaError } from '../local-data/local-media-error';
import { relayOwnerChange, relayTickets, type RelayTicket } from './relay-task-client';

/** 本机任务记录最多这么多条，读取和备份都按它校验。 */
const limit = 100;

/** 记录满了先去掉最旧的、没有令牌的；有令牌的还能取回结果，留到最后。第一条是刚写的，不去掉。 */
export function trimJournal<T>(tasks: readonly T[], tickets: Record<string, RelayTicket>): T[] {
  const kept = [...tasks];
  while (kept.length > limit) {
    const settled = kept.map(task => !tickets[(task as { id: string }).id]).lastIndexOf(true);
    kept.splice(settled > 0 ? settled : kept.length - 1, 1);
  }
  return kept;
}

/**
 * 记下任务，连同它的令牌和提交账号一起写：刷新以后不会只看到任务、取不回结果。
 *
 * 图片、音视频和图文成片都写这几条，会同时写：遇到写冲突就照最新的再写一次，别的错误照样抛出。
 * @returns 写好以后的全部任务
 */
export async function writeTaskJournal<T extends { id: string }>(
  store: Pick<LocalMediaStore, 'preference' | 'savePreferences'>,
  task: T,
  ticket?: RelayTicket | null,
  submitter?: { key: string; id: string } | null
): Promise<T[]> {
  for (;;) {
    const row = await store.preference('tasks-v1');
    const relay = await store.preference('relay-tasks-v1');
    const submitters = submitter ? await store.preference(submitter.key) : null;
    const tickets = relayTickets(relay?.payload ?? null);
    const tasks: T[] = row ? JSON.parse(row.payload) : [];
    const next = trimJournal([task, ...tasks.filter(item => item?.id !== task.id)], tickets);
    const changes = [{ key: 'tasks-v1', payload: JSON.stringify(next), revision: row?.revision ?? null }];
    if (ticket) {
      const payload = JSON.stringify({ ...tickets, [task.id]: ticket });
      changes.push({ key: 'relay-tasks-v1', payload, revision: relay?.revision ?? null });
    }
    if (submitter) changes.push(relayOwnerChange(submitters, tickets, task.id, submitter.id, submitter.key));
    try {
      await store.savePreferences(changes, true);
      return next;
    } catch (error) {
      if (!(error instanceof LocalMediaError && error.code === 'conflict')) throw error;
    }
  }
}

/** 还没有结果、也没有核对过的任务。令牌只在这台设备的这份副本里，放进备份也取不回结果，只会让人再核对一次。 */
export const unfinishedTask = (task: { status: string; acknowledged?: boolean }): boolean =>
  !task.acknowledged && ['queued', 'processing', 'needs_review'].includes(task.status);
