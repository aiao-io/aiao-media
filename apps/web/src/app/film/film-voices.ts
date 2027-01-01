import type {
  AudioGenerationJobSummary,
  TextToSpeechCapability,
  TextToSpeechJobRequest
} from '@aiao-media/api-contracts';
import {
  attachFilmVoice,
  filmVoiceRequest,
  filmVoiceState,
  sameSpeaker,
  type FilmProject,
  type FilmShot,
  type FilmSpeaker,
  type FilmVoice,
  type FilmVoiceState
} from '@aiao-media/domain/film';
import { computed, signal } from '@angular/core';
import type { Subscription } from 'rxjs';
import type { LocalAssetSummary, LocalMediaStore } from '../../local-data';
import { replacedSubmission, type LocalMediaSubmission } from '../../local-data/media-submissions';
import { confirmAction } from '../../platform/local-backend';
import { readMediaCapabilities } from '../media-generation/media-capabilities';
import { concluded, MediaTaskRunner, type MediaTask } from '../media-generation/media-task-runner';
import type { ProductClient } from '../product-client';
import { reviewRefusal, type SignInState } from '../task-review';
import type { FilmEdit } from './film-project-session';

/**
 * 一个镜头的配音现在怎么样，比 {@link FilmVoiceState} 多了这几种：
 *
 * - `lost`：配音已经不在本机，要重做
 * - `queued`、`working`：等着提交，正在生成
 * - `waiting`：提交过，结果还没有取回来，不会重新提交
 * - `review`：没能确认结果，要人核对
 * - `reviewed`：核对过，同样的文案不再提交
 */
export type FilmShotVoice = FilmVoiceState | 'lost' | 'queued' | 'working' | 'waiting' | 'review' | 'reviewed';

type VoiceTask = MediaTask & AudioGenerationJobSummary & { request: TextToSpeechJobRequest };

/** 用它的页面：账号的现状，和打开着的工程。 */
export interface FilmVoicesPage {
  client(): ProductClient;
  appSessionRequired(): boolean;
  /** 已经登录，可以用平台的能力。 */
  authReady(): boolean;
  /** 正在核对本机工作区，或者要用户先换过去，先不能提交。 */
  paused(): boolean;
  /** 要用户先换过去时的说明；只是在核对时是空的。 */
  switchReason(): string;
  /** 已经核对完的账号。 */
  account(): string | null;
  signInState(): SignInState;
  project(): FilmProject | null;
  /** 用户改的。 */
  change(edit: FilmEdit): void;
  /** 自动挂上的配音和默认的声音，不算用户改的。 */
  attach(edit: FilmEdit): void;
  /** 把工程存进本机，别的窗口存过新的就换成最新的。存不进去、已经被删掉就抛错。 */
  checkpoint(): Promise<void>;
  /** 别的窗口改成了不用配音，配音面板已经不在：生成停下的原因由页面来说。 */
  explain(reason: string): void;
  /** 提交过或者扣过积分，可用的积分变了。 */
  creditsChanged(): void;
}

/** 确认过的一批：给哪个工程、用什么声音、花谁的积分。途中变了就不再往下提交。 */
interface VoiceRun {
  readonly projectId: string;
  readonly speaker: FilmSpeaker;
  readonly capability: TextToSpeechCapability;
  readonly userId: string;
  readonly signal: AbortSignal;
  /** 这一批里提交出去的文案。说「没有扣积分」要照它来：声音、文案途中都可能改掉，从工程里看不出来。 */
  readonly submitted: Set<string>;
}

/** 旧版的配音任务没有记语言和语速，对不上，不算。 */
const isVoiceTask = (task: MediaTask): task is VoiceTask =>
  task.request.operation === 'text-to-speech' && 'text' in task.request;
const savedIds = (assets: readonly LocalAssetSummary[]): ReadonlySet<string> =>
  new Set(assets.filter(asset => asset.status === 'saved').map(asset => asset.jobId));
const pending: readonly FilmShotVoice[] = ['missing', 'reworded', 'recast', 'lost'];
const speakerOf = ({ request }: VoiceTask): FilmSpeaker => ({
  providerInstanceId: request.providerInstanceId,
  modelId: request.modelId,
  language: request.language,
  voiceId: request.voiceId,
  speed: request.speed
});
const firstSpeaker = ({ providerInstanceId, modelId, parameters }: TextToSpeechCapability): FilmSpeaker => ({
  providerInstanceId,
  modelId,
  language: parameters.languages[0],
  voiceId: parameters.voices[0].id,
  speed: parameters.speeds.includes(1) ? 1 : parameters.speeds[0]
});
/** 所有镜头的文案，用来看内容换过没有。 */
const scriptOf = (project: FilmProject | null): string => JSON.stringify(project?.shots.map(shot => shot.text.trim()));
const unvoiced = '工程已经改成不用配音。';
const messageOf = (error: unknown): string => (error instanceof Error ? error.message : '配音没有生成，请重试。');
const offers = ({ providerInstanceId, modelId }: TextToSpeechCapability, speaker: FilmSpeaker): boolean =>
  providerInstanceId === speaker.providerInstanceId && modelId === speaker.modelId;

