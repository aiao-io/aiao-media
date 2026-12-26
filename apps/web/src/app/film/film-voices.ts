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
import { firstValueFrom, type Subscription } from 'rxjs';
import type { LocalAssetSummary, LocalMediaStore } from '../../local-data';
import { confirmAction } from '../../platform/local-backend';
import { readMediaCapabilities } from '../media-generation/media-capabilities';
import { concluded, MediaTaskRunner, type MediaTask } from '../media-generation/media-task-runner';
import type { ProductClient } from '../product-client';
import { reviewRefusal, type SignInState } from '../task-review';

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
  /** 正在核对本机工作区，先不能提交。 */
  paused(): boolean;
  /** 已经核对完的账号。 */
  account(): string | null;
  signInState(): SignInState;
  project(): FilmProject | null;
  change(edit: (project: FilmProject) => FilmProject): void;
  /** 把工程存进本机，存不进去就抛错。 */
  checkpoint(): Promise<void>;
}

/** 旧版的配音任务没有记语言和语速，对不上，不算。 */
const isVoiceTask = (task: MediaTask): task is VoiceTask =>
  task.request.operation === 'text-to-speech' && 'text' in task.request;
const isSaved = (asset: LocalAssetSummary): boolean => asset.status === 'saved';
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
const offers = ({ providerInstanceId, modelId }: TextToSpeechCapability, speaker: FilmSpeaker): boolean =>
  providerInstanceId === speaker.providerInstanceId && modelId === speaker.modelId;

