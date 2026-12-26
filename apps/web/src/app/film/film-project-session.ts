import { mergeFilmVoices, type FilmProject } from '@aiao-media/domain/film';
import { signal } from '@angular/core';
import type { FilmProjectSnapshot } from '../../local-data';

/** 自动保存要用到的本机存储，`LocalMediaStore` 就是。 */
export interface FilmProjectPort {
  filmProject(id: string): Promise<FilmProjectSnapshot | null>;
  saveFilmProject(project: FilmProject, expectedRevision: number | null): Promise<FilmProjectSnapshot>;
}
/** `conflict`：别的窗口改过或删过，要由用户决定。`failed`：没写进去，可以再试。 */
export type FilmSaveStatus = 'saved' | 'dirty' | 'saving' | 'conflict' | 'failed';
/** 改一次工程，没有要改的就原样返回。 */
export type FilmEdit = (project: FilmProject) => FilmProject;

const unsaved = '成片工程还没有保存，请先处理冲突或重试保存。';

/** 一个打开着的工程的自动保存：停手一会儿就写，发现别的窗口改过就停下。 */
export class FilmProjectSession {
  private readonly id: string;
  private revision: number | null;
  private project: FilmProject;
  /** 上次读到或存好的内容，撞上别的窗口时看那边改了什么。 */
  private base: FilmProject;
  private dirty = false;
  /** 还没存的里面有用户改的。 */
  private touched = false;
  /** 还没存的里面自动挂上的配音，撞上别的窗口时要在最新的内容上再挂一次。 */
  private attached: FilmEdit[] = [];
  private closed = false;
  private running?: Promise<void>;
  private timer?: ReturnType<typeof setTimeout>;
  readonly status = signal<FilmSaveStatus>('saved');

  constructor(
    private readonly port: FilmProjectPort,
    opened: { project: FilmProject; revision: number | null },
    /** 换成了别的窗口存的最新内容。 */
    private readonly replaced: (project: FilmProject) => void = () => undefined,
    private readonly delay = 300
  ) {
    this.id = opened.project.id;
    this.project = opened.project;
    this.base = opened.project;
    this.revision = opened.revision;
  }

  /** 用户改的。和别的窗口撞上时由用户决定留哪一份。 */
  edit(project: FilmProject): void {
    this.touched = true;
    this.change(project);
  }

  /** 自动挂上配音，不算用户改的。`again` 是挂的这一步，返回的就是 `project`。 */
  attach(project: FilmProject, again: FilmEdit): void {
    this.attached.push(again);
    this.change(project);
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
    if (this.dirty) throw new Error(unsaved);
  }

  /**
   * 花积分之前调用：存好，再和本机的版本对一遍，别的窗口存过新的就换成最新的。没有要存的时候，
   * 自动保存不会去看别的窗口。存不进去、别的窗口已经删掉时抛错，由用户处理。
   */
  async catchUp(): Promise<void> {
    for (;;) {
      await this.checkpoint();
      const { revision } = this;
      const latest = await this.port.filmProject(this.id);
      if (this.closed) return;
      // 读的时候又改了或者又存了，读到的可能是旧的
      if (this.dirty || this.running || this.revision !== revision) continue;
      if (latest?.revision === revision) return;
      if (latest) {
        this.take(latest, latest.project);
        return;
      }
      this.dirty = true;
      this.status.set('conflict');
      throw new Error(unsaved);
    }
  }

  /** 用这里的内容盖掉别的窗口写的，那边已经删掉就重新存一份。 */
  async overwrite(): Promise<void> {
    try {
      const stored = await this.port.filmProject(this.id);
      this.revision = stored?.revision ?? null;
      this.base = stored?.project ?? this.project;
    } catch {
      this.status.set('failed');
      return;
    }
    this.dirty = true;
    this.touched = true;
    this.status.set('dirty');
    await this.flush();
  }

  close(): void {
    this.closed = true;
    clearTimeout(this.timer);
  }

  private change(project: FilmProject): void {
    if (this.closed) return;
    this.project = project;
    this.dirty = true;
    if (this.status() === 'conflict') return;
    this.status.set('dirty');
    clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.flush(), this.delay);
  }

  private async write(): Promise<void> {
    // 写的途中又改了就接着写，直到没有新的
    while (this.dirty && !this.closed && this.status() !== 'conflict') {
      const { project, touched, attached } = this;
      this.dirty = false;
      this.touched = false;
      this.attached = [];
      this.status.set('saving');
      try {
        this.revision = (await this.port.saveFilmProject(project, this.revision)).revision;
        this.base = project;
        if (!this.dirty) this.status.set('saved');
      } catch (error) {
        this.dirty = true;
        this.touched ||= touched;
        this.attached = [...attached, ...this.attached];
        const conflicted = (error as { code?: string }).code === 'conflict';
        if (conflicted && (await this.join())) continue;
        this.status.set(conflicted ? 'conflict' : 'failed');
        return;
      }
    }
  }

  /**
   * 撞上了别的窗口。这边只有自动挂上的配音，就换成最新的内容再挂一次；用户在这边改过、那边只多了配音，
   * 就把那边的配音并进来。两边都改过内容，或者那边删掉了，由用户决定。返回有没有合好。
   */
  private async join(): Promise<boolean> {
    const latest = await this.port.filmProject(this.id).catch(() => null);
    if (!latest || this.closed) return false;
    const project =
      this.touched ?
        mergeFilmVoices(this.base, latest.project, this.project)
      : this.attached.reduce((current, again) => again(current), latest.project);
    if (!project) return false;
    this.take(latest, project);
    return true;
  }

  /** 换成别的窗口存的 `latest`，`project` 是在它上面又合进了这边的。 */
  private take(latest: FilmProjectSnapshot, project: FilmProject): void {
    this.revision = latest.revision;
    this.base = latest.project;
    this.project = project;
    this.dirty = project !== latest.project;
    if (!this.dirty) {
      this.attached = [];
      this.status.set('saved');
    }
    this.replaced(project);
  }
}