/**
 * 给打开着的工程按镜头配音。一份本机副本用一个，换副本时 `close`。
 *
 * 相同的文案只配一次。一段一段提交，每段都先记进本机：关掉页面以后，照着本机的任务记录对上文案和声音，
 * 接着取没取完的，已经存好的直接用上。
 *
 * 别的窗口、别的工程和 TTS 页也在写同一份记录，所以每段提交前都重新读：做好了的直接用，正在做的跳过、之后再取。
 *
 * 生成和取回分开。生成时先不能换声音；取回只是等以前提交的，不挡住编辑，随时可以放下，以后接着取。
 */
export class FilmVoices {
  private readonly lifetime = new AbortController();
  private readonly watching: Subscription;
  private readonly runner = new MediaTaskRunner({
    signal: this.lifetime.signal,
    client: () => this.page.client(),
    appSessionRequired: () => this.page.appSessionRequired(),
    account: () => this.page.account(),
    current: () => !this.lifetime.signal.aborted,
    changed: task => this.record(task),
    received: () => undefined,
    settled: (id, task) =>
      task ? this.record(task) : this.tasks.update(tasks => tasks.filter(item => item.id !== id)),
    saved: task => this.take(task),
    failed: (text, task) => this.explain(text, task),
    notice: text => this.tell(text),
    released: () => undefined,
    inputUsed: () => undefined,
    releaseInput: async () => undefined
  });
  /** 本机记着的配音任务，别的工程和 TTS 页做的也在里面。 */
  private readonly tasks = signal<readonly VoiceTask[]>([]);
  /** 本机读得出来的音频，还没读到时为空。 */
  private readonly audio = signal<ReadonlySet<string> | null>(null);
  private readonly projectId = computed(() => this.page.project()?.id ?? '');
  /** 正在给哪个工程生成，做到第几段。确认之前 `total` 是 0。 */
  private readonly batch = signal<{ projectId: string; at: number; total: number } | null>(null);
  /** 正在取回哪个工程以前提交的。`waiting` 是有要等的，不只是核对本机。 */
  private readonly retrieval = signal<{ projectId: string; waiting: boolean } | null>(null);
  /** 本机的配音已经核对过的工程。 */
  private readonly checked = signal('');
  private readonly queue = signal<readonly string[]>([]);
  private readonly working = signal('');
  /** 提交的每一段是给哪些镜头的，按任务。途中改了文案，做好以后仍然给它们。 */
  private readonly waiting = new Map<string, ReadonlySet<string>>();
  /** 叫停正在做的这一次。 */
  private halt = new AbortController();
  /** 正在生成的时候又要接着取，做完再取。 */
  private resumeLater = false;
  /** 提交过或者扣过积分，还没有通知页面。 */
  private spent = false;
  private reviewing = false;
  /** 上面的说明是哪个工程的。 */
  private opened = '';

  /** 平台开放的配音能力，还没读到时为空。 */
  readonly catalog = signal<readonly TextToSpeechCapability[] | null>(null);
  readonly catalogProblem = signal('');
  /** 正在给打开着的工程生成，先不能换声音。 */
  readonly generating = computed(() => !!this.batch() && this.batch()!.projectId === this.projectId());
  /** 正在取回打开着的工程以前提交的。 */
  readonly fetching = computed(() => !!this.retrieval() && this.retrieval()!.projectId === this.projectId());
  readonly busy = computed(() => this.generating() || this.fetching());
  /** 刚打开，还在核对本机有没有它的配音。 */
  readonly checking = computed(() => this.fetching() && this.checked() !== this.projectId());
  readonly problem = signal('');
  readonly notice = signal('');
  /** 平台没有做成的原因，按文案记。 */
  readonly refusals = signal<ReadonlyMap<string, string>>(new Map());

