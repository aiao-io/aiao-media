import { createFilmProject, createFilmShot, type FilmProject } from '@aiao-media/domain/film';
import { getEntityMetadata, type AiaoRx, type EntityType } from '@aiao/rx';
import { of } from 'rxjs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LocalMediaStore } from './browser-media';

type Row = Record<string, unknown> & { id: string };
interface Rule {
  field: string;
  operator: string;
  value: unknown;
}
const id = (n: number) => `00000000-0000-4000-8000-${n.toString().padStart(12, '0')}`;
const profile = id(1);
const marker = `aiao-local-schema-${profile}`;
const speaker = { providerInstanceId: id(800), modelId: 'speech', language: 'zh-CN', voiceId: 'voice', speed: 1 };
const film = (projectId = id(10)): FilmProject => ({
  ...createFilmProject(projectId, [
    {
      ...createFilmShot(id(21), id(101)),
      text: '一',
      voice: { jobId: id(901), text: '一', durationMs: 900.5, speaker }
    },
    createFilmShot(id(22), id(102))
  ]),
  music: { jobId: id(902) }
});

/** 按实体分开存的假数据库，够用来核对写入顺序、版本和失败处理；真实数据库见 film-projects.browser.test.ts。 */
function rig() {
  vi.stubGlobal(
    'BroadcastChannel',
    class {
      onmessage = null;
      postMessage = vi.fn();
      close = vi.fn();
    }
  );
  vi.stubGlobal('navigator', {
    locks: { request: async (_name: string, operation: () => Promise<unknown>) => operation() }
  });
  const tables = new Map<string, Row[]>();
  const table = (entity: EntityType) => {
    const { name } = getEntityMetadata(entity);
    if (!tables.has(name)) tables.set(name, []);
    return tables.get(name)!;
  };
  const matches = (row: Row, rule: Rule) =>
    rule.operator === 'in' ? (rule.value as unknown[]).includes(row[rule.field]) : row[rule.field] === rule.value;
  let clock = 0;
  const now = () => new Date(Date.UTC(2026, 11, 26, 0, 0, ++clock));
  const create = vi.fn();
  const remove = vi.fn();
  const adapter = {
    getRepository: (entity: EntityType) => ({
      find: async ({ where }: { where: { rules: Rule[] } }) =>
        table(entity).filter(row => where.rules.every(rule => matches(row, rule))),
      create: async (row: Row) => {
        create(row);
        Object.assign(row, { id: crypto.randomUUID(), createdAt: now(), updatedAt: now() });
        table(entity).push(row);
        return row;
      },
      update: async (row: Row, patch: object) => Object.assign(row, patch, { updatedAt: now() }),
      remove: async (row: Row) => {
        remove(row);
        table(entity).splice(table(entity).indexOf(row), 1);
        return row;
      }
    })
  };
  const database = {
    dispatchEvent: vi.fn(),
    localAdapter$: of(adapter),
    entityManager: {
      instantiate: (entity: EntityType, values: object) => Object.assign(Object.create(entity.prototype), values)
    }
  } as unknown as AiaoRx;
  const store = Reflect.construct(LocalMediaStore, [
    profile,
    database,
    {},
    'browser',
    async () => undefined
  ]) as LocalMediaStore;
  const rows = (name: string) => tables.get(name) ?? [];
  const seed = (name: string, ...values: object[]) =>
    tables.set(name, [...rows(name), ...values.map(value => ({ id: crypto.randomUUID(), ...value }))]);
  return { store, rows, seed, create, remove };
}
beforeEach(() => localStorage.clear());
afterEach(() => {
  vi.unstubAllGlobals();
});

