import type {
  AsrGenerationJobSummary,
  AsrJobRequest,
  AudioGenerationJobSummary,
  AudioInputReference,
  AudioJobRequest,
  AudioResultMetadata,
  CreditAccount,
  MediaCapability,
  MediaCapabilityCatalog,
  MusicGenerationJobSummary,
  MusicJobRequest,
  TranscriptResult,
  VideoGenerationJobSummary,
  VideoJobRequest,
  VideoResultMetadata
} from '@aiao-media/api-contracts';
import {
  createRelayTaskToken,
  validateAsrGenerationJobSummary,
  validateAsrJobRequest,
  validateAudioGenerationJobSummary,
  validateAudioInputReference,
  validateAudioJobRequest,
  validateGenerationJobSummary,
  validateMediaCapabilityCatalog,
  validateMusicGenerationJobSummary,
  validateMusicJobRequest,
  validateVideoGenerationJobSummary,
  validateVideoJobRequest
} from '@aiao-media/api-contracts';
import {
  ChangeDetectionStrategy,
  Component,
  computed,
  effect,
  input,
  model,
  OnDestroy,
  signal,
  untracked,
  WritableSignal
} from '@angular/core';
import { FormsModule } from '@angular/forms';
import type { LocalMediaStore } from '../../local-data';
import { transcriptDownload } from '../../local-data';
import { LocalMediaError } from '../../local-data/local-media-error';
import { duplicateSubmission, type MediaSubmissionJob } from '../../local-data/media-submissions';
import { apiEndpoint, confirmAction } from '../../platform/local-backend';
import { ProviderFailure } from '../local-provider';
import type { ProductClient } from '../product-client';
import {
  changeRelayTickets,
  deleteRelayTask,
  foreignTaskMessage,
  MediaRelayTicket,
  relayAccess,
  relayAuthorization,
  RelayContinuationFailure,
  relayOwnerChange,
  relayOwners,
  relayOwnersKey,
  relaySubmittersKey,
  RelayTicket,
  relayTickets,
  runMediaRelayTask,
  type MediaRelayResult
} from '../relay-task-client';
import type { ProductAuthorization } from '../supabase-auth';
import { trimJournal } from '../task-journal';
import { foreignTask, reviewRefusal, type SignInState } from '../task-review';

export type MediaOperation = MediaCapability['operation'];
type MediaTaskState = {
  channel?: 'platform';
  saved?: boolean;
  acknowledged?: boolean;
};
type MediaRequest = AudioJobRequest | AsrJobRequest | MusicJobRequest | VideoJobRequest;
type MediaTask =
  | (AudioGenerationJobSummary & MediaTaskState)
  | (AsrGenerationJobSummary & MediaTaskState)
  | (MusicGenerationJobSummary & MediaTaskState)
  | (VideoGenerationJobSummary & MediaTaskState);
type MediaResult = AudioGenerationJobSummary['result'] | VideoResultMetadata | TranscriptResult;
type MediaSettlement = Pick<MediaRelayResult, 'confirm' | 'discard'>;
/** 页面上的错误。`task` 是它说的那个任务，没有就是说这次操作；`operation` 是它属于哪一页。 */
interface Problem {
  readonly text: string;
  readonly operation: MediaOperation;
  readonly task: MediaTask | null;
}
/** 上传的音频平台只留这么久，和 `apps/api/src/media-input-api.ts` 一致。 */
const inputLifetime = 10 * 60 * 1000;
const submitPaused = '正在核对本机工作区，请稍后再提交；本次未扣积分。';
const uploadPaused = '正在核对本机工作区，请稍后再选择音频。';
const operationLabels: Record<MediaOperation, string> = {
  'text-to-speech': 'TTS 配音',
  'speech-to-text': 'ASR 转写',
  'text-to-music': '生成音乐',
  'text-to-video': '生成视频'
};
/** 平台给了说法，不是断网、登录失效或者一时读不到。 */
const answered = (error: unknown): error is ProviderFailure =>
  error instanceof ProviderFailure && !(error instanceof RelayContinuationFailure);
/** 有了结论，不会再取，也不用人核对。 */
const concluded = (task: MediaTask): boolean => !!task.saved || !!task.acknowledged || task.status === 'failed';
const mediaTicket = (ticket: RelayTicket | undefined): ticket is MediaRelayTicket => ticket?.kind === 'media';
const isAudioResult = (value: MediaResult | null): value is AudioResultMetadata =>
  !!value && 'mediaType' in value && value.mediaType === 'audio/wav';
const isVideoResult = (value: MediaResult | null): value is NonNullable<VideoGenerationJobSummary['result']> =>
  !!value && 'mediaType' in value && value.mediaType === 'video/mp4';
const isTranscriptResult = (value: MediaResult | null): value is TranscriptResult =>
  !!value && 'kind' in value && value.kind === 'transcript';

@Component({
  selector: 'app-media-generation',
  imports: [FormsModule],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './media-generation.html'
})
export class MediaGeneration implements OnDestroy {
  private readonly inputReference = signal<AudioInputReference | null>(null);
  /** 音频是什么时候传完的，按这台设备的时间。 */
  private inputUploadedAt = Infinity;
  private readonly problem = signal<Problem | null>(null);
  /** 正在处理哪一页的事，没有就是空闲。 */
  private readonly working = signal<MediaOperation | null>(null);
  /** 最近一次提交的任务。 */
  private readonly submitted = signal('');
  /** 最近一次提交的已经存好了。页面可能接着显示别的任务，要说明它在，也不能让人再提交一遍。 */
  private readonly delivered = signal<MediaTask | null>(null);
  /** 这一轮没取成、没存成的任务：先取别的，都取完了再从头来一轮。打开页面、换页和重新登录也从头来。 */
  private readonly postponed = new Map<string, number>();
  /** 第几轮：有任务处理完了就开始新的一轮，以前没取成的都能再试一次。`postponed` 记着各是哪一轮没取成。 */
  private round = 0;
  private tickets: Record<string, RelayTicket> = {};
  private readonly taskOwners = signal<Record<string, string>>({});
  /** 独立部署里提交各个任务的账号，只用来判断谁能记录核查。 */
  private readonly taskSubmitters = signal<Record<string, string>>({});
  /** 忙的时候账号核对完了，忙完再看有没有等它的任务。 */
  private continueLater = false;
  /** 忙的时候换到了另一个媒体页，忙完读那一页的任务。 */
  private pageChanged = false;
  private generation = 0;
  private readonly lifetime = new AbortController();
  /** 到换本机副本为止：换了就不再等原来那份里的任务，它的令牌留在原来那份，换回去再取。 */
  private copyLifetime = new AbortController();
  private ownedResultUrl: string | null = null;
  private ownedDownloadUrl: string | null = null;
  private settlement: MediaSettlement | null = null;
  private resultBlob: Blob | null = null;
  private submissionInFlight = false;
  /** 现在显示的内容属于哪份本机副本。 */
  private openedWorkspace = '';
  /** 页面上的结果就是当前任务的，不是上一次留下的。 */
  private readonly resultReady = computed(() => !!this.result() && this.resultTask()?.id === this.task()?.id);
  /** 页面上是别人要核对的任务。重读名单时还是同一个，不会再看一遍。 */
  private readonly foreignReview = computed(() => {
    const task = this.pageTask();
    return task?.status === 'needs_review' && this.foreign(task) ? task : null;
  });

  readonly client = input.required<ProductClient>();
  readonly appSessionRequired = input(false);
  readonly store = input<LocalMediaStore | null>(null);
  readonly authReady = input(false);
  /** 正在核对该用哪一份副本：可以接着写，先不能提交，不然任务会留在换走的那份里。 */
  readonly paused = input(false);
  /** 已经核对完的账号。联合部署要有它才能继续任务，两种部署都要有它才能记录核查。 */
  readonly relayAccount = input<string | null>(null);
  /** 现在怎么登录、登录到哪一步，不能记录核查时用它说明原因。 */
  readonly signInState = input.required<SignInState>();
  /** 账号还不能继续任务的原因，没有就用这里的说明。 */
  readonly accountNotice = input('');
  readonly workspaceKey = input('');
  readonly credits = input<CreditAccount | null>(null);
  readonly initialOperation = input<MediaOperation>('text-to-speech');
  readonly showOperationTabs = input(true);

