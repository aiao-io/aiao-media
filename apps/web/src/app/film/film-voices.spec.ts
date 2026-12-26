import {
  createFilmProject,
  createFilmShot,
  filmTimeline,
  updateFilmShot,
  type FilmProject
} from '@aiao-media/domain/film';
import { signal } from '@angular/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ProviderFailure } from '../local-provider';
import type { ProductClient } from '../product-client';
import { fakePlatform, fakeStore, speech, speechCatalog, uuid } from './film-fixture';
import { FilmVoices } from './film-voices';

const film = (id: number, ...texts: string[]): FilmProject =>
  createFilmProject(
    uuid(id),
    texts.map((text, n) => ({ ...createFilmShot(uuid(id * 100 + n + 1), uuid(100 + n)), text }))
  );
const rejected = async (accept: () => Promise<void>) => {
  await accept();
  throw new ProviderFailure('平台拒绝本次媒体任务，预占积分将释放。', true);
};
const uncertain = async (accept: () => Promise<void>) => {
  await accept();
  throw new ProviderFailure('平台没有拿到确定媒体结果，本次不扣积分。');
};
const offline = async (accept: () => Promise<void>) => {
  await accept();
  throw new TypeError('Failed to fetch');
};

describe('按镜头配音', () => {
  let confirm: ReturnType<typeof vi.spyOn>;
  let fetcher: ReturnType<typeof vi.spyOn>;
  const opened: FilmVoices[] = [];
  beforeEach(() => {
    confirm = vi.spyOn(window, 'confirm').mockReturnValue(true);
    fetcher = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json(speechCatalog(speech)));
    const locks = { request: async (_name: string, _options: object, work: () => Promise<unknown>) => work() };
    Object.defineProperty(navigator, 'locks', { value: locks, configurable: true });
  });
  afterEach(() => {
    for (const voices of opened.splice(0)) voices.close();
    Reflect.deleteProperty(navigator, 'locks');
    vi.restoreAllMocks();
  });

  /** 打开一个工程。同一个 `source` 再打开一次，就是刷新页面。 */
  async function open(project: FilmProject, source = fakeStore(5), options: { available?: number } = {}) {
    const current = signal<FilmProject | null>(project);
    let stored = project;
    const page = {
      authReady: signal(true),
      paused: signal(false),
      account: signal<string | null>('user'),
      userId: 'user',
      /** 存工程，和页面一样在提交之前调用。 */
      checkpoint: vi.fn(async () => void (stored = current()!))
    };

    const client = {
      authorization: vi.fn(async () => ({ userId: page.userId, session: { access_token: 'fixture' } })),
      credits: vi.fn(async () => ({ account: { available: options.available ?? 1000 } }))
    };
    const voices = new FilmVoices(source.store, {
      client: () => client as unknown as ProductClient,
      appSessionRequired: () => false,
      authReady: page.authReady,
      paused: page.paused,
      account: page.account,
      signInState: () => ({ available: true, disconnected: false, joint: false, signedOut: false, refusal: '' }),
      project: current,
      change: edit => current.update(value => value && edit(value)),
      checkpoint: page.checkpoint
    });
    opened.push(voices);
    // 页面上谁先谁后不一定，按能力目录后到的来
    await voices.resume();
    await voices.loadCatalog();
    const states = () => current()!.shots.map(shot => voices.shots().get(shot.id));
    const jobs = () => current()!.shots.map(shot => shot.voice?.jobId ?? null);
    const type = (n: number, text: string) =>
      current.update(value => updateFilmShot(value!, value!.shots[n].id, { text }));
    /** 存进本机的那一份，关页以后只剩它。 */
    const saved = () => stored;
    return { voices, current, saved, page, client, source, states, jobs, type };
  }

  it('先说明段数和总积分，取消就不提交；确认后每段提交一次，时长跟着配音', async () => {
    const platform = fakePlatform();
    const { voices, current, states } = await open(film(1, '第一句', '第二句话', '第三'));
    expect(voices.needed()).toHaveLength(3);
    expect(voices.cost()).toBe(6);
    confirm.mockReturnValueOnce(false);
    await voices.generate();
    expect(confirm).toHaveBeenLastCalledWith(expect.stringMatching(/3 段.*6 积分/));
    expect(platform.submitted()).toEqual([]);

    await voices.generate();
    expect(platform.submitted()).toEqual(['第一句', '第二句话', '第三']);
    expect(platform.confirmed).toEqual(['第一句', '第二句话', '第三']);
    expect(states()).toEqual(['ready', 'ready', 'ready']);
    // 开口前 200 毫秒，说完再留 250 毫秒，补齐到整帧
    expect(filmTimeline(current()!).shots.map(shot => shot.frameCount)).toEqual([23, 26, 20]);
    expect(voices.needed()).toEqual([]);
    expect(voices.busy()).toBe(false);
  });

  it('相同的文案只提交一次，几个镜头共用', async () => {
    const platform = fakePlatform();
    const { voices, jobs } = await open(film(1, '同一句', '同一句 ', '', '另一句'));
    expect(voices.cost()).toBe(4);
    await voices.generate();
    expect(platform.submitted()).toEqual(['同一句', '另一句']);
    expect(jobs()[0]).toBe(jobs()[1]);
    expect(jobs()[2]).toBeNull();
  });

  it('积分不够就一段都不提交', async () => {
    const platform = fakePlatform();
    const { voices } = await open(film(1, '甲', '乙'), fakeStore(5), { available: 3 });
    await voices.generate();
    expect(platform.calls).toEqual([]);
    expect(voices.problem()).toContain('4 积分');
    expect(voices.problem()).toContain('3 积分');
  });

  it('接单以后被拒的只影响那一个镜头，重试时只提交它', async () => {
    const platform = fakePlatform();
    platform.answer('乙', rejected);
    const { voices, states, current } = await open(film(1, '甲', '乙', '丙'));
    await voices.generate();
    expect(platform.submitted()).toEqual(['甲', '乙', '丙']);
    expect(states()).toEqual(['ready', 'missing', 'ready']);
    expect(voices.refusals().get('乙')).toContain('平台拒绝');
    expect(voices.cost()).toBe(2);

    platform.answer('乙', accept => accept());
    await voices.generate(current()!.shots[1].id);
    expect(platform.submitted()).toEqual(['甲', '乙', '丙', '乙']);
    expect(states()).toEqual(['ready', 'ready', 'ready']);
    expect(voices.refusals().size).toBe(0);
  });

  it('没有接单就停下，后面的不提交', async () => {
    const platform = fakePlatform();
    platform.answer('乙', async () => {
      throw new ProviderFailure('可用积分不足。', true);
    });
    const { voices, states } = await open(film(1, '甲', '乙', '丙'));
    await voices.generate();
    expect(platform.submitted()).toEqual(['甲', '乙']);
    expect(states()).toEqual(['ready', 'missing', 'missing']);
    expect(voices.problem()).toContain('可用积分不足');
    expect(voices.problem()).toContain('还有 2 段没有生成');
  });

  it('提交时能力刚好更新过：换成最新的并说明，再点一次就用新的', async () => {
    const platform = fakePlatform();
    platform.answer('甲', async () => {
      throw new ProviderFailure('平台没有接单。', true);
    });
    const { voices } = await open(film(1, '甲'));
    fetcher.mockImplementation(async () =>
      Response.json(speechCatalog({ ...speech, providerRevision: 2, credits: 3 }))
    );
    await voices.generate();
    expect(voices.problem()).toContain('刚刚更新过');
    expect(voices.cost()).toBe(3);
    platform.answer('甲', accept => accept());
    await voices.generate();
    expect(voices.problem()).toBe('');
    expect(voices.needed()).toEqual([]);
  });

  it('结果没能确认时停下，保持待核查；重新打开、再点生成都不重发', async () => {
    const platform = fakePlatform();
    platform.answer('乙', uncertain);
    const first = await open(film(1, '甲', '乙', '丙'));
    await first.voices.generate();
    expect(platform.submitted()).toEqual(['甲', '乙']);
    expect(first.states()).toEqual(['ready', 'review', 'missing']);
    first.voices.close();

    const again = await open(first.current()!, first.source);
    expect(again.states()).toEqual(['ready', 'review', 'missing']);
    await again.voices.generate();
    expect(platform.submitted()).toEqual(['甲', '乙', '丙']);
    expect(again.states()).toEqual(['ready', 'review', 'ready']);

    await again.voices.acknowledge('乙');
    expect(again.states()).toEqual(['ready', 'reviewed', 'ready']);
    expect(again.voices.needed()).toEqual([]);
    again.type(1, '乙。');
    expect(again.states()).toEqual(['ready', 'missing', 'ready']);
  });

  it('别的账号提交的要核对，由那个账号处理', async () => {
    const platform = fakePlatform();
    platform.answer('甲', uncertain);
    const { voices, page } = await open(film(1, '甲'));
    await voices.generate();
    expect(voices.reviewNotice('甲')).toBe('');
    page.account.set('other');
    expect(voices.reviewNotice('甲')).toContain('原账号');
    await voices.acknowledge('甲');
    expect(voices.shots().get(uuid(101))).toBe('review');
  });

  it('断线以后重新打开：接着取回，不重新提交，没提交过的仍然要再确认', async () => {
    const platform = fakePlatform();
    platform.answer('乙', offline);
    const first = await open(film(1, '甲', '乙', '丙'));
    await first.voices.generate();
    expect(platform.submitted()).toEqual(['甲', '乙']);
    expect(first.states()).toEqual(['ready', 'waiting', 'missing']);
    expect(first.voices.needed()).toEqual(['丙']);
    first.voices.close();

    platform.answer('乙', accept => accept());
    const again = await open(first.current()!, first.source);
    expect(platform.calls.at(-1)).toEqual({ text: '乙', again: true });
    expect(platform.submitted()).toEqual(['甲', '乙']);
    expect(again.states()).toEqual(['ready', 'ready', 'missing']);
  });

  describe('刚提交就关页', () => {
    const never = () => new Promise<never>(() => undefined);
    /** 生成时停在 `step`，再也不往下走，就是那一刻页面没了；然后重新打开。 */
    async function reopenAfter(
      step: (first: Awaited<ReturnType<typeof open>>) => void,
      beforeReopen: () => void = () => undefined
    ) {
      const first = await open(film(1, '甲'));
      step(first);
      void first.voices.generate();
      await new Promise<void>(resolve => setTimeout(resolve, 20));
      first.voices.close();
      beforeReopen();
      return open(first.saved(), first.source);
    }

    it('记下了提交、还没记下任务：镜头显示没有配音，同样的文案可以再提交', async () => {
      const platform = fakePlatform();
      const again = await reopenAfter(({ source }) => source.calls.savePreferences.mockImplementationOnce(never));
      expect(again.source.book.submissions).toMatchObject([{ firstSentAt: null }]);
      expect(platform.calls).toEqual([]);
      expect(again.states()).toEqual(['missing']);
      await again.voices.generate();
      expect(platform.submitted()).toEqual(['甲']);
      expect(again.states()).toEqual(['ready']);
      expect(again.source.book.submissions).toHaveLength(1);
    });

    it('记下了任务、还没发请求：问过平台没有接单，就能再提交', async () => {
      const platform = fakePlatform();
      const again = await reopenAfter(({ source }) =>
        source.calls.markMediaSubmissionSent.mockImplementationOnce(never)
      );
      expect(platform.submitted()).toEqual([]);
      expect(again.states()).toEqual(['missing']);
      expect(again.voices.refusals().get('甲')).toContain('尚未接单');
      await again.voices.generate();
      expect(platform.submitted()).toEqual(['甲']);
      expect(again.states()).toEqual(['ready']);
    });

    it('平台收到了、还没有回执：接着取回，不重新提交', async () => {
      const platform = fakePlatform();
      const again = await reopenAfter(
        () => platform.answer('甲', never),
        () => platform.answer('甲', accept => accept())
      );
      expect(platform.calls.at(-1)).toEqual({ text: '甲', again: true });
      expect(again.voices.busy()).toBe(false);
      expect(platform.submitted()).toEqual(['甲']);
      expect(again.states()).toEqual(['ready']);
    });
  });

  it('工程存不进本机时不提交：花了积分却记不下来', async () => {
    const platform = fakePlatform();
    const { voices, page } = await open(film(1, '甲'));
    page.checkpoint.mockRejectedValueOnce(new Error('成片工程还没有保存，请先处理冲突或重试保存。'));
    await voices.generate();
    expect(platform.calls).toEqual([]);
    expect(voices.problem()).toContain('还没有保存');
  });

  it('配音存好了、工程还没记下就关掉：重新打开时直接用上，不扣积分', async () => {
    const platform = fakePlatform();
    const before = film(1, '甲', '乙');
    const first = await open(before);
    await first.voices.generate();
    const speaker = first.current()!.speaker;
    first.voices.close();

    const again = await open({ ...before, speaker }, first.source);
    expect(again.states()).toEqual(['ready', 'ready']);
    expect(platform.submitted()).toEqual(['甲', '乙']);
  });

  it('还没选过声音的工程，以前配过同一句就先用上，剩下的才算积分', async () => {
    const platform = fakePlatform();
    const first = await open(film(1, '甲'));
    await first.voices.generate();
    const other = await open(film(2, '甲', '乙'), first.source);
    expect(other.voices.needed()).toEqual(['乙']);
    confirm.mockClear();
    await other.voices.generate();
    expect(confirm).toHaveBeenCalledWith(expect.stringMatching(/1 段.*2 积分/));
    expect(platform.submitted()).toEqual(['甲', '乙']);
    expect(other.states()).toEqual(['ready', 'ready']);
  });

  it('生成途中改了文案：正在做的那段仍然留下，可以改回；还没轮到的不再提交', async () => {
    const platform = fakePlatform();
    const { voices, states, type, current } = await open(film(1, '甲', '乙', '丙'));
    platform.answer('甲', async accept => {
      await accept();
      type(0, '改过的甲');
      type(1, '');
    });
    await voices.generate();
    expect(platform.submitted()).toEqual(['甲', '丙']);
    expect(states()).toEqual(['reworded', 'silent', 'ready']);
    expect(current()!.shots[0].voice?.text).toBe('甲');
    type(0, '甲');
    expect(states()[0]).toBe('ready');
  });

  it('全部配好以后改一句，只有这一个要重做', async () => {
    fakePlatform();
    const { voices, states, type, jobs } = await open(film(1, '甲', '乙', '丙'));
    await voices.generate();
    const [first, , third] = jobs();
    type(1, '新的乙');
    expect(states()).toEqual(['ready', 'reworded', 'ready']);
    expect(voices.cost()).toBe(2);
    await voices.generate();
    expect(states()).toEqual(['ready', 'ready', 'ready']);
    expect(jobs()[0]).toBe(first);
    expect(jobs()[2]).toBe(third);
  });

  it('换了声音，配过的都要重做；换回来就不用', async () => {
    fakePlatform();
    const { voices, states, current } = await open(film(1, '甲'));
    expect(voices.speaker()).toMatchObject({ language: 'zh-CN', voiceId: 'alloy', speed: 1 });
    expect(current()!.speaker).toBeNull();
    await voices.generate();
    voices.choose({ voiceId: 'onyx' });
    expect(states()).toEqual(['recast']);
    voices.choose({ voiceId: 'alloy' });
    expect(states()).toEqual(['ready']);
  });

  it('选过的声音平台不再提供：说明要重选，已有的配音照常用', async () => {
    const platform = fakePlatform();
    const { voices, states, type } = await open(film(1, '甲', '乙'));
    await voices.generate();
    fetcher.mockImplementation(async () =>
      Response.json(
        speechCatalog({ ...speech, parameters: { ...speech.parameters, voices: [{ id: 'onyx', label: '低沉' }] } })
      )
    );
    await voices.loadCatalog();
    type(1, '新的乙');
    expect(states()).toEqual(['ready', 'reworded']);
    expect(voices.blocked()).toContain('重新选');
    await voices.generate();
    expect(platform.submitted()).toEqual(['甲', '乙']);
  });

  it('没有选过时用第一个声音、正常语速，没有正常语速才用第一个', async () => {
    fetcher.mockImplementation(async () =>
      Response.json(speechCatalog({ ...speech, parameters: { ...speech.parameters, speeds: [0.75, 1, 1.25] } }))
    );
    const { voices } = await open(film(1, '甲'));
    expect(voices.speaker()).toMatchObject({ language: 'zh-CN', voiceId: 'alloy', speed: 1 });
    fetcher.mockImplementation(async () =>
      Response.json(speechCatalog({ ...speech, parameters: { ...speech.parameters, speeds: [0.75, 1.25] } }))
    );
    await voices.loadCatalog();
    expect(voices.speaker()).toMatchObject({ speed: 0.75 });
  });

  it('选过的模型平台撤掉了，换成现在提供的就能接着做；语言和语速还有就留着', async () => {
    const platform = fakePlatform();
    const { voices, current, states } = await open(film(1, '甲'));
    voices.choose({ language: 'en-US', speed: 1.2 });
    fetcher.mockImplementation(async () => Response.json(speechCatalog({ ...speech, providerInstanceId: uuid(91) })));
    await voices.loadCatalog();
    expect(voices.blocked()).toContain('重新选');
    voices.useOffered();
    expect(voices.blocked()).toBe('');
    expect(current()!.speaker).toEqual({
      providerInstanceId: uuid(91),
      modelId: 'fixture-tts',
      language: 'en-US',
      voiceId: 'alloy',
      speed: 1.2
    });
    await voices.generate();
    expect(platform.submitted()).toEqual(['甲']);
    expect(states()).toEqual(['ready']);
  });

  it('断线后在原地接着取回，取到以后不再留着断线的说明', async () => {
    const platform = fakePlatform();
    platform.answer('甲', offline);
    const { voices, states } = await open(film(1, '甲'));
    await voices.generate();
    expect(voices.problem()).toContain('结果还没有取完');
    expect(voices.fetchable()).toBe(1);
    platform.answer('甲', accept => accept());
    await voices.resume();
    expect(states()).toEqual(['ready']);
    expect(voices.problem()).toBe('');
    expect(platform.submitted()).toEqual(['甲']);
  });

  it('以前中断在记任务和结掉提交记录之间的，不挡住重新提交', async () => {
    const platform = fakePlatform();
    platform.answer('甲', rejected);
    const { voices, source, states } = await open(film(1, '甲'));
    await voices.generate();
    source.book.submissions[0].resultHandled = false;
    platform.answer('甲', accept => accept());
    await voices.generate();
    expect(states()).toEqual(['ready']);
    expect(platform.submitted()).toEqual(['甲', '甲']);
  });

  it('配音已经不在本机：指出来，重做以后换上新的', async () => {
    const platform = fakePlatform();
    const { voices, source, states, jobs } = await open(film(1, '甲'));
    await voices.generate();
    const [old] = jobs();
    source.audio.next([]);
    expect(states()).toEqual(['lost']);
    expect(voices.cost()).toBe(2);
    await voices.generate();
    expect(platform.submitted()).toEqual(['甲', '甲']);
    expect(states()).toEqual(['ready']);
    expect(jobs()[0]).not.toBe(old);
  });

  it('没有登录、正在核对工作区时说明原因，不提交；没有登录时也不读平台目录', async () => {
    const platform = fakePlatform();
    const { voices, page } = await open(film(1, '甲'));
    page.paused.set(true);
    expect(voices.blocked()).toContain('正在核对');
    await voices.generate();
    page.paused.set(false);
    page.authReady.set(false);
    expect(voices.blocked()).toContain('登录');
    await voices.generate();
    expect(platform.calls).toEqual([]);
    fetcher.mockClear();
    await voices.loadCatalog();
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('途中换了账号就停下，不用新账号的积分', async () => {
    const platform = fakePlatform();
    const { voices, page } = await open(film(1, '甲', '乙'));
    platform.answer('甲', async accept => {
      await accept();
      page.userId = 'other';
    });
    await voices.generate();
    expect(platform.submitted()).toEqual(['甲']);
    expect(voices.problem()).toContain('换了账号');
  });

  it('途中关掉工程或换了本机副本，后面的都不提交', async () => {
    const platform = fakePlatform();
    const { voices, current } = await open(film(1, '甲', '乙'));
    platform.answer('甲', async accept => {
      await accept();
      current.set(film(2, '乙'));
    });
    await voices.generate();
    expect(platform.submitted()).toEqual(['甲']);

    const other = await open(film(3, '丙', '丁'));
    platform.answer('丙', async accept => {
      await accept();
      other.voices.close();
    });
    await other.voices.generate();
    expect(platform.submitted()).toEqual(['甲', '丙']);
    expect(other.current()!.shots[0].voice).toBeNull();
  });

  it('用过 20 次以后，另一个 20 镜头的工程仍能全部提交，第一个工程的配音不变', async () => {
    const platform = fakePlatform();
    const lines = (name: string) => Array.from({ length: 20 }, (_, n) => `${name}第 ${n + 1} 句`);
    const first = await open(film(1, ...lines('甲')));
    platform.answer('甲第 20 句', uncertain);
    await first.voices.generate();
    const jobs = first.jobs();
    first.voices.close();

    const second = await open(film(2, ...lines('乙')), first.source);
    await second.voices.generate();
    expect(second.states()).toEqual(Array.from({ length: 20 }, () => 'ready'));
    expect(platform.submitted()).toHaveLength(40);
    second.voices.close();

    const again = await open(first.current()!, first.source);
    expect(again.jobs()).toEqual(jobs);
    expect(again.states()).toEqual([...Array.from({ length: 19 }, () => 'ready'), 'review']);
    expect(first.source.book.submissions.filter(item => !item.resultHandled)).toHaveLength(1);
    expect(platform.submitted()).toHaveLength(40);
  });
});
