import type { FilmProject } from '@aiao-media/domain/film';
import { signal } from '@angular/core';
import type { FilmProjectSnapshot } from '../../local-data';

/** 自动保存要用到的本机存储，`LocalMediaStore` 就是。 */
export interface FilmProjectPort {
  filmProject(id: string): Promise<FilmProjectSnapshot | null>;
  saveFilmProject(project: FilmProject, expectedRevision: number | null): Promise<FilmProjectSnapshot>;
}
/** `conflict`：别的窗口改过或删过，要由用户决定。`failed`：没写进去，可以再试。 */
export type FilmSaveStatus = 'saved' | 'dirty' | 'saving' | 'conflict' | 'failed';

/** 一个打开着的工程的自动保存：停手一会儿就写，发现别的窗口改过就停下。 */
export class FilmProjectSession {
  private readonly id: string;
  private revision: number | null;
  private project: FilmProject;
  private dirty = false;
  private closed = false;
  private running?: Promise<void>;
  private timer?: ReturnType<typeof setTimeout>;
  readonly status = signal<FilmSaveStatus>('saved');

  constructor(
    private readonly port: FilmProjectPort,
    opened: { project: FilmProject; revision: number | null },
    private readonly delay = 300
  ) {
    this.id = opened.project.id;
    this.project = opened.project;
    this.revision = opened.revision;
  }

  edit(project: FilmProject): void {
    if (this.closed) return;
    this.project = project;
    this.dirty = true;
    if (this.status() === 'conflict') return;
    this.status.set('dirty');
    clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.flush(), this.delay);
  }

  /** 把没写的写完。写不进去不抛错，看 `status`。 */
  flush(): Promise<void> {
    clearTimeout(this.timer);
    this.running ??= this.write().finally(() => (this.running = undefined));
    return this.running;
  }

  /** 离开这份本机副本之前调用：还有没存进去的就抛错，留在这里处理。 */
  async checkpoint(): Promise<void> {
    await this.flush();
    if (this.dirty) throw new Error('成片工程还没有保存，请先处理冲突或重试保存。');
  }

  /** 用这里的内容盖掉别的窗口写的，那边已经删掉就重新存一份。 */
  async overwrite(): Promise<void> {
    try {
      this.revision = (await this.port.filmProject(this.id))?.revision ?? null;
    } catch {
      this.status.set('failed');
      return;
    }
    this.dirty = true;
    this.status.set('dirty');
    await this.flush();
  }

  close(): void {
    this.closed = true;
    clearTimeout(this.timer);
  }

  private async write(): Promise<void> {
    // 写的途中又改了就接着写，直到没有新的
    while (this.dirty && !this.closed && this.status() !== 'conflict') {
      this.dirty = false;
      this.status.set('saving');
      try {
        this.revision = (await this.port.saveFilmProject(this.project, this.revision)).revision;
        if (!this.dirty) this.status.set('saved');
      } catch (error) {
        this.dirty = true;
        this.status.set((error as { code?: string }).code === 'conflict' ? 'conflict' : 'failed');
        return;
      }
    }
  }
}