  /** 全片用的声音，还没选过就是第一个能用的。 */
  readonly speaker = computed(() => {
    const first = this.catalog()?.[0];
    return this.page.project()?.speaker ?? (first ? firstSpeaker(first) : null);
  });
  readonly capability = computed(() => {
    const speaker = this.speaker();
    return (speaker && this.catalog()?.find(item => offers(item, speaker))) ?? null;
  });
  /** 选着的声音现在还能用。 */
  readonly offered = computed(() => {
    const speaker = this.speaker();
    const { languages, voices, speeds } = this.capability()?.parameters ?? { languages: [], voices: [], speeds: [] };
    return (
      !!speaker &&
      languages.includes(speaker.language) &&
      voices.some(voice => voice.id === speaker.voiceId) &&
      speeds.includes(speaker.speed)
    );
  });
  /** 每个镜头的配音现在怎么样，按镜头标识。 */
  readonly shots = computed(() => {
    const project = this.page.project();
    return new Map(project?.shots.map(shot => [shot.id, this.stateOf(project, shot)]));
  });
  /** 要花积分做的文案，相同的只算一次。 */
  readonly needed = computed(() => this.textsOf());
  readonly cost = computed(() => this.needed().length * (this.capability()?.credits ?? 0));
  /** 提交过、还没有取回来的段数。 */
  readonly unfinished = computed(() => [...this.shots().values()].filter(state => state === 'waiting').length);
  /** 其中现在的账号就能接着取的。先不能提交时也不取，以后会自己接着取。 */
  readonly fetchable = computed(() => (this.page.paused() ? 0 : this.unfetched().length));
  /** 以前配过、不花积分就能用上的镜头数。 */
  readonly reusable = computed(() => {
    const project = this.page.project();
    const shots = this.shots();
    return (
      project?.shots.filter(shot => pending.includes(shots.get(shot.id)!) && this.stored(shot.text.trim())).length ?? 0
    );
  });
  /** 打开着的工程做到第几段，从 1 开始。 */
  readonly progress = computed(() => {
    const { at, total } = this.batch() ?? { at: 0, total: 0 };
    return this.generating() && total ? { at, total } : null;
  });
  /** 正在生成，或者要等平台，可以先停下。 */
  readonly stoppable = computed(() => this.generating() || (this.fetching() && this.retrieval()!.waiting));
  /** 要用户先换本机工作区时的说明，不用换时是空的。没有登录时先说登录。 */
  readonly switchFirst = computed(() => (this.page.authReady() ? this.page.switchReason() : ''));
  /** 平台没有开放配音。目录还没有读到时不知道，不算。 */
  readonly closed = computed(() => this.catalog()?.length === 0);
  /** 现在不能生成的原因，能生成时是空的。 */
  readonly blocked = computed(() => {
    if (!this.page.authReady()) return '登录平台账号后才能生成配音，每段扣一次积分。';
    // 换过去、核对完也一样不能生成
    if (this.closed()) {
      // 联合部署也给普通用户用，他们没有管理员可以联系
      if (this.page.appSessionRequired()) return '配音还没有开放，可以稍后再来看。';
      return '平台还没有开放配音，请联系管理员。';
    }
    if (this.page.paused()) return this.switchFirst() || '正在核对本机工作区，核对完就能生成配音。';
    if (this.batch() && !this.generating()) return '另一个成片的配音还在生成，做完就能在这里生成。';
    if (!this.catalog()) return this.catalogProblem() || '正在读取可用的声音…';
    return this.offered() ? '' : '选过的声音平台不再提供，请重新选一个。已有的配音照常可以用。';
  });

  constructor(
    private readonly store: LocalMediaStore,
    private readonly page: FilmVoicesPage
  ) {
    this.watching = store.assets$('audio').subscribe({
      next: assets => this.audio.set(savedIds(assets)),
      error: () => this.audio.set(null)
    });
  }

  /** 换了本机副本或离开：不再提交，也不再改工程。没取完的留着令牌，下次接着取。 */
  close(): void {
    this.lifetime.abort();
    this.halt.abort();
    this.watching.unsubscribe();
  }

  /** 读平台现在开放的声音。没有登录时不读，离线编辑不会发请求。 */
  async loadCatalog(signal = this.lifetime.signal): Promise<void> {
    if (!this.page.authReady()) return;
    this.catalogProblem.set('');
    try {
      await this.readCatalog(signal);
    } catch {
      if (!signal.aborted && !this.catalog()) this.catalogProblem.set('没有读到可用的声音，请重试。');
    }
  }

  /** 换声音。配过的都要重做，换回来就不用。 */
  choose(change: Partial<FilmSpeaker>): void {
    const speaker = this.speaker();
    if (!speaker || this.generating()) return;
    this.refusals.set(new Map());
    this.page.change(project => ({ ...project, speaker: { ...speaker, ...change } }));
  }

