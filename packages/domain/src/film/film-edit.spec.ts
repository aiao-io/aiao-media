import { describe, expect, it } from 'vitest';
import { addFilmShots, duplicateFilmShot, moveFilmShot, removeFilmShot, updateFilmShot } from './film-edit.ts';
import { createFilmProject, createFilmShot, FILM_SHOT_LIMIT, validateFilmProject } from './film-project.ts';

const id = (n: number) => `00000000-0000-4000-8000-${n.toString().padStart(12, '0')}`;
const film = (count: number) =>
  createFilmProject(
    id(0),
    Array.from({ length: count }, (_, n) => createFilmShot(id(n + 1), id(100 + n)))
  );
const ids = (project: { shots: { id: string }[] }) => project.shots.map(shot => Number(shot.id.slice(-12)));

describe('编辑镜头', () => {
  it('前移和后移只和相邻的镜头交换，到头了不动', () => {
    const project = film(3);
    expect(ids(moveFilmShot(project, id(2), -1))).toEqual([2, 1, 3]);
    expect(ids(moveFilmShot(project, id(2), 1))).toEqual([1, 3, 2]);
    expect(moveFilmShot(project, id(1), -1)).toBe(project);
    expect(moveFilmShot(project, id(3), 1)).toBe(project);
    expect(ids(project)).toEqual([1, 2, 3]);
  });

  it('复制出来的紧跟在后面，内容和配音一样，只有标识不同', () => {
    const speaker = { providerInstanceId: id(800), modelId: 'speech-1', language: 'zh-CN', voiceId: 'warm', speed: 1 };
    const voice = { jobId: id(900), text: '一句话', durationMs: 1200, speaker };
    const project = updateFilmShot(film(2), id(1), { text: '一句话', fit: 'contain', voice });
    const copied = duplicateFilmShot(project, id(1), id(50));
    expect(ids(copied)).toEqual([1, 50, 2]);
    expect(copied.shots[1]).toEqual({ ...project.shots[0], id: id(50) });
    expect(() => validateFilmProject(copied)).not.toThrow();
  });

  it('可以删除镜头，但要留下至少一个', () => {
    expect(ids(removeFilmShot(film(2), id(1)))).toEqual([2]);
    const single = film(1);
    expect(removeFilmShot(single, id(1))).toBe(single);
  });

  it('加进来的镜头按给的顺序排在最后', () => {
    const added = addFilmShots(film(2), [createFilmShot(id(50), id(100)), createFilmShot(id(51), id(100))]);
    expect(ids(added)).toEqual([1, 2, 50, 51]);
  });

  it('放不下时拒绝，不悄悄丢掉几个', () => {
    const project = film(FILM_SHOT_LIMIT);
    expect(() => addFilmShots(project, [createFilmShot(id(50), id(100))])).toThrow('最多 20 个镜头');
    expect(() => duplicateFilmShot(project, id(1), id(50))).toThrow('最多 20 个镜头');
  });

  it('改一个镜头不影响别的镜头，也不改原来的工程', () => {
    const project = film(2);
    const changed = updateFilmShot(project, id(2), { text: '改过', durationMs: 4500 });
    expect(changed.shots[1]).toMatchObject({ text: '改过', durationMs: 4500 });
    expect(changed.shots[0]).toBe(project.shots[0]);
    expect(project.shots[1].text).toBe('');
  });

  it('镜头已经不在时原样返回', () => {
    const project = film(2);
    expect(updateFilmShot(project, id(9), { text: '改过' })).toBe(project);
    expect(moveFilmShot(project, id(9), 1)).toBe(project);
    expect(removeFilmShot(project, id(9))).toBe(project);
    expect(duplicateFilmShot(project, id(9), id(50))).toBe(project);
  });
});
