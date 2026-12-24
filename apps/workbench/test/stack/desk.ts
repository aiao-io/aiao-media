/** 一个账号的编辑台：主干经 PostgREST 读，改动经命令服务推送。数据库验收和浏览器验收备数据用同一份。 */
import { randomUUID } from 'node:crypto';
import {
  EditorClient,
  readPullRevision,
  readTrunk,
  type Branch,
  type Fields,
  type TrunkVersion
} from '../../src/editor-client.ts';

export interface DeskOptions {
  /** 命令服务的地址，不带末尾的斜线 */
  readonly commands: string;
  readonly supabaseUrl: string;
  readonly supabaseKey: string;
  readonly teamId: string;
  readonly userId: string;
  readonly token: string;
}

export interface Desk {
  readonly client: EditorClient;
  trunk(): Promise<TrunkVersion[]>;
  latest(): Promise<TrunkVersion>;
  pullRevision(pullId: string): Promise<number>;
  /** 从最新的主干开一条分支，按标识改几条模板并推送。值为 null 是删除。 */
  edit(title: string, changes: Readonly<Record<string, Fields | null>>): Promise<Branch>;
}

export function openDesk({ commands, teamId, userId, token, supabaseUrl, supabaseKey }: DeskOptions): Desk {
  const client = new EditorClient({ commands, teamId, userId, token });
  const reading = { supabaseUrl, supabaseKey, teamId, token };
  const trunk = () => readTrunk(reading);
  const latest = async () => {
    const version = (await trunk()).at(-1);
    if (!version) throw new Error('主干还没有版本。');
    return version;
  };
  return {
    client,
    trunk,
    latest,
    pullRevision: pullId => readPullRevision(reading, pullId),
    async edit(title, changes) {
      const branch = client.branch(title, await latest());
      const records = new Map(branch.records);
      const idOf = (key: string) => [...records].find(([, fields]) => fields['key'] === key)?.[0];
      // 先找好记录再改：互换标识时，改完第一条就分不清了
      const edits = Object.entries(changes).map(([key, fields]) => [idOf(key) ?? randomUUID(), fields] as const);
      for (const [record, fields] of edits)
        if (fields) records.set(record, { ...records.get(record), ...fields });
        else records.delete(record);
      await client.push(branch, records, title);
      return branch;
    }
  };
}