  readonly operation = signal<MediaOperation>('text-to-speech');
  readonly capabilities = signal<MediaCapabilityCatalog | null>(null);
  readonly capabilityBusy = signal(false);
  readonly capabilityMessage = signal('');
  /** 去统一登录再回来时由外层放回来。 */
  readonly text = model('');
  readonly language = signal('');
  readonly voiceId = signal('');
  readonly speed = signal(1);
  readonly musicDuration = signal(5);
  readonly musicInstrumental = signal(true);
  readonly videoRatio = signal('16:9');
  readonly videoDuration = signal(5);
  readonly videoResolution = signal('768P');
  readonly inputName = model('');
  readonly inputBusy = signal(false);
  readonly inputMessage = signal('');
  readonly task = signal<MediaTask | null>(null);
  readonly result = signal<MediaResult | null>(null);
  /** 页面上的结果是哪个任务的：提交下一个任务以后，上一次的结果还留着，直到有新的。 */
  readonly resultTask = signal<MediaTask | null>(null);
  readonly resultUrl = signal<string | null>(null);
  readonly downloadUrl = signal<string | null>(null);
  readonly saved = signal(false);
  readonly busy = computed(() => this.working() !== null);
  /** 页面上的结果还没存进本机，是哪个任务的。空间满了只能靠它下载，自动取别的时不能收起来，也不能换掉。 */
  readonly unsavedTask = computed(() => (this.result() && !this.saved() ? this.resultTask() : null));
  /** 在忙的就是它自己时先不显示，忙完再说有没有存好。 */
  readonly shownResult = computed(() =>
    !this.busy() || (this.unsavedTask() && !this.resultReady()) ? this.result() : null
  );
  /** 说的不是这一页、这个任务时要写明，不然会看成现在这个的。 */
  readonly error = computed(() => {
    const problem = this.problem();
    // 要别人核对的和现在的账号无关，本人回来再说
    if (!problem || (problem.task?.status === 'needs_review' && this.foreign(problem.task))) return '';
    const { text, operation, task } = problem;
    if (operation !== this.operation()) return `「${operationLabels[operation]}」：${text}`;
    const current = this.pageTask();
    return task && current && current.id !== task.id ? `另一个任务：${text}` : text;
  });
  readonly message = signal('');
  readonly copied = signal(false);

  readonly selectedCapability = computed(
    () => this.capabilities()?.capabilities.find(item => item.operation === this.operation()) ?? null
  );
  readonly textToSpeechCapability = computed(() => {
    const capability = this.selectedCapability();
    return capability?.operation === 'text-to-speech' ? capability : null;
  });
  readonly speechToTextCapability = computed(() => {
    const capability = this.selectedCapability();
    return capability?.operation === 'speech-to-text' ? capability : null;
  });
  readonly textToMusicCapability = computed(() => {
    const capability = this.selectedCapability();
    return capability?.operation === 'text-to-music' ? capability : null;
  });
  readonly textToVideoCapability = computed(() => {
    const capability = this.selectedCapability();
    return capability?.operation === 'text-to-video' ? capability : null;
  });
  readonly textMaxLength = computed(() => {
    const capability = this.selectedCapability();
    return capability && 'textMaxLength' in capability.input ? capability.input.textMaxLength : null;
  });
  readonly audioResult = computed(() => {
    const value = this.result();
    return isAudioResult(value) ? value : null;
  });
  readonly videoResult = computed(() => {
    const value = this.result();
    return isVideoResult(value) ? value : null;
  });
  readonly transcriptResult = computed(() => {
    const value = this.result();
    return isTranscriptResult(value) ? value : null;
  });
  readonly canSubmit = computed(() => {
    const capability = this.selectedCapability();
    if (!capability || !this.authReady() || this.paused() || !this.store() || this.busy()) return false;
    if (this.operation() === 'speech-to-text') return !this.inputBusy() && this.inputReference() !== null;
    const maxLength = this.textMaxLength();
    return maxLength !== null && this.text().trim().length > 0 && this.text().trim().length <= maxLength;
  });
  /** 手上的任务是这一页的。换到另一个媒体页以后，上一页的任务不在这里显示。 */
  readonly pageTask = computed(() => {
    const task = this.task();
    return task?.request.operation === this.operation() ? task : null;
  });
  /** 上面的错误要人核对的任务，不是页面上那个：在错误旁边核对。 */
  readonly reviewTask = computed(() => {
    const task = this.problem()?.task;
    if (task?.status !== 'needs_review' || task.acknowledged || task.id === this.pageTask()?.id) return null;
    return this.foreign(task) ? null : task;
  });
  /** 现在不能核对它的原因，能核对时是空的。 */
  readonly reviewNotice = computed(() => {
    const task = this.reviewTask();
    return task ? this.refusal(task) : '';
  });
  /** 在忙的是另一个媒体页的任务。 */
  readonly busyElsewhere = computed(() => {
    const working = this.working();
    return working && working !== this.operation() ? operationLabels[working] : '';
  });
  readonly resultTitle = computed(() => {
    const task = this.resultTask();
    if (task && task.request.operation !== this.operation())
      return `「${operationLabels[task.request.operation]}」的结果`;
    return task && this.submitted() && task.id !== this.submitted() ? '之前的结果' : '已生成结果';
  });
  /** 最近一次提交的已经存好，页面上却是另一个任务。 */
  readonly deliveredAside = computed(() => {
    const task = this.delivered();
    return !!task && task.request.operation === this.operation() && task.id !== this.task()?.id;
  });
  /** 是另一个账号提交的任务。 */
  readonly foreignTask = computed(() => {
    const task = this.task();
    return !!task && this.foreign(task);
  });
  /** 任务还不能继续、还不能核对的原因。 */
  readonly taskNotice = computed(() => {
    const task = this.pageTask();
    if (!task || task.saved || task.acknowledged || task.status === 'failed') return '';
    if (task.status === 'needs_review') return this.refusal(task);
    if (this.resultReady()) return '';
    if (this.foreignTask()) return foreignTaskMessage;
    return this.taskAccess(task.id) === 'waiting' ?
        this.accountNotice() || '登录并通过验证后，会接着取回这个任务的结果。'
      : '';
  });
  readonly statusLabel = computed(() => {
    const task = this.pageTask();
    if (!task) return '等待输入';
    if (task.status === 'processing' || task.status === 'queued')
      return this.working() === this.operation() ? '正在生成' : '等待取回结果';
    if (task.saved) return '已保存到本机';
    if (task.status === 'completed') return '结果待保存';
    if (task.status === 'needs_review') return '待核查平台任务';
    return '任务失败';
  });
  readonly downloadName = computed(() => {
    const task = this.resultTask();
    const id = task?.id ?? 'media';
    const operation = task?.request.operation;
    return (
      operation === 'speech-to-text' ? `transcript-${id}.txt`
      : operation === 'text-to-video' ? `video-${id}.mp4`
      : `audio-${id}.wav`
    );
  });
  readonly operationLabel = computed(() => operationLabels[this.operation()]);
  readonly inputLabel = computed(
    () =>
      ({
        'text-to-speech': '朗读文本',
        'speech-to-text': '上传 WAV 音频',
        'text-to-music': '音乐提示词',
        'text-to-video': '视频提示词'
      })[this.operation()]
  );
  readonly inputPlaceholder = computed(
    () =>
      ({
        'text-to-speech': '输入要朗读的文本，可以先写完整句子再选择声音和语速。',
        'speech-to-text': '',
        'text-to-music': '描述曲风、情绪、乐器和使用场景，例如：轻快的城市 Lo-fi，适合短视频片头。',
        'text-to-video': '描述主体、动作、镜头和氛围，例如：雨夜街头的霓虹倒影，镜头缓慢推进。'
      })[this.operation()]
  );
  readonly textCount = computed(() => this.text().length);

