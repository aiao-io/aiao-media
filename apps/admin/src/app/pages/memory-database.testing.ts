/** 页面用例共用：一个连好的、只在内存里的工作台数据库。 */
import { AiaoRx, SyncType } from '@aiao/rx';
import { AiaoRxAdapterPGlite } from '@aiao/rx-adapter-pglite';
import { Blob as NodeBlob, File as NodeFile } from 'node:buffer';
import { vi } from 'vitest';
import { ENTITIES } from '../entities/workbench-entities';

/** 用完要 `destroy()`，并 `vi.unstubAllGlobals()`。 */
export async function memoryDatabase(dbName: string): Promise<AiaoRx> {
  // jsdom 的 File 没有 arrayBuffer，数据库解包时要用
  vi.stubGlobal('Blob', NodeBlob);
  vi.stubGlobal('File', NodeFile);
  const database = new AiaoRx({
    dbName,
    entities: [...ENTITIES],
    sync: { local: { adapter: 'pglite' }, type: SyncType.None }
  });
  database.adapter('pglite', rx => new AiaoRxAdapterPGlite(rx, { store: 'memory' }));
  await database.connect('pglite');
  return database;
}