/**
 * 给打开着的工程按镜头配音。一份本机副本用一个，换副本时 `close`。
 *
 * 相同的文案只配一次。一段一段提交，每段都先记进本机：关掉页面以后，照着本机的任务记录对上文案和声音，
 * 接着取没取完的，已经存好的直接用上。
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
    notice: text => this.problem.set(text),
    released: () => undefined,
    inputUsed: () => undefined,
    releaseInput: async () => undefined
  });
  /** 本机记着的配音任务，别的工程和 TTS 页做的也在里面。 */
  private readonly tasks = signal<readonly VoiceTask[]>([]);
  /** 本机读得出来的音频，还没读到时为空。 */
  private readonly audio = signal<ReadonlySet<string> | null>(null);
  private readonly queue = signal<readonly string[]>([]);
  private readonly working = signal('');
  /** 正在做的这一段是给哪些镜头的。途中改了文案，做好以后仍然给它们。 */
  private waiting: ReadonlySet<string> = new Set();
  /** 忙的时候又要接着取，忙完再取。 */
  private resumeLater = false;
  /** 上面的说明是哪个工程的。 */
  private opened = '';

  /** 平台开放的配音能力，还没读到时为空。 */
  readonly catalog = signal<readonly TextToSpeechCapability[] | null>(null);
  readonly catalogProblem = signal('');
  readonly busy = signal(false);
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
  /** 其中现在的账号就能接着取的。 */
  readonly fetchable = computed(() => this.unfetched().length);
  /** 以前配过、不花积分就能用上的镜头数。 */
  readonly reusable = computed(() => {
    const project = this.page.project();
    const shots = this.shots();
    return (
      project?.shots.filter(shot => pending.includes(shots.get(shot.id)!) && this.stored(shot.text.trim())).length ?? 0
    );
  });
  /** 做到第几段，从 1 开始。 */
  readonly progress = signal<{ at: number; total: number } | null>(null);
  /** 现在不能生成的原因，能生成时是空的。 */
  readonly blocked = computed(() => {
    if (!this.page.authReady()) return '登录平台账号后才能生成配音，每段扣一次积分。';
    if (this.page.paused()) return '正在核对本机工作区，核对完就能生成配音。';
    const catalog = this.catalog();
    if (!catalog) return this.catalogProblem() || '正在读取可用的声音…';
    if (!catalog.length) return '平台还没有开放配音，请联系管理员。';
    return this.offered() ? '' : '选过的声音平台不再提供，请重新选一个。已有的配音照常可以用。';
  });

  constructor(
    private readonly store: LocalMediaStore,
    private readonly page: FilmVoicesPage
  ) {
    this.watching = store.assets$('audio').subscribe({
      next: assets => this.audio.set(new Set(assets.filter(isSaved).map(asset => asset.jobId))),
      error: () => this.audio.set(null)
    });
  }

  /** 换了本机副本或离开：不再提交，也不再改工程。没取完的留着令牌，下次接着取。 */
  close(): void {
    this.lifetime.abort();
    this.watching.unsubscribe();
  }

  /** 读平台现在开放的声音。没有登录时不读，离线编辑不会发请求。 */
  async loadCatalog(): Promise<void> {
    if (!this.page.authReady()) return;
    this.catalogProblem.set('');
    try {
      const { capabilities } = await readMediaCapabilities(this.lifetime.signal);
      this.catalog.set(capabilities.filter(item => item.operation === 'text-to-speech'));
    } catch {
      if (!this.lifetime.signal.aborted && !this.catalog()) this.catalogProblem.set('没有读到可用的声音，请重试。');
    }
  }

  /** 换声音。配过的都要重做，换回来就不用。 */
  choose(change: Partial<FilmSpeaker>): void {
    const speaker = this.speaker();
    if (!speaker || this.busy()) return;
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

  /** 打开工程、账号核对完时调用：用上已经存好的，再接着取没取完的。不会提交新的。 */
  async resume(): Promise<void> {
    const project = this.page.project()?.id ?? '';
    if (project !== this.opened) {
      this.opened = project;
      this.problem.set('');
      this.notice.set('');
      this.refusals.set(new Map());
    }
    if (this.busy()) {
      this.resumeLater = true;
      return;
    }
    await this.exclusively(async () => {
      await this.refresh();
      this.useStored();
      const tasks = this.unfetched();
      if (tasks.length) this.problem.set('');
      for (const task of tasks) await this.fetch(task);
    });
  }

  /** 说明段数和积分，确认后一段一段生成。只给一个镜头做时带上它的标识。 */
  async generate(shotId?: string): Promise<void> {
    await this.exclusively(async () => {
      const speaker = this.speaker();
      if (this.blocked() || !speaker) return;
      this.problem.set('');
      this.notice.set('');
      this.page.change(project => (project.speaker ? project : { ...project, speaker }));
      await this.refresh();
      const reused = this.useStored();
      const texts = this.textsOf(shotId);
      const capability = this.capability();
      if (!texts.length || !capability) {
        if (reused) this.notice.set('已经用上以前生成的配音，没有扣积分。');
        return;
      }
      const total = texts.length * capability.credits;
      const question = `生成 ${texts.length} 段配音，共 ${total} 积分？每段 ${capability.credits} 积分，生成一段扣一段，没有生成的不扣。`;
      if (await confirmAction(question)) await this.submitAll(texts, speaker, capability);
    });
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
    await this.exclusively(async () => {
      this.record(await this.runner.markReviewed(this.store, task));
      await this.runner.releaseTicket(this.store, task.id);
      this.problem.set('');
      this.notice.set('已记录核查，不会自动重新生成。要重做，请看镜头上的说明。');
    });
  }

  /** 一次只做一件事。出错时说明原因，换了副本就不说了。 */
  private async exclusively(work: () => Promise<void>): Promise<void> {
    if (this.busy()) return;
    this.busy.set(true);
    try {
      await work();
    } catch (error) {
      if (!this.lifetime.signal.aborted)
        this.problem.set(error instanceof Error ? error.message : '配音没有生成，请重试。');
    } finally {
      this.queue.set([]);
      this.working.set('');
      this.progress.set(null);
      this.busy.set(false);
      const again = this.resumeLater && !this.lifetime.signal.aborted;
      this.resumeLater = false;
      if (again) void this.resume();
    }
  }

  private async submitAll(texts: string[], speaker: FilmSpeaker, capability: TextToSpeechCapability): Promise<void> {
    const total = texts.length * capability.credits;
    const { userId } = await this.page.client().authorization();
    const { account } = await this.page.client().credits();
    if (account.available < total)
      throw new Error(`可用积分不足：这次需要 ${total} 积分，现在可用 ${account.available} 积分。`);
    // 先存好选定的声音和文案再花积分：刚提交就关页，重新打开时要靠它们对上任务
    await this.page.checkpoint();
    const projectId = this.page.project()?.id;
    this.queue.set(texts);
    for (const [index, text] of texts.entries()) {
      if (this.lifetime.signal.aborted || this.page.project()?.id !== projectId) return;
      this.progress.set({ at: index + 1, total: texts.length });
      if (await this.submit(text, speaker, capability, userId)) continue;
      this.queue.set([]);
      const left = this.needed().length;
      if (left) this.problem.update(reason => `${reason}还有 ${left} 段没有生成，也没有扣积分。`);
      return;
    }
  }

  /** 提交一段，等它做完。返回要不要接着做下一段。 */
  private async submit(
    text: string,
    speaker: FilmSpeaker,
    capability: TextToSpeechCapability,
    userId: string
  ): Promise<boolean> {
    const { signal } = this.lifetime;
    const access = await this.page.client().authorization();
    signal.throwIfAborted();
    if (access.userId !== userId) throw new Error('途中换了账号，剩下的没有提交。');
    if (this.page.paused()) throw new Error('正在核对本机工作区，剩下的没有提交，请稍后再点一次。');
    this.queue.update(queue => queue.filter(item => item !== text));
    this.waiting = this.wanting(text);
    // 排队的时候改掉或者删掉了，就不用做了
    if (!this.waiting.size) return true;
    const request = filmVoiceRequest(speaker, capability.providerRevision, text);
    const submission = await this.store.createMediaSubmission(request);
    const id = submission.idempotencyKey;
    this.working.set(text);
    this.refusals.update(refusals => new Map([...refusals].filter(([key]) => key !== text)));
    const refused = await this.runner.exclusively(id, signal, () =>
      this.runner.generate(this.store, request, submission, access, signal)
    );
    this.working.set('');
    if (refused === 'refused') await this.adoptUpdated(capability, text);
    return refused === 'rejected' || !!this.tasks().find(task => task.id === id)?.saved;
  }

  /** 没有接单：能力刚好更新过就换成最新的，不然照平台说的原因。 */
  private async adoptUpdated(used: TextToSpeechCapability, text: string): Promise<void> {
    const reason = this.refusals().get(text) ?? '平台没有接单。';
    this.refusals.update(refusals => new Map([...refusals].filter(([key]) => key !== text)));
    await this.loadCatalog();
    const latest = this.capability();
    const updated = !latest || latest.providerRevision !== used.providerRevision;
    this.problem.set(updated ? '这项能力刚刚更新过，已经换成最新的，请核对后再点一次。' : reason);
  }

  private async fetch(task: VoiceTask): Promise<void> {
    const { signal } = this.lifetime;
    this.waiting = new Set();
    this.working.set(task.request.text);
    await this.runner.exclusively(task.id, signal, () => this.runner.continueStored(this.store, task.id, signal));
    this.working.set('');
    // 别的窗口已经取好的，只会改任务记录
    await this.readAudio();
    this.useStored();
  }

  /** 读一遍本机的任务和音频。 */
  private async refresh(): Promise<void> {
    const stored = await this.runner.readTasks(this.store);
    await this.readAudio();
    this.lifetime.signal.throwIfAborted();
    this.runner.adopt(stored);
    this.tasks.set(stored.tasks.filter(isVoiceTask));
    // 停在记任务和结掉提交记录之间的，同样的文案会一直不能提交
    await this.runner.closeSubmissions(this.store, this.tasks().filter(concluded));
  }

  private async readAudio(): Promise<void> {
    const assets = await firstValueFrom(this.store.assets$('audio'));
    this.audio.set(new Set(assets.filter(isSaved).map(asset => asset.jobId)));
  }

  private record(task: MediaTask): void {
    if (isVoiceTask(task)) this.tasks.update(tasks => [task, ...tasks.filter(item => item.id !== task.id)]);
  }

  /** 存好了：给对得上的镜头换上，还有提交时等着它的。 */
  private take(task: MediaTask): void {
    this.record(task);
    if (!isVoiceTask(task)) return;
    this.audio.update(audio => new Set([...(audio ?? []), task.id]));
    this.attach(task, this.waiting);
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
    this.page.change(project => attachFilmVoice(project, voice, waiting));
  }

  /** 平台没有做成的记在镜头上，别的停下来说。 */
  private explain(text: string, task: MediaTask): void {
    if (task.status === 'failed' && isVoiceTask(task))
      this.refusals.update(refusals => new Map([...refusals, [task.request.text, text]]));
    else this.problem.set(text);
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
    if (this.working() === text) return 'working';
    if (this.queue().includes(text)) return 'queued';
    const task = this.find(text);
    if (task?.status === 'needs_review') return task.acknowledged ? 'reviewed' : 'review';
    return task ? 'waiting' : state;
  }
}