  constructor() {
    effect(() => {
      const initialOperation = this.initialOperation();
      if (initialOperation === this.operation()) return;
      this.operation.set(initialOperation);
      this.resetOperationDefaults(
        this.capabilities()?.capabilities.find(item => item.operation === initialOperation) ?? null
      );
      this.clearResult();
      // 说的不是任务，是上一页这次操作的，换页就过去了
      if (!untracked(this.problem)?.task) this.problem.set(null);
      untracked(() => this.openOperation());
    });
    effect(() => {
      const store = this.store();
      const workspaceKey = this.workspaceKey();
      if (!store || !workspaceKey) return;
      if (this.openedWorkspace && this.openedWorkspace !== workspaceKey) this.leaveWorkspace();
      this.openedWorkspace = workspaceKey;
      const generation = ++this.generation;
      void this.loadWorkspace(store, generation);
    });
    // 账号核对完或换了账号，接着处理等它的任务；令牌续期还是同一个账号，不会触发
    effect(() => {
      if (this.appSessionRequired() && this.relayAccount()) untracked(() => this.continueTask());
    });
    // 换了账号，或者取着别人的任务时结果说不准：页面上是别人要核对的，就看自己有没有
    effect(() => {
      this.relayAccount();
      const task = this.foreignReview();
      if (task) untracked(() => void this.showOwnReview(task));
    });
    void this.loadCapabilities();
  }

  ngOnDestroy(): void {
    this.lifetime.abort();
    this.copyLifetime.abort();
    this.revokeResultUrls();
  }

  async loadCapabilities(): Promise<void> {
    if (this.capabilityBusy()) return;
    this.capabilityBusy.set(true);
    this.capabilityMessage.set('');
    try {
      this.capabilities.set(await this.readCapabilities());
      this.resetOperationDefaults(this.selectedCapability());
    } catch {
      if (this.lifetime.signal.aborted) return;
      this.capabilities.set(null);
      this.capabilityMessage.set('媒体能力目录读取失败，请检查网络后重新读取。');
    } finally {
      this.capabilityBusy.set(false);
    }
  }

  selectOperation(operation: MediaOperation): void {
    if (this.busy()) return;
    this.operation.set(operation);
    this.resetOperationDefaults(this.capabilities()?.capabilities.find(item => item.operation === operation) ?? null);
    this.clearResult();
  }

  clearText(): void {
    if (this.busy() || this.inputBusy() || this.operation() === 'speech-to-text') return;
    this.text.set('');
    this.problem.set(null);
    this.message.set('');
    this.clearResult();
  }

  async selectFile(event: Event): Promise<void> {
    const input = event.target as HTMLInputElement;
    const file = input.files?.[0] ?? null;
    input.value = '';
    if (!file || this.inputBusy()) return;
    if (this.paused()) {
      this.fail(uploadPaused, 'speech-to-text');
      return;
    }
    this.inputBusy.set(true);
    this.inputMessage.set('');
    this.problem.set(null);
    const { signal } = this.copyLifetime;
    try {
      const capability = this.capabilities()?.capabilities.find(item => item.operation === 'speech-to-text');
      if (!capability || capability.operation !== 'speech-to-text') throw new Error('ASR 能力目录不可用。');
      if (file.size > capability.input.maxBytes)
        throw new Error(`音频超过 ${capability.input.maxBytes} 字节限制，请剪短后重新上传。`);
      const durationMs = await this.wavDurationMs(file);
      if (durationMs > capability.input.maxDurationMs)
        throw new Error(`音频超过 ${capability.input.maxDurationMs / 1000} 秒限制，请剪短后重新上传。`);
      const access = await this.client().authorization();
      if (this.paused()) throw new Error(uploadPaused);
      const response = await fetch(apiEndpoint('/api/media/inputs'), {
        method: 'POST',
        cache: 'no-store',
        credentials: 'omit',
        redirect: 'error',
        headers: { authorization: `Bearer ${access.session.access_token}`, 'content-type': 'audio/wav' },
        body: file,
        signal
      });
      if (!response.ok) throw new Error('音频上传失败，请检查格式后重试。');
      const reference = validateAudioInputReference(await response.json());
      signal.throwIfAborted();
      this.inputReference.set(reference);
      this.inputUploadedAt = Date.now();
      this.inputName.set(file.name);
      this.inputMessage.set(`已上传 ${file.name}，${Math.round(reference.durationMs / 1000)} 秒`);
    } catch (error) {
      if (signal.aborted) return;
      this.inputReference.set(null);
      this.inputName.set('');
      this.fail(error instanceof Error ? error.message : '音频上传失败，请重试。', 'speech-to-text');
    } finally {
      this.inputBusy.set(false);
    }
  }

  async submit(): Promise<void> {
    const store = this.store();
    const capability = this.selectedCapability();
    if (!store || !capability || !this.canSubmit() || this.submissionInFlight) return;
    const unsaved = this.unsavedTask();
    if (unsaved && this.requested(unsaved, capability)) {
      this.fail('同样的内容已经有结果，只是还没有保存到本机，请点「重试保存到本机」。');
      return;
    }
    const known = [this.task(), this.delivered(), this.reviewTask()];
    const previous = known.find(task => task && this.requested(task, capability));
    if (previous && this.repeated(previous)) return;
    if (
      unsaved &&
      !(await confirmAction(
        '上一次的结果还没有保存到本机，新的结果出来以后就会换掉它；从提交那次算起 24 小时内，重新打开这个页面还能取回。仍要提交新任务吗？'
      ))
    )
      return;
    if (this.paused()) {
      this.fail(submitPaused);
      return;
    }
    if (!this.canSubmit() || this.submissionInFlight) return;
    const input = this.operation() === 'speech-to-text' ? this.inputReference() : null;
    // 不和 `expiresAt` 比：那是服务器的时间，这台设备的可能不准
    if (input && Date.now() - this.inputUploadedAt >= inputLifetime) {
      this.forgetInput(input.id);
      this.fail('上传的音频已过期，请重新上传。');
      return;
    }
    this.submissionInFlight = true;
    const { operation } = capability;
    this.working.set(operation);
    this.problem.set(null);
    this.message.set('');
    const { signal } = this.copyLifetime;
    let submitted = '';
    try {
      // 核对账号和积分时还能改字、换页，提交的是点的时候那份
      const request = this.buildRequest(capability);
      const access = await this.client().authorization();
      const balance = await this.client().credits();
      if (balance.account.available < capability.credits)
        throw new Error(`可用积分不足，本次需要 ${capability.credits} 积分。`);
      signal.throwIfAborted();
      if (this.paused()) throw new Error(submitPaused);
      const submission = await store.createMediaSubmission(request);
      submitted = submission.idempotencyKey;
      this.submitted.set(submitted);
      this.delivered.set(null);
      const refused = await this.exclusively(submitted, signal, () =>
        this.generate(store, request, submission, access, signal)
      );
      const replaced = refused && store === this.store() ? await this.adoptUpdatedCapability(capability) : null;
      if (!replaced || store !== this.store()) return;
      this.fail(
        replaced.length ?
          `这项能力刚刚更新过，已经换成最新的。原来选的没有了，${replaced.join('、')}，请核对后再提交；本次未扣积分。`
        : '这项能力刚刚更新过，已经换成最新的，请再提交一次；本次未扣积分。',
        operation
      );
    } catch (error) {
      if (signal.aborted || store !== this.store()) return;
      this.fail(error instanceof Error ? error.message : '媒体任务失败，请核对任务状态。', operation);
    } finally {
      this.submissionInFlight = false;
      this.finish(submitted);
    }
  }