  /** 换模型。语言、声音和语速新的模型也有就留着，没有就用它的第一个。 */
  chooseModel(capability: TextToSpeechCapability): void {
    const { languages, voices, speeds } = capability.parameters;
    const speaker = this.speaker();
    const next = firstSpeaker(capability);
    if (speaker && languages.includes(speaker.language)) next.language = speaker.language;
    if (speaker && voices.some(voice => voice.id === speaker.voiceId)) next.voiceId = speaker.voiceId;
    if (speaker && speeds.includes(speaker.speed)) next.speed = speaker.speed;
    this.choose(next);
  }

  /** 选过的已经不提供：换成现在有的，还有的选项留着。 */
  useOffered(): void {
    const capability = this.capability() ?? this.catalog()?.[0];
    if (capability) this.chooseModel(capability);
  }

  /**
   * 打开工程、账号核对完时调用：用上已经存好的，再接着取没取完的。不会提交新的。
   * 等用户换本机工作区时只用上已经存好的，不去平台取；只是在核对时什么都不做，核对完会再来一次。
   */
  async resume(): Promise<void> {
    const projectId = this.projectId();
    if (projectId !== this.opened) {
      this.opened = projectId;
      this.problem.set('');
      this.notice.set('');
      this.refusals.set(new Map());
    }
    if (this.page.paused()) {
      // 正在取的让它取完；正在生成的，做完这一段再看
      if (this.page.switchReason() && !this.fetching()) await this.retrieve(() => undefined);
      return;
    }
    // 接着取的时候，「已停下」就过时了
    this.notice.set('');
    await this.retrieve(() => this.problem.set(''));
  }

  /** 不再等，也不再提交剩下的。提交过的令牌还在，以后接着取，不会重复提交。 */
  stop(): void {
    this.resumeLater = false;
    if (this.fetching()) this.notice.set('已停下，以后可以接着取回，不会重复扣积分。');
    else if (this.generating() && !this.progress()) this.notice.set('已停下，没有提交，也没有扣积分。');
    this.halt.abort();
  }

  /** 收起工程，或者不用配音了：没取完的先放下。正在生成的那一段不受影响。 */
  setAside(): void {
    if (this.retrieval()) this.halt.abort();
  }

  /** 说明段数和积分，确认后一段一段生成。只给一个镜头做时带上它的标识。 */
  async generate(shotId?: string): Promise<void> {
    const speaker = this.speaker();
    const projectId = this.projectId();
    if (this.batch() || this.blocked() || !speaker || !projectId) return;
    // 没取完的先放下，做完再接着取
    this.resumeLater = !!this.retrieval();
    const signal = this.begin();
    this.retrieval.set(null);
    this.batch.set({ projectId, at: 0, total: 0 });
    this.problem.set('');
    this.notice.set('');
    try {
      await this.confirmAndSubmit(shotId, { projectId, speaker, signal });
    } catch (error) {
      if (!signal.aborted) this.tell(messageOf(error));
    } finally {
      this.queue.set([]);
      this.working.set('');
      this.batch.set(null);
      this.handOver(projectId);
      this.finish();
    }
  }

  /** 这句话的配音是另一个账号提交的，要换回去才能取。 */
  foreign(text: string): boolean {
    const task = this.find(text.trim());
    return !!task && this.runner.foreign(task);
  }

  /** 要核对的任务不能记录核查的原因，能记录时是空的。 */
  reviewNotice(text: string): string {
    const task = this.find(text.trim());
    if (!task) return '';
    return reviewRefusal('记录核查', this.runner.submitter(task.id), this.page.account(), this.page.signInState());
  }

  /** 记下已经核对过。同样的文案不会再提交。 */
  async acknowledge(text: string): Promise<void> {
    const task = this.find(text.trim());
    if (task?.status !== 'needs_review' || task.acknowledged || this.reviewNotice(text)) return;
    // 别的工程正在生成也能记：只改这一个任务
    if (this.generating() || this.reviewing) return;
    const projectId = this.projectId();
    const explain = (problem: string, notice: string) => {
      if (this.lifetime.signal.aborted || this.projectId() !== projectId) return;
      this.problem.set(problem);
      this.notice.set(notice);
    };
    this.reviewing = true;
    try {
      this.record(await this.runner.markReviewed(this.store, task));
      explain('', '已记录核查，不会自动重新生成。要重做，请看镜头上的说明。');
    } catch (error) {
      explain(messageOf(error), '');
      return;
    } finally {
      this.reviewing = false;
    }
    await this.runner.releaseTicket(this.store, task.id);
  }

