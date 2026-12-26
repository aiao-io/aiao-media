import { validateFilmProject, type FilmProject } from '@aiao-media/domain/film';
import { Entity, EntityBase, PropertyType, SyncType } from '@aiao/rx';
import { LocalMediaError } from './local-media-error';

/** 图文成片工程，一个工程一行。增删改都只动这一行，中断后要么是原样，要么已经完成。 */
@Entity({
  name: 'LocalFilmProject',
  tableName: 'local_film_project',
  namespace: 'media',
  log: false,
  sync: { type: SyncType.None },
  properties: [
    { name: 'projectId', type: PropertyType.string, required: true },
    { name: 'payload', type: PropertyType.string, required: true },
    { name: 'revision', type: PropertyType.integer, required: true }
  ],
  indexes: [{ name: 'local_film_project_id', properties: ['projectId'], unique: true }]
})
export class LocalFilmProject extends EntityBase {
  projectId!: string;
  payload!: string;
  revision!: number;
}

/** 已保存的工程。再次保存时要带上 `revision`，用来发现别的窗口改过。 */
export interface FilmProjectSnapshot {
  project: FilmProject;
  revision: number;
}
/** 列表里的一个工程。读不出来的 `project` 为空，只能删除。 */
export type LocalFilmProjectSummary = { id: string; revision: number; updatedAt: string } & (
  { status: 'saved'; project: FilmProject } | { status: 'broken'; project: null }
);

/** 读出一行工程，内容无效或与登记的标识对不上时报损坏。 */
export function readFilmProject(row: LocalFilmProject): FilmProjectSnapshot {
  try {
    const project = validateFilmProject(JSON.parse(row.payload));
    if (project.id === row.projectId) return { project, revision: row.revision };
  } catch {
    // 与标识对不上一样处理
  }
  throw new LocalMediaError('corrupt', '成片工程不可读；原数据保留，未覆盖。');
}

/** 列表用：一个工程损坏不影响其他工程。 */
export function filmProjectSummary(row: LocalFilmProject): LocalFilmProjectSummary {
  const base = { id: row.projectId, revision: row.revision, updatedAt: new Date(row.updatedAt).toISOString() };
  try {
    return { ...base, status: 'saved', project: readFilmProject(row).project };
  } catch {
    return { ...base, status: 'broken', project: null };
  }
}

/** 核对并序列化要保存的工程。 */
export function filmProjectPayload(project: FilmProject): string {
  try {
    return JSON.stringify(validateFilmProject(project));
  } catch {
    throw new LocalMediaError('write_failed', '成片工程内容无效，未保存；原数据未更改。');
  }
}