  /** `continuing` 是账号重新核对完自己来重试，别的任务没成的原因要留着。 */
  async retrySave(continuing = false): Promise<void> {
    const store = this.store();
    const task = this.resultTask();
    if (!store || !task || !this.result()) return;
    // 等锁的时候可能换了页，结果和结算都会收起来
    const { resultBlob: blob, settlement } = this;
    if (!blob) return;
    this.working.set(task.request.operation);
    if (!continuing || this.problem()?.task?.id === task.id) this.problem.set(null);
    try {
      await this.exclusively(task.id, this.copyLifetime.signal, async () => {
        const stored = await this.readTasks(store);
        const saved = stored.tasks.find(item => item.id === task.id && item.saved);
        if (!saved) return this.saveAndSettle(store, task, blob, settlement);
        // 另一个标签页已经存好、确认过了
        this.tickets = stored.tickets;
        this.showSaved(saved);
      });
    } catch (error) {
      if (store === this.store())
        this.fail(error instanceof Error ? error.message : '本机保存失败，请释放空间后重试。', task);
    } finally {
      this.finish(task.id);
    }
  }

  async acknowledge(task = this.task()): Promise<void> {
    const store = this.store();
    if (!store || task?.status !== 'needs_review' || task.acknowledged || this.refusal(task)) return;
    try {
      const acknowledged = { ...task, acknowledged: true, updatedAt: new Date().toISOString() } as MediaTask;
      // 先结掉提交记录再写任务，停在中间还能再点一次
      await this.closeSubmissions(store, [task]);
      await this.writeTask(store, acknowledged, this.tickets[task.id]);
      if (store !== this.store()) return;
      if (this.task()?.id === task.id) this.task.set(acknowledged);
      if (this.problem()?.task?.id === task.id) this.problem.set(null);
      await this.releaseTicket(store, task.id);
      if (store === this.store()) this.message.set('已记录待核查结果，不会自动重新生成。');
    } catch {
      if (store === this.store()) this.fail('核对记录保存失败，请重试。', task);
    }
  }

  async copyTranscript(): Promise<void> {
    const result = this.result();
    if (!isTranscriptResult(result)) return;
    try {
      await navigator.clipboard.writeText(result.text);
      this.copied.set(true);
      setTimeout(() => this.copied.set(false), 1200);
    } catch {
      this.fail('复制失败，请手动选择文本。');
    }
  }

  transcriptDownload(): Blob | null {
    const result = this.result();
    return isTranscriptResult(result) ? transcriptDownload(result) : null;
  }

  private fail(text: string, about: MediaTask | MediaOperation = this.operation()): void {
    const task = typeof about === 'string' ? null : about;
    this.problem.set({ text, operation: task?.request.operation ?? (about as MediaOperation), task });
  }

  /** 先记下任务和令牌，再记发送时间，最后发请求。返回平台是不是明确拒绝了。 */
  private async generate(
    store: LocalMediaStore,
    request: MediaRequest,
    submission: { key: string; idempotencyKey: string },
    access: ProductAuthorization,
    signal: AbortSignal
  ): Promise<boolean> {
    const task = this.pendingTask(submission.idempotencyKey, request, new Date().toISOString());
    const ticket: MediaRelayTicket = { token: createRelayTaskToken(), accepted: false, kind: 'media' };
    try {
      await this.writeTask(store, task, ticket, access.userId);
    } catch (error) {
      // 撤不掉也不要紧：没发出去的不挡住下一次提交
      await store.discardUnsentMediaSubmission(submission.key).catch(() => undefined);
      throw error;
    }
    if (store !== this.store()) return false;
    this.task.set(task);
    try {
      await store.markMediaSubmissionSent(submission.key);
    } catch (error) {
      await this.recordFailure(store, task, true);
      throw error;
    }
    try {
      await this.receive(store, task, ticket, signal, { request, accessToken: access.session.access_token });
      return false;
    } catch (error) {
      if (signal.aborted || store !== this.store()) return false;
      await this.settleFailure(store, task, error);
      return error instanceof ProviderFailure && error.rejected;
    }
  }

  /**
   * `resumable` 只找现在就能接着取的，没有就不换页面上的任务；`others` 再去掉这一轮没取成的，不会来回反复取。
   * `continuing` 是刚忙完别的自己接着取，那次没成的原因要留着。
   */
  private async loadWorkspace(
    store: LocalMediaStore,
    generation: number,
    { resumable = false, others = false, continuing = false } = {}
  ): Promise<void> {
    try {
      const { tasks, tickets, owners, submitters } = await this.readTasks(store);
      if (generation !== this.generation || store !== this.store()) return;
      this.tickets = tickets;
      this.taskOwners.set(owners);
      this.taskSubmitters.set(submitters);
      if (!continuing) this.postponed.clear();
      const settled = tasks.filter(concluded);
      await this.closeSubmissions(store, settled);
      if (generation !== this.generation || store !== this.store()) return;
      for (const item of settled) this.showConcluded(item);
      const unsaved = this.unsavedTask();
      const kept = unsaved?.request.operation === this.operation() ? unsaved : null;
      const unfinished = tasks
        .filter(
          item =>
            item.request.operation === this.operation() &&
            item.id !== unsaved?.id &&
            (item.status === 'needs_review' || this.retrievable(item, tickets[item.id]))
        )
        .sort((left, right) => this.precedence(left) - this.precedence(right));
      const current =
        resumable || kept ?
          unfinished.find(
            item =>
              item.status !== 'needs_review' &&
              this.taskAccess(item.id) === 'ready' &&
              !(others && this.postponed.get(item.id) === this.round)
          )
        : unfinished[0];
      if (!current) {
        // 别的都处理完了，回到还没存进本机的这个；还在等、要人核对的留在页面上
        const task = this.task();
        if (kept && (!task || task.status === 'completed' || concluded(task))) this.task.set(kept);
        return;
      }
      // 剩下的这一轮都试过了
      if (this.postponed.get(current.id) === this.round) this.round++;
      this.task.set(current);
      if (current.status === 'needs_review') return;
      void this.resume(current, generation, continuing);
    } catch (error) {
      if (generation === this.generation)
        this.message.set(error instanceof Error ? error.message : '媒体任务读取失败，请刷新重试。');
    }
  }

  private async readTasks(store: LocalMediaStore) {
    const rows = await store.collection('tasks');
    const relay = await store.preference('relay-tasks-v1');
    // 后读账号：读的时候又记下一个任务，不能只看到任务、看不到是谁的
    const owners = await store.preference(relayOwnersKey);
    const submitters = await store.preference(relaySubmittersKey);
    return {
      tasks: rows.map(row => this.decodeTask(row.payload)).filter((task): task is MediaTask => task !== null),
      tickets: relayTickets(relay?.payload ?? null),
      owners: relayOwners(owners?.payload ?? null),
      submitters: relayOwners(submitters?.payload ?? null)
    };
  }

  /** 平台上可能还有它的结果。已保存的都确认过了，只剩令牌要清，由外层页面清。 */
  private retrievable(task: MediaTask, ticket: RelayTicket | undefined): boolean {
    return !task.saved && mediaTicket(ticket) && (task.status === 'processing' || task.status === 'completed');
  }

  /**
   * 任务有了结论，提交记录就要结掉，不然同样的内容再也不能提交。旧版本先写任务再结它，会停在中间；
   * 已保存的文件在本机，平台上的任务由外层页面删掉，没确认的积分会退回。
   */
  private async closeSubmissions(store: LocalMediaStore, tasks: readonly MediaTask[]): Promise<void> {
    if (!tasks.length) return;
    for (const { key, idempotencyKey, jobId, firstSentAt, resultHandled } of await store.mediaSubmissions()) {
      const task = tasks.find(item => item.id === (jobId ?? idempotencyKey));
      if (!task || resultHandled || !firstSentAt) continue;
      if (!jobId) await store.confirmMediaSubmission(key, this.protocolTask(task));
      await store.markMediaSubmissionHandled(task.id);
    }
  }

  /**
   * 先处理哪个，小的在前：已经有结果的、还在生成的、以前没取成的、等人核对的、核对过的。
   * 别的账号的任务不能挡住自己的。
   */
  private precedence(task: MediaTask): number {
    if (this.foreign(task)) return 6;
    if (task.status === 'needs_review') return task.acknowledged ? 5 : 4;
    return (task.status === 'completed' ? 0 : 1) + (this.postponed.has(task.id) ? 2 : 0);
  }