  /** 开始新的一次，上一次还在等的就放下。 */
  private begin(): AbortSignal {
    this.halt.abort();
    this.halt = new AbortController();
    if (this.lifetime.signal.aborted) this.halt.abort();
    this.queue.set([]);
    this.working.set('');
    return this.halt.signal;
  }

  /** 做完一次：积分变过就通知页面，欠着没取的接着取。 */
  private finish(): void {
    if (this.lifetime.signal.aborted) return;
    if (this.spent) this.page.creditsChanged();
    this.spent = false;
    const again = this.resumeLater;
    this.resumeLater = false;
    // 生成时说的原因要留着，不能一接着取就没了
    if (again && this.page.project()?.narration) void this.retrieve(() => undefined);
  }

  /** 途中变成了不用配音：配音面板已经不在，停下的原因由页面来说。 */
  private handOver(projectId: string): void {
    const project = this.page.project();
    const reason = this.problem();
    if (project?.id !== projectId || project.narration || !reason) return;
    this.problem.set('');
    this.page.explain(reason);
  }

  /** 等它做完。叫停以后马上返回，它自己收尾：令牌还在，平台上的结果以后还能取。 */
  private async until<T>(signal: AbortSignal, work: Promise<T>): Promise<T | null> {
    const stopped = new Promise<null>(resolve => {
      if (signal.aborted) resolve(null);
      else signal.addEventListener('abort', () => resolve(null), { once: true });
    });
    try {
      return await Promise.race([stopped, work]);
    } catch (error) {
      if (signal.aborted) return null;
      throw error;
    }
  }

  /** 核对本机，再一段一段取回。`started` 在真的要等平台时调用。 */
  private async retrieve(started: () => void): Promise<void> {
    if (this.lifetime.signal.aborted) return;
    if (this.batch()) {
      this.resumeLater = true;
      return;
    }
    const projectId = this.projectId();
    const signal = this.begin();
    this.retrieval.set({ projectId, waiting: false });
    try {
      await this.refresh(signal);
      this.useStored();
      this.checked.set(projectId);
      const tried = new Set<string>();
      while (!this.page.paused()) {
        const task = this.unfetched().find(item => !tried.has(item.id));
        if (!task) break;
        if (!tried.size) started();
        tried.add(task.id);
        this.retrieval.set({ projectId, waiting: true });
        await this.fetch(task, signal);
      }
    } catch (error) {
      if (!signal.aborted) this.tell(messageOf(error));
    } finally {
      // 又开始了新的一次，就由它收尾
      if (this.halt.signal === signal) {
        this.working.set('');
        this.retrieval.set(null);
        this.finish();
      }
    }
  }

  private async confirmAndSubmit(
    shotId: string | undefined,
    { projectId, speaker, signal }: Pick<VoiceRun, 'projectId' | 'speaker' | 'signal'>
  ): Promise<void> {
    const seen = scriptOf(this.page.project());
    this.page.attach(project => (project.speaker ? project : { ...project, speaker }));
    // 先存好、换成最新的内容再问：别的窗口改过的，用户没看过，不能拿来扣积分
    await this.page.checkpoint();
    await this.refresh(signal);
    const now = this.speaker();
    if (this.projectId() !== projectId) return;
    if (!this.page.project()!.narration) throw new Error(`${unvoiced}没有提交，也没有扣积分。`);
    if (scriptOf(this.page.project()) !== seen || !now || !sameSpeaker(now, speaker))
      throw new Error('工程的内容刚刚变过，没有提交。请看过最新的内容，再点一次。');
    const reused = this.useStored();
    // 别处正在做的不用提交，这一次结束以后接着取
    if (this.unfetched().length) this.resumeLater = true;
    if (!this.textsOf(shotId).length) {
      this.notice.set(
        this.voiced(shotId) || (reused && !shotId) ?
          '已经用上以前生成的配音，没有扣积分。'
        : '别处已经提交过这些配音，这次没有再提交，也没有扣积分。'
      );
      return;
    }
    // 价格可能刚改过，要按最新的问
    const reading = this.readCatalog(signal).catch(() => {
      throw new Error('没有读到现在的价格，没有提交，请重试。');
    });
    await this.until(signal, reading);
    const capability = this.capability();
    if (signal.aborted || this.projectId() !== projectId || !capability || !this.offered()) return;
    const texts = this.textsOf(shotId);
    const total = texts.length * capability.credits;
    const question = `生成 ${texts.length} 段配音，共 ${total} 积分？每段 ${capability.credits} 积分，生成一段扣一段，没有生成的不扣。`;
    if (!(await confirmAction(question))) return;
    const access = await this.until(signal, this.page.client().authorization());
    const credits = access && (await this.until(signal, this.page.client().credits()));
    if (!credits) return;
    const { available } = credits.account;
    if (available < total) throw new Error(`可用积分不足：这次需要 ${total} 积分，现在可用 ${available} 积分。`);
    await this.submitAll(texts, {
      projectId,
      speaker,
      capability,
      userId: access.userId,
      signal,
      submitted: new Set()
    });
  }

