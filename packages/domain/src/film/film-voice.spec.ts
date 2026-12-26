import { describe, expect, it } from 'vitest';
import { attachFilmVoice, mergeFilmVoices, updateFilmShot } from './film-edit.ts';
import {
  createFilmProject,
  createFilmShot,
  type FilmProject,
  type FilmSpeaker,
  type FilmVoice
} from './film-project.ts';

const uuid = (n: number) => `00000000-0000-4000-8000-${n.toString().padStart(12, '0')}`;
const speaker: FilmSpeaker = {
  providerInstanceId: uuid(90),
  modelId: 'fixture-tts',
  language: 'zh-CN',
  voiceId: 'alloy',
  speed: 1
};
const voice = (n: number, text: string, by = speaker): FilmVoice => ({
  jobId: uuid(n),
  text,
  speaker: by,
  durationMs: 1000
});
const film = (...texts: string[]): FilmProject => ({
  ...createFilmProject(
    uuid(1),
    texts.map((text, n) => ({ ...createFilmShot(uuid(10 + n), uuid(20 + n)), text }))
  ),
  speaker
});
const jobs = (project: FilmProject) => project.shots.map(shot => shot.voice?.jobId ?? null);

describe('给镜头换上配音', () => {
  it('文案相同的镜头共用一段，别的镜头不动', () => {
    const project = film('甲', ' 甲 ', '乙', '');
    expect(jobs(attachFilmVoice(project, voice(50, '甲')))).toEqual([uuid(50), uuid(50), null, null]);
  });

  it('已经有配音可用的不换，没有要换的就原样返回', () => {
    const project = attachFilmVoice(film('甲'), voice(50, '甲'));
    expect(attachFilmVoice(project, voice(51, '甲'))).toBe(project);
    expect(attachFilmVoice(project, voice(51, '乙'))).toBe(project);
  });

  it('声音不是全片选的那个就不用', () => {
    const project = film('甲');
    expect(attachFilmVoice(project, voice(50, '甲', { ...speaker, speed: 1.2 }))).toBe(project);
  });

  it('等着这段配音的镜头改过文案也换上，之后可以改回', () => {
    const project = film('改过了', '别的');
    const next = attachFilmVoice(project, voice(50, '甲'), new Set([uuid(10)]));
    expect(jobs(next)).toEqual([uuid(50), null]);
    expect(next.shots[0].text).toBe('改过了');
  });

  it('原来那段已经不在本机时，等着的镜头换成新的；别人已经配好的不会被旧文案顶掉', () => {
    const project = attachFilmVoice(film('甲'), voice(50, '甲'));
    expect(jobs(attachFilmVoice(project, voice(51, '甲'), new Set([uuid(10)])))).toEqual([uuid(51)]);
    expect(attachFilmVoice(project, voice(51, '以前的文案'), new Set([uuid(10)]))).toBe(project);
  });
});

describe('并进另一个窗口挂上的配音', () => {
  const base = { ...film('甲', '乙'), speaker: null };
  const theirs = attachFilmVoice({ ...base, speaker }, voice(50, '甲'));
  const onyx = { ...speaker, voiceId: 'onyx' };

  it('那边只挂了配音、补了默认的声音：这边改过的都留着', () => {
    const mine = updateFilmShot({ ...base, frame: '9:16' as const }, uuid(11), { text: '改过的乙' });
    const merged = mergeFilmVoices(base, theirs, mine)!;
    expect([merged.frame, merged.speaker, merged.shots.map(shot => shot.text)]).toEqual([
      '9:16',
      speaker,
      ['甲', '改过的乙']
    ]);
    expect(jobs(merged)).toEqual([uuid(50), null]);
  });

  it('镜头换过顺序、删掉、新加的，按标识对上；两边都挂了就用这边的', () => {
    const [first, second] = attachFilmVoice({ ...base, speaker }, voice(51, '甲')).shots;
    const mine = { ...base, speaker, shots: [second, { ...first, id: uuid(12) }, first] };
    const both = attachFilmVoice(theirs, voice(52, '乙'));
    expect(jobs(mergeFilmVoices(base, both, mine)!)).toEqual([uuid(52), uuid(51), uuid(51)]);
    expect(jobs(mergeFilmVoices(base, both, { ...base, shots: [second] })!)).toEqual([uuid(52)]);
  });

  it('那边也改过内容：不合并', () => {
    const mine = { ...base, frame: '9:16' as const };
    for (const edited of [
      updateFilmShot(theirs, uuid(11), { text: '那边改的' }),
      { ...theirs, narration: false },
      { ...theirs, shots: [theirs.shots[1], theirs.shots[0]] }
    ])
      expect(mergeFilmVoices(base, edited, mine)).toBeNull();
  });

  it('那边换过声音，或者两边选了不同的声音：不合并；只有这边换过就用这边的', () => {
    expect(mergeFilmVoices({ ...base, speaker }, { ...base, speaker: onyx }, { ...base, speaker })).toBeNull();
    expect(mergeFilmVoices(base, theirs, { ...base, speaker: onyx })).toBeNull();
    expect(mergeFilmVoices({ ...base, speaker }, theirs, { ...base, speaker: onyx })?.speaker).toEqual(onyx);
  });
});