  /** 换到了另一个媒体页：读那一页自己没取完的任务，手上有别的就等它结束。 */
  private openOperation(): void {
    const store = this.store();
    if (this.busy()) this.pageChanged = true;
    else if (store && this.openedWorkspace) void this.loadWorkspace(store, this.generation);
  }

  /** 账号核对完、又提交了同样的内容：没存好的结果先存好，再接着取没取完的。 */
  private continueTask(continuing = false): void {
    if (this.busy()) {
      this.continueLater = true;
      return;
    }
    const store = this.store();
    // 任务还没读出来时不用管，读的时候会自己看账号
    if (!store || !this.task()) return;
    const unsaved = this.unsavedTask();
    if (unsaved && this.taskAccess(unsaved.id) === 'ready') {
      if (!continuing) this.postponed.clear();
      void this.retrySave(true);
      return;
    }
    // 它的结果已经在页面上就不再取，看还有没有别的在等
    void this.loadWorkspace(store, this.generation, { resumable: this.resultReady(), continuing });
  }

  /** `shown` 是页面上别人要核对的任务。自己也有要核对的就换成自己的，不去取没取完的。 */
  private async showOwnReview(shown: MediaTask): Promise<void> {
    const store = this.store();
    const stored = store && (await this.readTasks(store).catch(() => null));
    // 读的时候可能换了副本、换了页，或者又提交了一个；读不出来就留着原来的说明
    if (!stored || store !== this.store() || this.pageTask() !== shown) return;
    const { tasks, owners, submitters } = stored;
    // 另一个标签页可能又记下了任务；只看任务、不看是谁的，会当成没记下账号的旧任务
    this.taskOwners.set(owners);
    this.taskSubmitters.set(submitters);
    const own = tasks.find(
      item =>
        item.request.operation === this.operation() &&
        item.status === 'needs_review' &&
        !item.acknowledged &&
        !this.foreign(item)
    );
    if (own) this.task.set(own);
  }

  /**
   * `settled` 是刚处理的任务。存好了，令牌也清掉了，就接着取下一个没取完的。
   * `closed` 是它已经有了结论，不会再取：没取到也不能挡住后面的。
   * `unfinished` 是这一轮没取成，还会再取；取到了、没存进本机的也一样。都先让别的取，不挡住它们。
   */
  private finish(settled = '', { closed = false, unfinished = false } = {}): void {
    this.working.set(null);
    const { continueLater, pageChanged } = this;
    this.continueLater = false;
    this.pageChanged = false;
    const store = this.store();
    if (!store) return;
    const shown = this.resultTask()?.id === settled;
    const done = closed || (shown && this.saved() && !this.tickets[settled]);
    const postponed = !done && (unfinished || (shown && !this.saved()));
    if (done) {
      this.postponed.delete(settled);
      this.round++;
    }
    if (postponed) this.postponed.set(settled, this.round);
    if (pageChanged) void this.loadWorkspace(store, this.generation, { continuing: true });
    else if (continueLater && (!done || this.unsavedTask())) this.continueTask(true);
    else if (done) void this.loadWorkspace(store, this.generation, { resumable: true, continuing: true });
    else if (postponed)
      void this.loadWorkspace(store, this.generation, { resumable: true, others: true, continuing: true });
  }

  private taskAccess(id: string) {
    return relayAccess(this.taskOwners()[id], this.appSessionRequired(), this.relayAccount());
  }
  /** 提交这个任务的账号；以前的版本没有记下来的是 undefined。 */
  private submitter(id: string): string | undefined {
    return this.taskOwners()[id] ?? this.taskSubmitters()[id];
  }
  private foreign(task: MediaTask): boolean {
    return foreignTask(task.status, this.taskAccess(task.id), this.submitter(task.id), this.relayAccount());
  }
  /** 不能记录核查这个任务的原因，能记录时是空的。 */
  private refusal(task: MediaTask): string {
    return reviewRefusal('记录核查', this.submitter(task.id), this.relayAccount(), this.signInState());
  }

  /** 同一个任务一次只由一个标签页处理：不然慢的那个会把另一个记下的结果改掉。 */
  private exclusively<T>(id: string, signal: AbortSignal, work: () => Promise<T>): Promise<T> {
    return navigator.locks.request(`aiao-media-task-${id}`, { signal }, work) as Promise<T>;
  }

  private async resume(task: MediaTask, generation: number, continuing: boolean): Promise<void> {
    const { id } = task;
    const store = this.store();
    if (!store || generation !== this.generation || this.taskAccess(id) !== 'ready') return;
    if (this.busy()) {
      this.continueLater = true;
      return;
    }
    this.working.set(task.request.operation);
    // 说的就是它，或者是这一页以前的操作，重新取就过去了；说的是别的任务、别的页的留着
    const problem = this.problem();
    const dated = problem?.task ? problem.task.id === id : !continuing && problem?.operation === this.operation();
    if (dated) this.problem.set(null);
    const { signal } = this.copyLifetime;
    let closed = false;
    try {
      closed = await this.exclusively(id, signal, () => this.continueStored(store, id, signal));
    } catch (error) {
      if (signal.aborted || store !== this.store()) return;
      this.fail(error instanceof Error ? error.message : '原媒体任务续接失败，请刷新重试。', task);
    } finally {
      this.finish(id, { closed, unfinished: !closed && !signal.aborted });
    }
  }

  /** 接着取本机记着的任务。返回它是不是存好了，或者已经有了结论，不用再取。 */
  private async continueStored(store: LocalMediaStore, id: string, signal: AbortSignal): Promise<boolean> {
    // 等着的时候，另一个标签页可能已经处理完
    const { tasks, tickets } = await this.readTasks(store);
    if (store !== this.store()) return false;
    const task = tasks.find(item => item.id === id);
    const ticket = tickets[id];
    if (!task || !mediaTicket(ticket) || !this.retrievable(task, ticket)) {
      this.tickets = tickets;
      if (this.task()?.id === id) this.task.set(task ?? null);
      return true;
    }
    try {
      return await this.receive(store, task, ticket, signal);
    } catch (error) {
      if (signal.aborted || store !== this.store()) return false;
      if (answered(error) && (await this.storedLocally(store, task))) {
        await this.closeSubmissions(store, [task]);
        await this.recordSaved(store, task);
        return true;
      }
      return this.settleFailure(store, task, error);
    }
  }

  /**
   * 上次文件已经存好，只差向平台确认，或者只差记成已保存。平台上的任务过期以后就确认不了了，
   * 文件在就算存好，不能说成没有结果。
   */
  private async storedLocally(store: LocalMediaStore, task: MediaTask): Promise<boolean> {
    if (task.status !== 'completed') return false;
    try {
      if (task.request.operation === 'speech-to-text') return (await store.transcript(task.id)).status === 'saved';
      await store.assetBlob(task.request.kind, task.id);
      return true;
    } catch (error) {
      if (error instanceof LocalMediaError && error.code === 'corrupt') return false;
      throw error;
    }
  }

