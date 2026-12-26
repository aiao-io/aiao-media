import { describe, expect, it } from 'vitest';
import {
  createFilmProject,
  createFilmShot,
  FILM_SHOT_LIMIT,
  FilmProjectError,
  filmVoiceState,
  missingFilmSources,
  validateFilmProject,
  type FilmProject,
  type FilmShot
} from './film-project.ts';

const id = (n: number) => `00000000-0000-4000-8000-${n.toString().padStart(12, '0')}`;
const voice = (text: string, n = 900) => ({ jobId: id(n), text, durationMs: 1234.5 });
const project = (shots: FilmShot[] = [createFilmShot(id(1), id(101))]): FilmProject => createFilmProject(id(0), shots);

describe('工程数据', () => {
  it('新镜头铺满画面、没有文案和配音，时长 3 秒', () => {
    expect(createFilmShot(id(1), id(101))).toEqual({
      id: id(1),
      imageJobId: id(101),
      fit: 'cover',
      text: '',
      durationMs: 3000,
      voice: null
    });
  });

  it('写成 JSON 再读回来，镜头、顺序、文案、画幅和配音都不变', () => {
    const value: FilmProject = {
      ...project([
        { ...createFilmShot(id(3), id(101)), text: '第二张\n先放', voice: voice('第二张\n先放') },
        { ...createFilmShot(id(1), id(102)), fit: 'contain', durationMs: 1500 },
        { ...createFilmShot(id(2), id(101)), text: '同一张图片再用一次' }
      ]),
      frame: '9:16',
      style: 'bold',
      narration: false,
      music: { jobId: id(700) }
    };
    expect(validateFilmProject(JSON.parse(JSON.stringify(value)))).toEqual(value);
  });

  it('返回的是副本，改它不影响传入的对象', () => {
    const input = project();
    validateFilmProject(input).shots[0].text = '改过';
    expect(input.shots[0].text).toBe('');
  });

  it('最多 20 个镜头，至少 1 个', () => {
    const shots = (count: number) => Array.from({ length: count }, (_, n) => createFilmShot(id(n + 1), id(101)));
    expect(validateFilmProject(project(shots(FILM_SHOT_LIMIT))).shots).toHaveLength(20);
    expect(() => validateFilmProject(project(shots(21)))).toThrow(FilmProjectError);
    expect(() => validateFilmProject(project([]))).toThrow(FilmProjectError);
  });

  const shot = createFilmShot(id(1), id(101));
  it.each<[string, unknown]>([
    ['不是对象', null],
    ['不认识的版本', { ...project(), version: 2 }],
    ['多出来的字段', { ...project(), cloud: true }],
    ['缺少字段', { ...project(), music: undefined }],
    ['工程标识', { ...project(), id: 'film' }],
    ['画幅', { ...project(), frame: '4:3' }],
    ['样式', { ...project(), style: 'fancy' }],
    ['是否配音', { ...project(), narration: 'yes' }],
    ['音乐', { ...project(), music: { jobId: 'song' } }],
    ['镜头标识重复', project([shot, shot])],
    ['镜头标识', project([{ ...shot, id: '1' }])],
    ['图片', project([{ ...shot, imageJobId: '' }])],
    ['铺放方式', project([{ ...shot, fit: 'stretch' as 'cover' }])],
    ['文案超过一次配音的上限', project([{ ...shot, text: '字'.repeat(501) }])],
    ['时长太短', project([{ ...shot, durationMs: 900 }])],
    ['时长太长', project([{ ...shot, durationMs: 60_100 }])],
    ['时长不是整帧', project([{ ...shot, durationMs: 1050 }])],
    ['配音没有文案', project([{ ...shot, voice: voice('  ') }])],
    ['配音时长', project([{ ...shot, voice: { ...voice('你好'), durationMs: 0 } }])],
    ['配音时长不是数', project([{ ...shot, voice: { ...voice('你好'), durationMs: Number.NaN } }])],
    ['配音任务', project([{ ...shot, voice: { ...voice('你好'), jobId: 'tts' } }])]
  ])('拒绝无效数据：%s', (_name, value) => {
    expect(() => validateFilmProject(value)).toThrow(FilmProjectError);
  });
});

describe('镜头与配音的对应', () => {
  const said = { ...createFilmShot(id(1), id(101)), text: '春天来了。', voice: voice('春天来了。') };

  it('改了文案的镜头要重新配音，改回来又对上；别的镜头不受影响', () => {
    const other = { ...said, id: id(2) };
    expect([said, other].map(filmVoiceState)).toEqual(['ready', 'ready']);
    expect([{ ...said, text: '夏天来了。' }, other].map(filmVoiceState)).toEqual(['stale', 'ready']);
    expect(filmVoiceState({ ...said, text: ' 春天来了。\n' })).toBe('ready');
  });

  it('有文案没配音是待配音，没有文案的镜头不用配音', () => {
    expect(filmVoiceState({ ...said, voice: null })).toBe('missing');
    expect(filmVoiceState({ ...said, text: ' ', voice: null })).toBe('silent');
    expect(filmVoiceState({ ...said, text: '' })).toBe('silent');
  });
});

describe('素材缺失', () => {
  const shots = [
    { ...createFilmShot(id(1), id(101)), text: '一', voice: voice('一', 901) },
    { ...createFilmShot(id(2), id(102)), text: '二', voice: voice('二', 902) },
    { ...createFilmShot(id(3), id(102)), text: '三' }
  ];
  const film: FilmProject = { ...project(shots), music: { jobId: id(700) } };

  it('素材都在时没有缺失', () => {
    const available = { images: new Set([id(101), id(102)]), audio: new Set([id(901), id(902), id(700)]) };
    expect(missingFilmSources(film, available)).toEqual({ shots: [], music: false });
  });

  it('指出是哪几个镜头缺图片或配音，以及音乐缺不缺', () => {
    expect(missingFilmSources(film, { images: new Set([id(101)]), audio: new Set([id(902)]) })).toEqual({
      shots: [
        { shotId: id(1), image: false, voice: true },
        { shotId: id(2), image: true, voice: false },
        { shotId: id(3), image: true, voice: false }
      ],
      music: true
    });
  });

  it('不用配音，或文案已经清空时，不要求配音还在', () => {
    const available = { images: new Set([id(101), id(102)]), audio: new Set([id(700)]) };
    expect(missingFilmSources({ ...film, narration: false }, available).shots).toEqual([]);
    const cleared = { ...film, shots: film.shots.map(shot => ({ ...shot, text: '' })) };
    expect(missingFilmSources(cleared, available).shots).toEqual([]);
  });
});