  private async submitAll(texts: readonly string[], run: VoiceRun): Promise<void> {
    for (const [index, text] of texts.entries()) {
      this.batch.set({ projectId: run.projectId, at: index + 1, total: texts.length });
      this.queue.set(texts.slice(index + 1));
      this.working.set(text);
      const next = await this.submit(text, run).catch((error: unknown) => {
        if (!run.signal.aborted) this.tell(messageOf(error));
        return false;
      });
      if (next) continue;
      this.explainRest(texts.slice(index), run);
      return;
    }
    this.explainDropped(texts, run);
  }

  /** 做完了，但有的文案途中改掉或删掉了：说明有几段没有生成。 */
  private explainDropped(texts: readonly string[], run: VoiceRun): void {
    const project = this.page.project();
    if (run.signal.aborted || project?.id !== run.projectId) return;
    const used = new Set(project.shots.map(shot => shot.text.trim()));
    const dropped = this.unmade(texts, run).filter(text => !used.has(text)).length;
    if (!dropped) return;
    const again = this.needed().length ? '请看过最新的内容，再点一次。' : '';
    this.notice.set(`有 ${dropped} 段的文案已经改过或删掉，没有生成，也没有扣积分。${again}`);
  }

  /** 停在半路：说明还有几段没有提交。关掉了，或者已经打开别的工程，就不说。 */
  private explainRest(texts: readonly string[], run: VoiceRun): void {
    if (this.lifetime.signal.aborted || this.projectId() !== run.projectId) return;
    const left = this.unmade(texts, run).length;
    const rest = left ? `还有 ${left} 段没有生成，也没有扣积分。` : '';
    if (run.signal.aborted) this.notice.set(`已停下。提交过的以后可以接着取回，不会重复扣积分。${rest}`);
    else this.problem.update(reason => `${reason}${rest}`);
  }

  /** 既没有在这一批里提交过，也没有别处做的。 */
  private unmade(texts: readonly string[], { submitted }: VoiceRun): string[] {
    return texts.filter(text => !submitted.has(text) && !this.stored(text) && !this.find(text));
  }

  /** 提交一段，等它做完。返回要不要接着做下一段。 */
  private async submit(text: string, run: VoiceRun): Promise<boolean> {
    const { speaker, capability, signal } = run;
    const access = await this.until(signal, this.page.client().authorization());
    if (!access) return false;
    if (access.userId !== run.userId) throw new Error('途中换了账号，剩下的没有提交。');
    if (!(await this.stillNeeded(text, run))) return true;
    // 先存好选定的声音和文案再花积分：刚提交就关页，重新打开时要靠它们对上任务。
    // 别的窗口存过新的会换过来，登记以后再照它查一次
    await this.page.checkpoint();
    const request = filmVoiceRequest(speaker, capability.providerRevision, text);
    const submission = await this.register(request, text, run);
    if (!submission) return true;
    const id = submission.idempotencyKey;
    this.waiting.set(id, this.wanting(text));
    this.refusals.update(refusals => new Map([...refusals].filter(([key]) => key !== text)));
    this.spent = true;
    run.submitted.add(text);
    const refused = await this.until(
      signal,
      this.runner.exclusively(id, signal, () => this.runner.generate(this.store, request, submission, access, signal))
    ).catch((error: unknown) => {
      // 发出去以后的错误都在里面处理，抛出来的是没记下来、没有发出去的
      run.submitted.delete(text);
      if (messageOf(error) !== replacedSubmission) throw error;
      return 'replaced' as const;
    });
    if (signal.aborted) return false;
    // 平台没有接单
    if (refused === 'refused') run.submitted.delete(text);
    // 登记以后、发送之前，别处又登记了同一句：这边什么都没发出去，重新看一遍由谁来做
    if (refused === 'replaced') return this.submit(text, run);
    if (refused === 'refused') await this.adoptUpdated(run, text);
    return refused === 'rejected' || !!this.tasks().find(task => task.id === id)?.saved;
  }