  /**
   * 等平台的结果，存进本机再结算。返回有没有存好。`submitted` 是第一次提交时才有的。
   * 页面上还有没存好的结果就不换掉，除非取到的是刚提交的那个：提交时问过用户了。没换上、又存不进本机的以后再取。
   */
  private async receive(
    store: LocalMediaStore,
    task: MediaTask,
    ticket: MediaRelayTicket,
    signal: AbortSignal,
    submitted?: { request: MediaRequest; accessToken: string }
  ): Promise<boolean> {
    const result = await runMediaRelayTask({
      id: task.id,
      authorize: this.relayAuthorization(this.taskOwners()[task.id]),
      ticket,
      request: null,
      ...submitted,
      signal,
      accepted: async () => {
        ticket.accepted = true;
        await this.writeTicket(store, task.id, ticket);
      }
    });
    // 等结果时换了本机副本：任务和令牌还在原来那份里，换回去再接着取
    if (store !== this.store()) return false;
    const completed = {
      ...task,
      status: 'completed' as const,
      updatedAt: new Date().toISOString(),
      delivery: { status: 'available' as const, expiresAt: null, acknowledgedAt: null },
      failure: null,
      result: result.manifest,
      ...(result.providerRequestId ? { providerRequestId: result.providerRequestId } : {})
    } as MediaTask;
    const submission = (await store.mediaSubmissions()).find(item => item.idempotencyKey === task.id);
    if (!submission) throw new Error('媒体结果没有对应的本机提交意图。');
    await store.confirmMediaSubmission(submission.key, this.protocolTask(completed));
    await this.writeTask(store, completed, ticket);
    if (store !== this.store()) return false;
    this.task.set(completed);
    const unsaved = this.unsavedTask();
    if (!unsaved || [unsaved.id, this.submitted()].includes(task.id)) this.setResult(completed, result);
    return this.saveCompleted(store, completed, result);
  }

  /** 平台给了说法的记下来；断网、登录失效和本机出错的保持原状，令牌还在，以后接着取。返回有没有记下来。 */
  private async settleFailure(store: LocalMediaStore, task: MediaTask, error: unknown): Promise<boolean> {
    const recorded = answered(error) ? await this.recordFailure(store, task, error.rejected) : null;
    if (store !== this.store()) return !!recorded;
    const interrupted = error instanceof TypeError || error instanceof DOMException;
    this.fail(
      error instanceof Error && !interrupted ? error.message : '结果还没有取完，刷新页面后会接着取回，不会重复扣积分。',
      recorded ?? task
    );
    return !!recorded;
  }

  /** 平台没给出结果时记下来：明确拒绝的算失败，同样的内容可以再提交；说不准的等人核对。返回记下的任务，没写成是 null。 */
  private async recordFailure(store: LocalMediaStore, task: MediaTask, rejected: boolean): Promise<MediaTask | null> {
    const failed = {
      ...task,
      status: rejected ? ('failed' as const) : ('needs_review' as const),
      updatedAt: new Date().toISOString(),
      delivery: { status: 'unavailable' as const, expiresAt: null, acknowledgedAt: null },
      failure: {
        category: rejected ? ('invalid_request' as const) : ('dispatch_uncertain' as const),
        retryable: !rejected
      },
      result: null
    } as MediaTask;
    const accepted = this.tickets[task.id]?.accepted;
    const refusedInput = rejected && !accepted && task.request.operation === 'speech-to-text';
    try {
      const submission = (await store.mediaSubmissions()).find(item => item.idempotencyKey === task.id);
      // 先结掉提交记录再写任务：停在这中间，任务还没取完，下次会再走一遍；反过来就没有人再来结掉它
      if (submission && !submission.firstSentAt) await store.discardUnsentMediaSubmission(submission.key);
      else if (submission) {
        await store.confirmMediaSubmission(submission.key, this.protocolTask(failed));
        if (rejected) await store.markMediaSubmissionHandled(task.id);
      }
      // 没有接单的转写先问平台再写：外层页面看到「失败」也会去删，就分不清平台记没记下过它
      const removed = refusedInput ? await this.removeTask(task.id) : undefined;
      await this.writeTask(store, failed, this.tickets[task.id]);
      if (store === this.store()) this.task.set(failed);
      if (rejected) await this.releaseTicket(store, task.id, removed);
      // 平台记下过的，有了结论就会删掉它的音频；预占积分被拒的没有接单，但是也记下过。没问到的当作记下过
      if (task.request.operation === 'speech-to-text' && (accepted || (refusedInput && removed !== false)))
        this.forgetInput(task.request.input.id, '上传的音频已经用掉，请重新上传后再提交。');
      return failed;
    } catch {
      if (store === this.store()) this.message.set('任务状态未能写回本机，请保留当前页面并刷新核对。');
      return null;
    }
  }

  private async saveCompleted(store: LocalMediaStore, task: MediaTask, result: MediaRelayResult): Promise<boolean> {
    try {
      await this.saveAndSettle(store, task, result.blob, result);
      return store === this.store();
    } catch (error) {
      if (store === this.store())
        this.fail(error instanceof Error ? error.message : '媒体结果已收到，但本机保存未完成。', task);
      return false;
    }
  }

  /**
   * 存进 `store`，向平台确认，最后才记成已保存：外层页面看到已保存就会删掉平台上的任务，没确认的会退回积分。
   * 中途换了本机副本就停下：令牌还在原来那份里，换回去会再取一次、接着确认。
   */
  private async saveAndSettle(
    store: LocalMediaStore,
    task: MediaTask,
    blob: Blob,
    settlement: MediaSettlement | null
  ): Promise<void> {
    await this.saveStoredResult(store, task, blob);
    if (!settlement) throw new Error('媒体结算上下文已丢失，请刷新继续原任务。');
    try {
      await settlement.confirm();
    } catch (error) {
      // 文件已经存好，平台上的任务却过期了：再也确认不了，没确认的积分平台会退回
      if (!(error instanceof ProviderFailure && error.status === 404)) throw error;
    }
    await store.markMediaSubmissionHandled(task.id);
    await this.recordSaved(store, task);
  }

  /** 记成已保存，再清掉令牌和转写用过的音频。 */
  private async recordSaved(store: LocalMediaStore, task: MediaTask): Promise<void> {
    if (store !== this.store()) return;
    const savedTask = { ...task, saved: true, updatedAt: new Date().toISOString() } as MediaTask;
    await this.writeTask(store, savedTask, this.tickets[task.id]);
    if (store !== this.store()) return;
    if (this.task()?.id === task.id) this.task.set(savedTask);
    await this.releaseTicket(store, task.id);
    await this.deleteInputIfHandled(savedTask.request);
    this.showSaved(savedTask);
  }

  /** 可能是另一个标签页处理完的，页面上还是它的话跟着改。 */
  private showConcluded(task: MediaTask): void {
    if (task.saved) this.showSaved(task);
    else if (this.task()?.id === task.id) this.task.set(task);
  }

  /** 页面上可能已经是下一个任务，或者结果已经收起来了，只改还是它的。 */
  private showSaved(task: MediaTask): void {
    if (this.task()?.id === task.id) this.task.set(task);
    if (this.problem()?.task?.id === task.id) this.problem.set(null);
    if (this.resultTask()?.id === task.id) this.saved.set(true);
    if (task.id === this.submitted()) this.delivered.set(task);
  }

  private async saveStoredResult(store: LocalMediaStore, task: MediaTask, blob: Blob): Promise<void> {
    const protocol = this.protocolTask(task);
    if (task.request.operation === 'speech-to-text') {
      await store.saveTranscript(validateAsrGenerationJobSummary(protocol));
      return;
    }
    if (task.request.operation === 'text-to-speech') {
      await store.saveMediaResult(validateAudioGenerationJobSummary(protocol), blob);
      return;
    }
    if (task.request.operation === 'text-to-music') {
      await store.saveMediaResult(validateMusicGenerationJobSummary(protocol), blob);
      return;
    }
    if (task.request.operation === 'text-to-video') {
      await store.saveMediaResult(validateVideoGenerationJobSummary(protocol), blob);
      return;
    }
    throw new Error('媒体任务 operation 无效。');
  }

  private relayAuthorization(owner?: string) {
    return this.appSessionRequired() ? relayAuthorization(this.client(), owner) : undefined;
  }
  /** 删掉平台上的任务。返回平台上有没有它，没问到是 null。 */
  private async removeTask(id: string): Promise<boolean | null> {
    const ticket = this.tickets[id];
    if (!ticket) return false;
    const authorize = this.relayAuthorization(this.taskOwners()[id]);
    return deleteRelayTask(id, ticket, this.lifetime.signal, authorize).catch(() => null);
  }

