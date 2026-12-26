import {
  FILM_SHOT_LIMIT,
  FilmProjectError,
  filmVoiceState,
  sameSpeaker,
  type FilmProject,
  type FilmShot,
  type FilmVoice
} from './film-project.ts';

/** 换上新的镜头列表，超过上限时拒绝。 */
function withShots(project: FilmProject, shots: FilmShot[]): FilmProject {
  if (shots.length > FILM_SHOT_LIMIT) throw new FilmProjectError(`一个成片最多 ${FILM_SHOT_LIMIT} 个镜头。`);
  return { ...project, shots };
}
const indexOf = (project: FilmProject, shotId: string): number => project.shots.findIndex(shot => shot.id === shotId);

/** 修改一个镜头，其余镜头不动。镜头已经不在时原样返回，下面几个也一样。 */
export function updateFilmShot(
  project: FilmProject,
  shotId: string,
  change: Partial<Omit<FilmShot, 'id'>>
): FilmProject {
  if (indexOf(project, shotId) < 0) return project;
  return withShots(
    project,
    project.shots.map(shot => (shot.id === shotId ? { ...shot, ...change } : shot))
  );
}

/** 把镜头前移（-1）或后移（1）一位，已经到头时原样返回。 */
export function moveFilmShot(project: FilmProject, shotId: string, offset: -1 | 1): FilmProject {
  const from = indexOf(project, shotId);
  const to = from + offset;
  if (from < 0 || to < 0 || to >= project.shots.length) return project;
  const shots = [...project.shots];
  [shots[from], shots[to]] = [shots[to], shots[from]];
  return withShots(project, shots);
}

/** 在后面复制一份。文案没变，所以两个镜头共用同一次配音。 */
export function duplicateFilmShot(project: FilmProject, shotId: string, newId: string): FilmProject {
  const at = indexOf(project, shotId);
  if (at < 0) return project;
  const shots = [...project.shots];
  shots.splice(at + 1, 0, { ...shots[at], id: newId });
  return withShots(project, shots);
}

/** 删除镜头。工程至少要有一个镜头，只剩一个时原样返回。 */
export function removeFilmShot(project: FilmProject, shotId: string): FilmProject {
  if (project.shots.length === 1 || indexOf(project, shotId) < 0) return project;
  return withShots(
    project,
    project.shots.filter(shot => shot.id !== shotId)
  );
}

/** 按给的顺序加在最后。 */
export function addFilmShots(project: FilmProject, shots: readonly FilmShot[]): FilmProject {
  return withShots(project, [...project.shots, ...shots]);
}

/**
 * 给镜头换上一段配音。文案和声音都对得上、又没有配音可用的镜头都换上，所以相同的文案只配一次。
 *
 * @param waiting 等着这段配音的镜头。它们原来的配音已经不在本机，或者提交以后又改过文案，也要换上；
 *   改过文案的会显示成要重做或改回。
 * @returns 没有要换的就原样返回
 */
export function attachFilmVoice(
  project: FilmProject,
  voice: FilmVoice,
  waiting: ReadonlySet<string> = new Set()
): FilmProject {
  const takes = (shot: FilmShot): boolean => {
    const usable = filmVoiceState(project, shot) === 'ready';
    const fits =
      shot.text.trim() === voice.text.trim() && (!project.speaker || sameSpeaker(project.speaker, voice.speaker));
    return fits ? !usable || waiting.has(shot.id) : !usable && waiting.has(shot.id);
  };
  if (!project.shots.some(takes)) return project;
  return withShots(
    project,
    project.shots.map(shot => (takes(shot) ? { ...shot, voice } : shot))
  );
}

/** 除了配音和声音以外的内容，用来看有没有改过。 */
const contentOf = (project: FilmProject): string =>
  JSON.stringify({ ...project, speaker: null, shots: project.shots.map(shot => ({ ...shot, voice: null })) });

/**
 * 别的窗口只是给工程挂了配音、补了默认的声音时，把这些并进这里改过的工程。
 *
 * @param base 两边分开之前的工程
 * @param theirs 别的窗口存的
 * @param mine 这里改过的
 * @returns 别的窗口还改过内容、换过声音，或者两边选了不同的声音时是空的，要由用户决定留哪一份
 */
export function mergeFilmVoices(base: FilmProject, theirs: FilmProject, mine: FilmProject): FilmProject | null {
  const { speaker } = theirs;
  // 原来就选过声音，那边不一样就是换过；原来没有选过，看和这边选的是不是同一个
  const agreed = !speaker || sameSpeaker(base.speaker ?? mine.speaker ?? speaker, speaker);
  if (!agreed || contentOf(base) !== contentOf(theirs)) return null;
  const voiceOf = (project: FilmProject, shotId: string) =>
    project.shots.find(shot => shot.id === shotId)?.voice ?? null;
  const shots = mine.shots.map(shot => {
    const voice = voiceOf(theirs, shot.id);
    // 这边也换过配音的，用这边的
    return voice && shot.voice?.jobId === voiceOf(base, shot.id)?.jobId ? { ...shot, voice } : shot;
  });
  return withShots({ ...mine, speaker: mine.speaker ?? speaker }, shots);
}