  /**
   * 登记这次提交。登记以后别处就提交不了同样的内容，这时再查一次：读完到登记之间，别处可能已经做好了。
   * 不用提交时撤掉登记，返回空。
   */
  private async register(
    request: TextToSpeechJobRequest,
    text: string,
    run: VoiceRun
  ): Promise<LocalMediaSubmission | null> {
    let submission: LocalMediaSubmission;
    try {
      submission = await this.store.createMediaSubmission(request);
    } catch (error) {
      // 别处刚好提交了同一句
      if (await this.stillNeeded(text, run)) throw error;
      return null;
    }
    let needed = false;
    try {
      needed = await this.stillNeeded(text, run);
    } finally {
      // 撤不掉也不要紧：没发出去的不挡住下一次提交
      if (!needed) await this.store.discardUnsentMediaSubmission(submission.key).catch(() => undefined);
    }
    return needed ? submission : null;
  }

  /**
   * 照本机最新的记录看这一段还要不要提交。文案改掉、删掉了，或者别处已经做好的，都不用；
   * 别处正在做的跳过，这一批做完再去取。工程变了，剩下的都不该提交时抛错。
   */
  private async stillNeeded(text: string, { projectId, speaker, signal }: VoiceRun): Promise<boolean> {
    await this.refresh(signal);
    const project = this.page.project();
    if (project?.id !== projectId) throw new Error('打开了另一个工程，剩下的没有提交。');
    // 要先换过去的，状态里会说；这里的话会留着，以后不用换了就不对，只说还有几段
    if (this.page.paused()) throw new Error(this.switchFirst() ? '' : '正在核对本机工作区，请稍后再点一次。');
    if (!project.narration) throw new Error(unvoiced);
    const now = this.speaker();
    if (!now || !sameSpeaker(now, speaker)) throw new Error('工程的声音已经换过。');
    this.useStored();
    if (!this.wanting(text).size) return false;
    if (!this.find(text)) return true;
    this.resumeLater = true;
    return false;
  }

  /** 没有接单：能力刚好更新过就换成最新的，不然照平台说的原因。 */
  private async adoptUpdated({ capability: used, signal }: VoiceRun, text: string): Promise<void> {
    const reason = this.refusals().get(text) ?? '平台没有接单。';
    this.refusals.update(refusals => new Map([...refusals].filter(([key]) => key !== text)));
    await this.until(signal, this.loadCatalog(signal));
    const latest = this.capability();
    const updated = !latest || latest.providerRevision !== used.providerRevision;
    this.tell(updated ? '这项能力刚刚更新过，已经换成最新的，请核对后再点一次。' : reason);
  }

  private async readCatalog(signal: AbortSignal): Promise<void> {
    const { capabilities } = await readMediaCapabilities(signal);
    this.catalog.set(capabilities.filter(item => item.operation === 'text-to-speech'));
  }

  private async fetch(task: VoiceTask, signal: AbortSignal): Promise<void> {
    this.working.set(task.request.text);
    await this.until(
      signal,
      this.runner.exclusively(task.id, signal, () => this.runner.continueStored(this.store, task.id, signal))
    );
    signal.throwIfAborted();
    // 别的窗口已经取好的，只会改任务记录
    const audio = await this.savedAudio();
    signal.throwIfAborted();
    this.audio.set(audio);
    this.useStored();
  }

  /** 读一遍本机的任务和音频。先读任务：记成做好了的，音频一定已经在。 */
  private async refresh(signal: AbortSignal): Promise<void> {
    const before = this.tasks();
    const stored = await this.runner.readTasks(this.store);
    const tasks = stored.tasks.filter(isVoiceTask);
    signal.throwIfAborted();
    // 停在记任务和结掉提交记录之间的，同样的文案会一直不能提交
    await this.runner.closeSubmissions(this.store, tasks.filter(concluded));
    const audio = await this.savedAudio();
    signal.throwIfAborted();
    // 读的时候这边又记过任务，例如记录了核查：读到的可能是旧的，再读一遍
    if (this.tasks() !== before) return this.refresh(signal);
    this.runner.adopt(stored);
    this.tasks.set(tasks);
    this.audio.set(audio);
  }

  /** 直接读库。后台标签页里 `assets$` 会晚到，照它看会把别处刚做好的再买一次。 */
  private async savedAudio(): Promise<ReadonlySet<string>> {
    return savedIds(await this.store.listAssets('audio'));
  }

  private record(task: MediaTask): void {
    if (isVoiceTask(task)) this.tasks.update(tasks => [task, ...tasks.filter(item => item.id !== task.id)]);
  }

  /** 存好了：给对得上的镜头换上，还有提交时等着它的。 */
  private take(task: MediaTask): void {
    this.record(task);
    if (!isVoiceTask(task)) return;
    this.spent = true;
    this.audio.update(audio => new Set([...(audio ?? []), task.id]));
    this.attach(task, this.waiting.get(task.id) ?? new Set());
    this.waiting.delete(task.id);
  }