  /** 清掉平台上的任务，再清掉本机的令牌。已经去平台删过的带着 `removed`。 */
  private async releaseTicket(store: LocalMediaStore, id: string, removed?: boolean | null): Promise<void> {
    if (!this.tickets[id]) return;
    const answer = removed === undefined ? await this.removeTask(id) : removed;
    const cleared = answer !== null && (await this.dropTicket(store, id));
    if (store !== this.store()) return;
    if (!cleared) {
      this.message.set('媒体任务已结算，本机令牌清理未完成；刷新后会继续清理。');
      return;
    }
    delete this.tickets[id];
    // 页面上可能还是上一个任务没保存成的结果，它自己的结算要留着
    if (this.resultTask()?.id === id) this.settlement = null;
  }
  private async dropTicket(store: LocalMediaStore, id: string): Promise<boolean> {
    try {
      await changeRelayTickets(store, tickets =>
        Object.fromEntries(Object.entries(tickets).filter(([key]) => key !== id))
      );
      return true;
    } catch {
      return false;
    }
  }

  /** 换了本机副本就不写：原来那份已经锁上，令牌留在里面，换回去照样能续。 */
  private async writeTicket(store: LocalMediaStore, id: string, ticket: MediaRelayTicket): Promise<void> {
    if (store !== this.store()) return;
    this.tickets = { ...this.tickets, [id]: ticket };
    await changeRelayTickets(store, tickets => ({ ...tickets, [id]: ticket }));
  }

  private protocolTask(task: MediaTask): MediaSubmissionJob {
    const value = { ...task };
    delete value.channel;
    delete value.saved;
    delete value.acknowledged;
    return validateGenerationJobSummary(value) as MediaSubmissionJob;
  }

  private async writeTask(
    store: LocalMediaStore,
    task: MediaTask,
    ticket?: RelayTicket,
    submitter?: string
  ): Promise<void> {
    const valid = this.protocolTask(task);
    const [key, known] =
      this.appSessionRequired() ? [relayOwnersKey, this.taskOwners] : [relaySubmittersKey, this.taskSubmitters];
    const row = await store.preference('tasks-v1');
    const relay = await store.preference('relay-tasks-v1');
    const tickets = relayTickets(relay?.payload ?? null);
    const submitters = submitter ? await store.preference(key) : null;
    const existing = row ? (JSON.parse(row.payload) as unknown[]) : [];
    const all = [
      {
        ...valid,
        channel: 'platform',
        ...(task.saved === undefined ? {} : { saved: task.saved }),
        ...(task.acknowledged === undefined ? {} : { acknowledged: task.acknowledged })
      },
      ...existing.filter(value => {
        if (!value || typeof value !== 'object') return true;
        return (value as Record<string, unknown>)['id'] !== task.id;
      })
    ];
    const next = trimJournal(all, tickets);
    await store.savePreferences(
      [
        { key: 'tasks-v1', payload: JSON.stringify(next), revision: row?.revision ?? null },
        ...(ticket ?
          [
            {
              key: 'relay-tasks-v1',
              payload: JSON.stringify({ ...tickets, [task.id]: ticket }),
              revision: relay?.revision ?? null
            }
          ]
        : []),
        ...(submitter ? [relayOwnerChange(submitters, tickets, task.id, submitter, key)] : [])
      ],
      true
    );
    if (store !== this.store()) return;
    if (ticket) this.tickets = { ...this.tickets, [task.id]: ticket };
    if (submitter) known.update(saved => ({ ...saved, [task.id]: submitter }));
  }

  private decodeTask(payload: string): MediaTask | null {
    const value = JSON.parse(payload) as Record<string, unknown>;
    const { saved, acknowledged, ...raw } = value;
    delete raw['channel'];
    const task = validateGenerationJobSummary(raw);
    if (task.request.kind === 'image') return null;
    return {
      ...task,
      channel: 'platform',
      ...(typeof saved === 'boolean' ? { saved } : {}),
      ...(typeof acknowledged === 'boolean' ? { acknowledged } : {})
    } as MediaTask;
  }

  private pendingTask(id: string, request: MediaRequest, now: string): MediaTask {
    return {
      id,
      request,
      status: 'processing',
      createdAt: now,
      updatedAt: now,
      delivery: { status: 'pending', expiresAt: null, acknowledgedAt: null },
      failure: null,
      result: null,
      channel: 'platform'
    } as MediaTask;
  }

  /** 又提交了和 `task` 一样的内容，要不要拦下；拦下时说明原因，结果还没存好的接着取。 */
  private repeated(task: MediaTask): boolean {
    if (task.status === 'needs_review' && !task.acknowledged && this.foreign(task)) this.fail(duplicateSubmission);
    else if (task.status === 'needs_review')
      this.fail(
        task.acknowledged ?
          '同样的内容上次没有确认到结果，已经记录核查。要重新生成，请改一下内容再提交。'
        : '同样的内容已经提交过，还不知道有没有结果，请先核对原来的任务。',
        // 要核对的才带着任务，换到别的页还能找到它
        task.acknowledged ? undefined : task
      );
    else if (task.saved) this.fail('同样的内容已经生成并保存到本机。要再生成一次，请改一下内容或选项。');
    else if (!this.retrievable(task, this.tickets[task.id])) return false;
    else {
      this.problem.set(null);
      this.continueTask();
    }
    return true;
  }

  /** 现在填的内容和这个任务完全一样。填得不对时不算，原因由提交那一步说。 */
  private requested(task: MediaTask, capability: MediaCapability): boolean {
    try {
      return JSON.stringify(task.request) === JSON.stringify(this.buildRequest(capability));
    } catch {
      return false;
    }
  }

  private buildRequest(capability: MediaCapability): MediaRequest {
    const base = {
      providerInstanceId: capability.providerInstanceId,
      providerRevision: capability.providerRevision,
      modelId: capability.modelId
    };
    const operation = capability.operation;
    if (operation === 'speech-to-text') {
      const input = this.inputReference();
      if (!input) throw new Error('请先上传 WAV 音频。');
      return validateAsrJobRequest({
        kind: 'audio',
        operation,
        ...base,
        language: this.language() || null,
        input
      });
    }
    if (operation === 'text-to-speech')
      return validateAudioJobRequest({
        kind: 'audio',
        operation,
        ...base,
        language: this.language(),
        voiceId: this.voiceId(),
        speed: this.speed(),
        text: this.text().trim()
      });
    if (operation === 'text-to-music')
      return validateMusicJobRequest({
        kind: 'audio',
        operation,
        ...base,
        prompt: this.text().trim(),
        parameters: { durationSeconds: this.musicDuration(), instrumental: this.musicInstrumental() }
      });
    return validateVideoJobRequest({
      kind: 'video',
      operation,
      ...base,
      prompt: this.text().trim(),
      parameters: {
        ratio: this.videoRatio(),
        durationSeconds: this.videoDuration(),
        resolution: this.videoResolution()
      }
    });
  }

  private async readCapabilities() {
    const response = await fetch(apiEndpoint('/api/media/capabilities'), {
      cache: 'no-store',
      credentials: 'omit',
      redirect: 'error',
      signal: this.lifetime.signal
    });
    if (!response.ok) throw new Error();
    return validateMediaCapabilityCatalog(await response.json());
  }

  /**
   * 提交被拒以后核对这项能力是不是换过：管理员改了它或者换了密钥，修订号就会变，页面还拿着旧的。换过就用上最新的，
   * 填好的内容不动，选着的选项最新的里没有才换。
   *
   * @returns 换掉了哪几个选项；能力没换过是 `null`，目录读不到也算没换过，照原来的原因提示
   */
  private async adoptUpdatedCapability(used: MediaCapability): Promise<string[] | null> {
    const catalog = await this.readCapabilities().catch(() => null);
    const latest = catalog?.capabilities.find(
      item =>
        item.providerInstanceId === used.providerInstanceId &&
        item.modelId === used.modelId &&
        item.operation === used.operation
    );
    if (!latest || latest.providerRevision === used.providerRevision) return null;
    this.capabilities.set(catalog);
    // 等回应时可能已经换到别的页面，选项要对着眼前这一页的能力看
    const current = this.selectedCapability();
    return current?.operation === used.operation ? this.replaceMissingChoices(current) : [];
  }

