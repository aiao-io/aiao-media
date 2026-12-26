import type { FilmProject } from '@aiao-media/domain/film';
import { BehaviorSubject, map } from 'rxjs';
import { vi } from 'vitest';
import type { FilmProjectSnapshot, LocalFilmProjectSummary, LocalMediaStore, LocalWorkSummary } from '../../local-data';
import type { LocalWorkQuery } from '../../local-data/index';
import { LocalMediaError } from '../../local-data/local-media-error';

/** 测试用的标识，第 n 个。 */
export const uuid = (n: number) => `00000000-0000-4000-8000-${n.toString().padStart(12, '0')}`;

/** 画布在 jsdom 里不能用，换成只会量字宽的：一个字的宽度等于字号。 */
export function stubCanvas() {
  const context = {
    font: '',
    measureText: (text: string) => ({ width: [...text].length * Number(/(\d+)px/.exec(context.font)?.[1]) }),
    fillRect: vi.fn(),
    drawImage: vi.fn(),
    strokeText: vi.fn(),
    fillText: vi.fn()
  };
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(context as never);
  return context;
}

/** 本机存储的替身：图片、工程和版本核对。 */
export function fakeStore(images: number) {
  const works = new BehaviorSubject<LocalWorkSummary[]>(
    Array.from({ length: images }, (_, n) => ({
      jobId: uuid(100 + n),
      prompt: `图片 ${n + 1}`,
      modelId: 'fixture',
      bytes: 10,
      status: 'saved',
      createdAt: '2026-12-24T00:00:00.000Z'
    }))
  );
  const saved = new Map<string, FilmProjectSnapshot>();
  const broken = new Set<string>();
  const store = {
    works$: ({ offset = 0, limit = 24 }: LocalWorkQuery = {}) =>
      works.pipe(map(items => items.slice(offset, offset + limit))),
    workCount$: () => works.pipe(map(items => items.length)),
    previewImage: vi.fn(async (jobId: string) => {
      if (!works.value.some(work => work.jobId === jobId)) throw new Error('gone');
      return { url: `blob:${jobId}`, mimeType: 'image/png' as const };
    }),
    release: vi.fn(),
    filmProjects: vi.fn(async (): Promise<LocalFilmProjectSummary[]> => [
      ...[...saved].map(([id, { project, revision }]) => ({
        id,
        revision,
        updatedAt: '2026-12-24T00:00:00.000Z',
        status: 'saved' as const,
        project
      })),
      ...[...broken].map(id => ({
        id,
        revision: 1,
        updatedAt: '2026-12-24T00:00:00.000Z',
        status: 'broken' as const,
        project: null
      }))
    ]),
    filmProject: vi.fn(async (id: string) => saved.get(id) ?? null),
    saveFilmProject: vi.fn(async (project: FilmProject, revision: number | null) => {
      if ((saved.get(project.id)?.revision ?? null) !== revision) throw new LocalMediaError('conflict', '别的窗口改过');
      const snapshot = { project, revision: (revision ?? 0) + 1 };
      saved.set(project.id, snapshot);
      return snapshot;
    }),
    deleteFilmProject: vi.fn(async (id: string) => {
      saved.delete(id);
      broken.delete(id);
    })
  };
  return { store: store as unknown as LocalMediaStore, calls: store, saved, broken, works };
}