  private attach(task: VoiceTask, waiting: ReadonlySet<string>): void {
    const { result } = task;
    if (!result) return;
    const voice: FilmVoice = {
      jobId: task.id,
      text: task.request.text,
      speaker: speakerOf(task),
      durationMs: result.durationMs
    };
    this.page.attach(project => attachFilmVoice(project, voice, waiting));
  }

  /** 平台没有做成的记在镜头上，别的停下来说。 */
  private explain(text: string, task: MediaTask): void {
    if (task.status !== 'failed' || !isVoiceTask(task)) this.tell(text);
    else if (this.audible()) this.refusals.update(refusals => new Map([...refusals, [task.request.text, text]]));
  }

  /** 说明原因。做的时候打开了别的工程，就不说给它听：回到原来那个，镜头上看得到。 */
  private tell(text: string): void {
    if (this.audible()) this.problem.set(text);
  }

  /** 正在做的就是打开着的工程的。 */
  private audible(): boolean {
    const about = this.batch() ?? this.retrieval();
    return !about || about.projectId === this.projectId();
  }

  /** 用上本机已经存好的配音，不花积分。返回有没有用上。 */
  private useStored(): boolean {
    const before = this.page.project();
    for (const text of new Set(before?.shots.map(shot => shot.text.trim()))) {
      const task = this.stored(text);
      if (task) this.attach(task, this.wanting(text));
    }
    return this.page.project() !== before;
  }

  private unfetched(): VoiceTask[] {
    const texts = new Set(this.page.project()?.shots.map(shot => shot.text.trim()));
    return [...texts]
      .map(text => this.find(text))
      .filter(task => !!task && this.unsettled(task) && this.runner.taskAccess(task.id) === 'ready') as VoiceTask[];
  }

  private unsettled(task: VoiceTask): boolean {
    return this.runner.retrievable(task, this.runner.tickets[task.id]);
  }

  /** 现在的声音念过这句话的任务。 */
  private matching(text: string): VoiceTask[] {
    const speaker = this.speaker();
    if (!speaker) return [];
    return this.tasks().filter(task => task.request.text === text && sameSpeaker(speakerOf(task), speaker));
  }

  /** 存好了、音频也还在的。 */
  private stored(text: string): VoiceTask | undefined {
    const audio = this.audio();
    return this.matching(text).find(task => task.saved && audio?.has(task.id));
  }

  /** 挡住重新提交的：先看没取完的，再看要核对的。 */
  private find(text: string): VoiceTask | undefined {
    const tasks = this.matching(text);
    return tasks.find(task => this.unsettled(task)) ?? tasks.find(task => task.status === 'needs_review');
  }

  /** 要给这段文案配音的镜头。 */
  private wanting(text: string): ReadonlySet<string> {
    const project = this.page.project();
    const shots = project?.shots.filter(
      shot => shot.text.trim() === text && !['ready', 'silent'].includes(this.settledState(project, shot))
    );
    return new Set(shots?.map(shot => shot.id));
  }

  private textsOf(shotId?: string): string[] {
    const states = this.shots();
    const shots = this.page.project()?.shots.filter(shot => !shotId || shot.id === shotId) ?? [];
    const texts = shots.filter(shot => pending.includes(states.get(shot.id)!)).map(shot => shot.text.trim());
    return [...new Set(texts)].filter(text => !this.stored(text));
  }

  /** 要配音的都配好了。只看一个镜头时带上它的标识。 */
  private voiced(shotId?: string): boolean {
    return [...this.shots()].every(
      ([id, state]) => (shotId && id !== shotId) || state === 'ready' || state === 'silent'
    );
  }

  /** 只看工程和本机的音频，不看正在做什么。 */
  private settledState(project: FilmProject, shot: FilmShot): FilmVoiceState | 'lost' {
    const state = filmVoiceState(project, shot);
    const audio = this.audio();
    return state === 'ready' && audio && !audio.has(shot.voice!.jobId) ? 'lost' : state;
  }

  private stateOf(project: FilmProject, shot: FilmShot): FilmShotVoice {
    const state = this.settledState(project, shot);
    if (state === 'silent' || state === 'ready') return state;
    const text = shot.text.trim();
    if (this.busy() && this.working() === text) return 'working';
    if (this.generating() && this.queue().includes(text)) return 'queued';
    const task = this.find(text);
    if (task?.status === 'needs_review') return task.acknowledged ? 'reviewed' : 'review';
    return task ? 'waiting' : state;
  }
}