  /** 选着的、但这项能力已经没有的选项换成第一个可选的，转写的语言换回自动识别。返回每一处换成了什么。 */
  private replaceMissingChoices(capability: MediaCapability): string[] {
    const replaced: string[] = [];
    const keep = <T>(name: string, choice: WritableSignal<T>, offered: readonly T[], label: (value: T) => string) => {
      if (offered.includes(choice())) return;
      choice.set(offered[0]);
      replaced.push(`${name}改成了「${label(offered[0])}」`);
    };
    const seconds = (value: number) => `${value} 秒`;
    if (capability.operation === 'speech-to-text')
      keep('语言', this.language, ['', ...capability.parameters.languages], value => value || '自动识别');
    if (capability.operation === 'text-to-speech') {
      const { languages, voices, speeds } = capability.parameters;
      const voiceLabel = (id: string) => voices.find(voice => voice.id === id)!.label;
      keep('语言', this.language, languages, String);
      keep(
        '声音',
        this.voiceId,
        voices.map(({ id }) => id),
        voiceLabel
      );
      keep('语速', this.speed, speeds, value => `${value}x`);
    }
    if (capability.operation === 'text-to-music') {
      keep('时长', this.musicDuration, capability.parameters.durationsSeconds, seconds);
      keep('人声', this.musicInstrumental, capability.parameters.instrumental, value =>
        value ? '纯音乐' : '包含人声'
      );
    }
    if (capability.operation === 'text-to-video') {
      keep('画幅', this.videoRatio, capability.parameters.ratios, String);
      keep('时长', this.videoDuration, capability.parameters.durationsSeconds, seconds);
      keep('分辨率', this.videoResolution, capability.parameters.resolutions, String);
    }
    return replaced;
  }

  private resetOperationDefaults(capability: MediaCapability | null): void {
    if (!capability) return;
    if (capability.operation === 'speech-to-text') this.language.set('');
    if (capability.operation === 'text-to-speech') {
      this.language.set(capability.parameters.languages[0] ?? '');
      this.voiceId.set(capability.parameters.voices[0]?.id ?? '');
      this.speed.set(capability.parameters.speeds[0] ?? 1);
    }
    if (capability.operation === 'text-to-music') {
      this.musicDuration.set(capability.parameters.durationsSeconds[0] ?? 5);
      this.musicInstrumental.set(capability.parameters.instrumental[0] ?? true);
    }
    if (capability.operation === 'text-to-video') {
      this.videoRatio.set(capability.parameters.ratios[0] ?? '16:9');
      this.videoDuration.set(capability.parameters.durationsSeconds[0] ?? 5);
      this.videoResolution.set(capability.parameters.resolutions[0] ?? '768P');
    }
  }

  private async wavDurationMs(file: File): Promise<number> {
    const bytes = new Uint8Array(await file.arrayBuffer());
    if (bytes.byteLength < 46) throw new Error('WAV 文件过短，请重新导出完整的 PCM WAV 音频。');
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const text = (offset: number, length: number) => new TextDecoder().decode(bytes.subarray(offset, offset + length));
    if (text(0, 4) !== 'RIFF' || text(8, 4) !== 'WAVE')
      throw new Error('无法识别 WAV 文件，请将音频导出为 PCM WAV 后上传。');
    if (view.getUint32(4, true) !== bytes.length - 8) throw new Error('WAV 文件长度不完整，请重新导出 PCM WAV。');
    let sampleRate = 0;
    let channels = 0;
    let bits = 0;
    let dataBytes = 0;
    for (let offset = 12; offset < bytes.length;) {
      if (offset + 8 > bytes.length) throw new Error('WAV 数据块不完整，请重新导出完整的 PCM WAV 音频。');
      const size = view.getUint32(offset + 4, true);
      const next = offset + 8 + size + (size % 2);
      if (next > bytes.length) throw new Error('WAV 数据块不完整，请重新导出完整的 PCM WAV 音频。');
      const type = text(offset, 4);
      if (type === 'fmt ' && size >= 16) {
        if (view.getUint16(offset + 8, true) !== 1) throw new Error('请将音频编码为 PCM WAV 后重新上传。');
        channels = view.getUint16(offset + 10, true);
        sampleRate = view.getUint32(offset + 12, true);
        bits = view.getUint16(offset + 22, true);
      }
      if (type === 'data') dataBytes = size;
      offset = next;
    }
    if (!sampleRate || ![1, 2].includes(channels) || ![8, 16, 24, 32].includes(bits) || !dataBytes)
      throw new Error('WAV 音频格式不受支持，请重新导出单声道或双声道的 PCM WAV。');
    const durationMs = Math.round((dataBytes / ((sampleRate * channels * bits) / 8)) * 1000);
    if (!Number.isSafeInteger(durationMs) || durationMs <= 0)
      throw new Error('无法读取 WAV 时长，请重新导出含音频数据的 PCM WAV。');
    return durationMs;
  }

  private setResult(task: MediaTask, received: MediaRelayResult): void {
    const { manifest: value, blob } = received;
    this.revokeResultUrls();
    this.result.set(value);
    this.resultTask.set(task);
    this.saved.set(false);
    this.resultBlob = blob;
    this.settlement = received;
    if (isAudioResult(value) || isVideoResult(value)) {
      this.ownedResultUrl = URL.createObjectURL(blob);
      this.ownedDownloadUrl = this.ownedResultUrl;
    } else if (isTranscriptResult(value)) {
      this.ownedDownloadUrl = URL.createObjectURL(transcriptDownload(value));
    }
    this.resultUrl.set(this.ownedResultUrl);
    this.downloadUrl.set(this.ownedDownloadUrl);
  }

  /** 换了一份本机副本：上一份里的任务、结果和上传的音频都不带过来。 */
  private leaveWorkspace(): void {
    this.copyLifetime.abort();
    this.copyLifetime = new AbortController();
    this.clearResult();
    this.task.set(null);
    this.submitted.set('');
    this.delivered.set(null);
    this.problem.set(null);
    this.message.set('');
    this.inputReference.set(null);
    this.inputName.set('');
    this.inputMessage.set('');
  }

  private clearResult(): void {
    this.revokeResultUrls();
    this.result.set(null);
    this.resultTask.set(null);
    this.resultBlob = null;
    this.settlement = null;
    this.saved.set(false);
    this.copied.set(false);
  }

  private revokeResultUrls(): void {
    if (this.ownedResultUrl) URL.revokeObjectURL(this.ownedResultUrl);
    if (this.ownedDownloadUrl && this.ownedDownloadUrl !== this.ownedResultUrl)
      URL.revokeObjectURL(this.ownedDownloadUrl);
    this.ownedResultUrl = null;
    this.ownedDownloadUrl = null;
    this.resultUrl.set(null);
    this.downloadUrl.set(null);
  }

  private async deleteInputIfHandled(request: MediaRequest): Promise<void> {
    if (request.operation !== 'speech-to-text') return;
    const reference = request.input;
    try {
      const access = await this.client().authorization();
      const response = await fetch(apiEndpoint(`/api/media/inputs/${reference.id}`), {
        method: 'DELETE',
        cache: 'no-store',
        credentials: 'omit',
        redirect: 'error',
        headers: { authorization: `Bearer ${access.session.access_token}` },
        signal: this.lifetime.signal
      });
      if (!response.ok && response.status !== 404) {
        this.message.set('ASR 输入已完成任务，但临时输入清理失败，请重试。');
        return;
      }
      this.forgetInput(reference.id);
    } catch {
      this.message.set('ASR 输入已完成任务，但临时输入清理未确认。');
    }
  }

  /** 平台上已经没有这份音频了。页面上放着的可能是后来新上传的，那份不动。 */
  private forgetInput(id: string, message = ''): void {
    if (this.inputReference()?.id !== id) return;
    this.inputReference.set(null);
    this.inputName.set('');
    this.inputMessage.set(message);
  }
}
