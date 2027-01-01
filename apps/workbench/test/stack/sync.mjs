/** 用户端的云同步：用同一套同步库开两台设备，一台新建一份草稿并推送，另一台拉下来。`existing` 是云端本来就有的记录，也要拉得到。 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { firstValueFrom } from 'rxjs';
import { MediaSyncRecord, openBackendAiaoRx } from '../../../api/dist-node/backend-rx.mjs';
import { rpc, supabase } from './stack.mjs';

export async function syncWork(person, existing = []) {
  const workspace = await rpc(person, 'media_ensure_workspace', { p_request_id: randomUUID() });
  const device = () =>
    openBackendAiaoRx({
      dbName: `workbench-stack-${randomUUID()}`,
      entities: [MediaSyncRecord],
      supabaseUrl: supabase.url,
      supabaseAnonKey: supabase.env.ANON_KEY,
      auth: { accessToken: person.token, userId: person.id, expiresAt: Date.now() + 3_600_000 },
      workspaceId: workspace.id,
      workspaceScopedEntities: [MediaSyncRecord],
      enableWorkingTree: true,
      store: 'memory'
    });
  const id = randomUUID();
  const [first, second] = [await device(), await device()];
  try {
    await first.db.syncManager.syncBranches();
    await first.db.entityManager.getRepository(MediaSyncRecord).create(
      first.db.entityManager.instantiate(MediaSyncRecord, {
        id,
        workspaceId: workspace.id,
        sourceId: id,
        kind: 'draft',
        payload: JSON.stringify({
          version: 1,
          state: { document: { type: 'doc', content: [] }, fields: [], values: {} }
        }),
        revision: 1,
        deleted: false,
        baseRevision: 0,
        createdBy: person.id,
        updatedBy: person.id
      })
    );
    const { pushResult } = await first.db.syncManager.sync();
    assert.equal(pushResult.pushed, 1);

    await second.db.syncManager.syncBranches();
    await second.db.syncManager.sync();
    for (const wanted of [id, ...existing]) {
      const where = { combinator: 'and', rules: [{ field: 'id', operator: '=', value: wanted }] };
      const pulled = await firstValueFrom(second.db.entityManager.getRepository(MediaSyncRecord).findAll({ where }));
      assert.deepEqual(
        pulled.map(record => record.id),
        [wanted]
      );
    }
  } finally {
    await first.close();
    await second.close();
  }
}
