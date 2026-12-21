import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  relayResultKey,
  relayTaskTokenHash,
  relayTaskTokenHeader,
  sealRelayResult
} from '../../packages/api-contracts/src/contracts/relay-task.ts';

/** 用已收到结果的任务夹具演练冷恢复；不调用供应商。 */
export async function savedTask(directory, task, user, token) {
  const hash = await relayTaskTokenHash(token);
  const key = await relayResultKey(token, task, 'encrypt');
  const result = await sealRelayResult(key, new TextEncoder().encode('{"fixture":"saved-result"}'));
  const tasks = join(directory, 'tasks');
  const results = join(directory, 'results');
  await Promise.all([mkdir(tasks, { recursive: true, mode: 0o700 }), mkdir(results, { recursive: true, mode: 0o700 })]);
  const sqlite = new DatabaseSync(join(tasks, `${task}.sqlite`));
  try {
    sqlite.exec(`CREATE TABLE relay_task (
      task_id TEXT PRIMARY KEY, token_hash TEXT NOT NULL, fingerprint TEXT NOT NULL, status TEXT NOT NULL,
      upstream_status INTEGER, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, owner_id TEXT,
      cost INTEGER, credit_state TEXT
    )`);
    const now = Date.now();
    sqlite
      .prepare("INSERT INTO relay_task VALUES (?, ?, ?, 'received', 200, ?, ?, ?, 3, 'charged')")
      .run(task, hash, 'a'.repeat(64), now, now, user);
  } finally {
    sqlite.close();
  }
  await writeFile(join(results, `${task}.bin`), result, { flag: 'wx', mode: 0o600 });
  return {
    async verify(local, origin, session, outsider, otherApp) {
      const route = `${local}/api/relay/tasks/${task}`;
      const request = (path, method, access, deviceToken) =>
        fetch(route + path, {
          method,
          headers: {
            origin,
            ...(access ? { authorization: `Bearer ${access}` } : {}),
            ...(deviceToken ? { [relayTaskTokenHeader]: deviceToken } : {})
          }
        });
      const status = await request('', 'GET', session, token);
      assert.equal(status.status, 200);
      const state = await status.json();
      assert.equal(state.status, 'received');
      assert.equal(state.upstreamStatus, 200);
      const download = await request('/result', 'GET', session, token);
      assert.equal(download.status, 200);
      assert.deepEqual(new Uint8Array(await download.arrayBuffer()), result);
      for (const [access, deviceToken, code] of [
        [null, token, 401],
        [session, null, 404],
        [outsider, token, 404],
        [otherApp, token, 403]
      ])
        assert.equal((await request('/result', 'GET', access, deviceToken)).status, code);
      assert.equal((await request('/confirm', 'POST', session, token)).status, 204);
    }
  };
}