describe('成片工程的本机保存', () => {
  it('保存后读回同样的工程，改动后版本加一，内容没变时不加', async () => {
    const { store } = rig();
    expect(await store.filmProject(id(10))).toBeNull();
    expect(await store.saveFilmProject(film(), null)).toEqual({ project: film(), revision: 1 });
    const vertical: FilmProject = { ...film(), frame: '9:16', shots: [...film().shots].reverse() };
    expect(await store.saveFilmProject(vertical, 1)).toEqual({ project: vertical, revision: 2 });
    expect(await store.saveFilmProject(vertical, 2)).toEqual({ project: vertical, revision: 2 });
    expect(await store.filmProject(id(10))).toEqual({ project: vertical, revision: 2 });
  });

  it('另一窗口改过、删过或先建了同一个工程时，不覆盖对方', async () => {
    const { store } = rig();
    await store.saveFilmProject(film(), null);
    const other: FilmProject = { ...film(), frame: '1:1' };
    await store.saveFilmProject(other, 1);
    await expect(store.saveFilmProject(film(), 1)).rejects.toMatchObject({ code: 'conflict' });
    await expect(store.saveFilmProject(film(), null)).rejects.toMatchObject({ code: 'conflict' });
    expect((await store.filmProject(id(10)))?.project).toEqual(other);
    await store.deleteFilmProject(id(10));
    await expect(store.saveFilmProject(other, 2)).rejects.toMatchObject({ code: 'conflict' });
    expect(await store.filmProjects()).toEqual([]);
  });

  it('先提高版本标记再写第一个工程；只是打开或列出时不提高', async () => {
    const { store, create } = rig();
    await store.filmProjects();
    expect(localStorage.getItem(marker)).toBe('1');
    create.mockImplementation(() => expect(localStorage.getItem(marker)).toBe('3'));
    await store.saveFilmProject(film(), null);
    expect(create).toHaveBeenCalledOnce();
  });

  it('版本标记写不进去时不保存工程', async () => {
    const { store, rows } = rig();
    vi.stubGlobal('localStorage', {
      getItem: () => '1',
      setItem: () => {
        throw new DOMException('full', 'QuotaExceededError');
      }
    });
    await expect(store.saveFilmProject(film(), null)).rejects.toMatchObject({ code: 'unavailable' });
    expect(rows('LocalFilmProject')).toEqual([]);
  });

  it('无效的工程不写入，也不提高版本标记', async () => {
    const { store, rows } = rig();
    await store.filmProjects();
    await expect(store.saveFilmProject({ ...film(), shots: [] }, null)).rejects.toMatchObject({ code: 'write_failed' });
    expect(rows('LocalFilmProject')).toEqual([]);
    expect(localStorage.getItem(marker)).toBe('1');
  });

  it('读不出来的工程照样列出、可以删除，但不会被覆盖，也不影响别的工程', async () => {
    const { store, rows, seed } = rig();
    await store.saveFilmProject(film(id(11)), null);
    const damaged = { projectId: id(10), payload: '{"version":9}', revision: 4, updatedAt: new Date(0) };
    // 内容与登记的标识对不上，同样不能当作这个工程打开
    const swapped = { projectId: id(12), payload: JSON.stringify(film()), revision: 1, updatedAt: new Date(1) };
    seed('LocalFilmProject', damaged, swapped);
    expect((await store.filmProjects()).map(item => [item.id, item.status])).toEqual([
      [id(11), 'saved'],
      [id(12), 'broken'],
      [id(10), 'broken']
    ]);
    await expect(store.filmProject(id(10))).rejects.toMatchObject({ code: 'corrupt' });
    await expect(store.saveFilmProject(film(), 4)).rejects.toMatchObject({ code: 'corrupt' });
    expect(rows('LocalFilmProject')).toContainEqual(expect.objectContaining(damaged));
    await store.deleteFilmProject(id(10));
    expect((await store.filmProjects()).map(item => item.id)).toEqual([id(11), id(12)]);
  });

  it('最近改过的工程排在前面', async () => {
    const { store } = rig();
    for (const n of [10, 11, 12]) await store.saveFilmProject(film(id(n)), null);
    await store.saveFilmProject({ ...film(id(10)), frame: '1:1' }, 1);
    const projects = await store.filmProjects();
    expect(projects.map(item => item.id)).toEqual([id(10), id(12), id(11)]);
    expect(projects[0]).toMatchObject({ revision: 2, status: 'saved', project: { frame: '1:1' } });
  });

  it('删除失败时工程完整保留，可以再删；删除不存在的工程不报错', async () => {
    const { store, remove } = rig();
    await store.saveFilmProject(film(), null);
    remove.mockImplementationOnce(() => {
      throw new Error('disk');
    });
    await expect(store.deleteFilmProject(id(10))).rejects.toThrow('disk');
    expect((await store.filmProject(id(10)))?.project).toEqual(film());
    await store.deleteFilmProject(id(10));
    await store.deleteFilmProject(id(10));
    expect(await store.filmProjects()).toEqual([]);
  });

  it('按镜头指出本机没有的图片和配音；没保存好或损坏的也算没有', async () => {
    const { store, seed } = rig();
    seed('LocalImageWork', { jobId: id(101), stage: 'ready' }, { jobId: id(102), stage: 'ready' });
    seed(
      'LocalMediaAsset',
      { jobId: id(901), kind: 'audio', stage: 'ready' },
      { jobId: id(902), kind: 'audio', stage: 'ready' }
    );
    expect(await store.missingFilmSources(film())).toEqual({ shots: [], music: false });

    const broken = rig();
    broken.seed('LocalImageWork', { jobId: id(101), stage: 'saving' }, { jobId: id(102), stage: 'ready' });
    broken.seed(
      'LocalMediaAsset',
      { jobId: id(901), kind: 'audio', stage: 'broken' },
      { jobId: id(902), kind: 'video', stage: 'ready' }
    );
    expect(await broken.store.missingFilmSources(film())).toEqual({
      shots: [{ shotId: id(21), image: true, voice: true }],
      music: true
    });
  });
});
