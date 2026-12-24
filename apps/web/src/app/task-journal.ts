import type { RelayTicket } from './relay-task-client';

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

/** 还没有结果、也没有核对过的任务。令牌只在这台设备的这份副本里，放进备份也取不回结果，只会让人再核对一次。 */
export const unfinishedTask = (task: { status: string; acknowledged?: boolean }): boolean =>
  !task.acknowledged && ['queued', 'processing', 'needs_review'].includes(task.status);
