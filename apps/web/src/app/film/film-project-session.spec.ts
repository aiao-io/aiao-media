import { createFilmProject, createFilmShot, type FilmProject } from '@aiao-media/domain/film';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FilmProjectSnapshot } from '../../local-data';
import { LocalMediaError } from '../../local-data/local-media-error';
import { FilmProjectSession } from './film-project-session';

const id = (n: number) => `00000000-0000-4000-8000-${n.toString().padStart(12, '0')}`;
const film = (text = ''): FilmProject => createFilmProject(id(0), [{ ...createFilmShot(id(1), id(100)), text }]);

/** 和本机数据库一样核对版本的存储。 */
function store(saved: FilmProjectSnapshot | null = null) {
  const state = { saved };
  const port = {
    filmProject: vi.fn(async () => state.saved),
    saveFilmProject: vi.fn(async (project: FilmProject, revision: number | null) => {
      if ((state.saved?.revision ?? null) !== revision) throw new LocalMediaError('conflict', '别的窗口改过');
      return (state.saved = { project, revision: (revision ?? 0) + 1 });
    })
  };
  return { state, port, text: () => state.saved?.project.shots[0].text };
}

describe('成片工程自动保存', () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  it('停手一会儿才写，连着改只写最后一次', async () => {
    const { port, text } = store({ project: film(), revision: 4 });
    const session = new FilmProjectSession(port, { project: film(), revision: 4 });
    expect(session.status()).toBe('saved');
    session.edit(film('一'));
    session.edit(film('一二'));
    expect(session.status()).toBe('dirty');
    await vi.advanceTimersByTimeAsync(299);
    expect(port.saveFilmProject).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(port.saveFilmProject).toHaveBeenCalledOnce();
    expect([text(), session.status()]).toEqual(['一二', 'saved']);
  });

  it('保存途中又改了，接着存新的，版本号对得上', async () => {
    const { port, state, text } = store();
    let release = () => undefined as void;
    port.saveFilmProject.mockImplementationOnce(async project => {
      await new Promise<void>(resolve => (release = resolve));
      return (state.saved = { project, revision: 1 });
    });
    const session = new FilmProjectSession(port, { project: film('一'), revision: null });
    session.edit(film('一'));
    const flushed = session.flush();
    session.edit(film('一二'));
    release();
    await flushed;
    expect([text(), state.saved?.revision, session.status()]).toEqual(['一二', 2, 'saved']);
  });

  it('同时要求保存几次，只写一次', async () => {
    const { port } = store();
    const session = new FilmProjectSession(port, { project: film(), revision: null });
    session.edit(film('一'));
    await Promise.all([session.flush(), session.flush(), session.checkpoint()]);
    expect(port.saveFilmProject).toHaveBeenCalledOnce();
  });

  it('别的窗口改过时停下来，不覆盖；换工作区前会拦住', async () => {
    const { port, state, text } = store({ project: film('别处改的'), revision: 5 });
    const session = new FilmProjectSession(port, { project: film(), revision: 4 });
    session.edit(film('这里改的'));
    await vi.advanceTimersByTimeAsync(300);
    expect(session.status()).toBe('conflict');
    session.edit(film('这里又改了'));
    await vi.advanceTimersByTimeAsync(1000);
    expect([port.saveFilmProject.mock.calls.length, text(), session.status()]).toEqual([1, '别处改的', 'conflict']);
    await expect(session.checkpoint()).rejects.toThrow('成片工程还没有保存');

    await session.overwrite();
    expect([text(), state.saved?.revision, session.status()]).toEqual(['这里又改了', 6, 'saved']);
    await expect(session.checkpoint()).resolves.toBeUndefined();
  });

  it('别的窗口删掉以后，可以用这里的内容重新存一份', async () => {
    const { port, state, text } = store(null);
    const session = new FilmProjectSession(port, { project: film(), revision: 4 });
    session.edit(film('还在写'));
    await session.flush();
    expect(session.status()).toBe('conflict');
    await session.overwrite();
    expect([text(), state.saved?.revision]).toEqual(['还在写', 1]);
  });

  it('写不进去时说明没保存，内容留着，再试能存进去', async () => {
    const { port, text } = store();
    port.saveFilmProject.mockRejectedValueOnce(new Error('disk'));
    const session = new FilmProjectSession(port, { project: film(), revision: null });
    session.edit(film('一'));
    await session.flush();
    expect(session.status()).toBe('failed');
    await expect(session.checkpoint()).resolves.toBeUndefined();
    expect([text(), session.status()]).toEqual(['一', 'saved']);
  });

  it('关掉以后不再写', async () => {
    const { port } = store();
    const session = new FilmProjectSession(port, { project: film(), revision: null });
    session.edit(film('一'));
    session.close();
    await vi.advanceTimersByTimeAsync(1000);
    await session.flush();
    expect(port.saveFilmProject).not.toHaveBeenCalled();
  });
});
