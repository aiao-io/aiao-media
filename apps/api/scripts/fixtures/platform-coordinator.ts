import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { PlatformCoordinator } from '../../src/platform-coordinator.ts';
import type { WorkerEnv, WorkerRequest } from '../../src/worker-env.ts';

export function setup(
  overrides: Record<string, unknown> = {},
  request: WorkerRequest = async () => new Response('failure', { status: 500 })
) {
  const db = new DatabaseSync(':memory:');
  const storage = {
    sql: {
      exec<Row extends Record<string, SqlStorageValue>>(query: string, ...params: SqlStorageValue[]): Row[] {
        const stmt = db.prepare(query);
        return stmt.columns().length ?
            (stmt.all(...(params as SQLInputValue[])) as Row[])
          : (stmt.run(...(params as SQLInputValue[])), []);
      }
    },
    transactionSync<T>(operation: () => T): T {
      db.exec('BEGIN');
      try {
        const result = operation();
        db.exec('COMMIT');
        return result;
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    },
    async setAlarm() {
      return undefined;
    }
  };
  const env = {
    MEDIA_PLATFORM_MODELS: JSON.stringify([
      {
        id: 'test',
        name: '测试模型',
        baseUrl: 'https://api.example.com/v1',
        model: 'test-image',
        secret: 'TEST_PROVIDER_KEY',
        credits: 2,
        costMicros: 10
      }
    ]),
    MEDIA_PLATFORM_FREE_DAILY: '2',
    MEDIA_PLATFORM_DAILY_BUDGET_MICROS: '100',
    TEST_PROVIDER_KEY: 'private-key',
    MEDIA_RESULTS: {
      async put() {
        return undefined;
      }
    },
    ...overrides
  };
  return { engine: new PlatformCoordinator({ storage }, env as unknown as WorkerEnv, request), db, storage, env };
}
