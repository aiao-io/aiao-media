import type {
  AudioGenerationJobSummary,
  AudioInputReference,
  AudioResultMetadata,
  CreditAccount,
  MediaCapability,
  MediaCapabilityCatalog,
  TranscriptResult,
  VideoGenerationJobSummary,
  VideoResultMetadata
} from '@aiao-media/api-contracts';
import {
  validateAsrJobRequest,
  validateAudioInputReference,
  validateAudioJobRequest,
  validateMusicJobRequest,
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
  output,
  signal,
  untracked,
  WritableSignal
} from '@angular/core';
import { FormsModule } from '@angular/forms';
import type { LocalMediaStore } from '../../local-data';
import { transcriptDownload } from '../../local-data';
import { duplicateSubmission } from '../../local-data/media-submissions';
import { apiEndpoint, confirmAction, interceptDownload } from '../../platform/local-backend';
import type { ProductClient } from '../product-client';
import { foreignTaskMessage, type MediaRelayResult } from '../relay-task-client';
import { reviewRefusal, type SignInState } from '../task-review';
import { readMediaCapabilities } from './media-capabilities';
import {
  concluded,
  MediaTaskRunner,
  type MediaRequest,
  type MediaSettlement,
  type MediaTask
} from './media-task-runner';

export type MediaOperation = MediaCapability['operation'];
type MediaResult = AudioGenerationJobSummary['result'] | VideoResultMetadata | TranscriptResult;
/** 页面上的错误。`task` 是它说的那个任务，没有就是说这次操作；`operation` 是它属于哪一页。 */
interface Problem {
  readonly text: string;
  readonly operation: MediaOperation;
  readonly task: MediaTask | null;
}
/** 上传的音频平台只留这么久，和 `apps/api/src/media-input-api.ts` 一致。 */
const inputLifetime = 10 * 60 * 1000;
const operationLabels: Record<MediaOperation, string> = {
  'text-to-speech': 'TTS 配音',
  'speech-to-text': 'ASR 转写',
  'text-to-music': '生成音乐',
  'text-to-video': '生成视频'
};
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
  /** 忙的时候账号核对完了，忙完再看有没有等它的任务。 */
  private continueLater = false;
  /** 忙的时候换到了另一个媒体页，忙完读那一页的任务。 */
  private pageChanged = false;
  private generation = 0;
  private readonly lifetime = new AbortController();
  private readonly tasks = new MediaTaskRunner({
    signal: this.lifetime.signal,
    client: () => this.client(),
    appSessionRequired: () => this.appSessionRequired(),
    account: () => this.relayAccount(),
    current: store => store === this.store(),
    changed: task => this.task.set(task),
    // 页面上还有没存好的结果就不换掉，除非取到的是刚提交的那个：提交时问过用户了
    received: (task, result) => {
      const unsaved = this.unsavedTask();
      if (!unsaved || [unsaved.id, this.submitted()].includes(task.id)) this.setResult(task, result);
    },
    settled: (id, task) => {
      if (this.task()?.id === id) this.task.set(task);
    },
    saved: task => this.showSaved(task),
    failed: (text, task) => this.fail(text, task),
    notice: text => this.message.set(text),
    // 页面上可能还是上一个任务没保存成的结果，它自己的结算要留着
    released: id => {
      if (this.resultTask()?.id === id) this.settlement = null;
    },
    inputUsed: id => this.forgetInput(id, '上传的音频已经用掉，请重新上传后再提交。'),
    releaseInput: request => this.deleteInputIfHandled(request)
  });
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
    return task?.status === 'needs_review' && this.tasks.foreign(task) ? task : null;
  });

  readonly client = input.required<ProductClient>();
  readonly appSessionRequired = input(false);
  readonly store = input<LocalMediaStore | null>(null);
  readonly authReady = input(false);
  /** 正在核对该用哪一份副本：可以接着写，先不能提交，不然任务会留在换走的那份里。 */
  readonly paused = input(false);
  /** 要用户先换本机工作区才能提交时的说明；只是在核对时是空的。 */
  readonly switchReason = input('');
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
  /** 外层上次读到的目录里没有这一项：这次还没有读完时先不显示表单，免得闪一下又收起来。 */
  readonly knownClosed = input(false);
  /** 每次读到最新的目录。 */
  readonly catalogRead = output<MediaCapabilityCatalog>();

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
  readonly downloadError = signal('');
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
    if (!problem || (problem.task?.status === 'needs_review' && this.tasks.foreign(problem.task))) return '';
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
  /** 平台没有开放这一项。目录读不到时不知道有没有，不算。 */
  readonly closed = computed(() =>
    this.capabilities() ? !this.selectedCapability() : this.capabilityBusy() && this.knownClosed()
  );
  /** 没有开放也要显示的：以前提交的任务和它的结果，还有要处理的问题。 */
  readonly occupied = computed(
    () => this.busy() || !!(this.pageTask() || this.result() || this.error() || this.message())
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
    return this.tasks.foreign(task) ? null : task;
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
    return !!task && this.tasks.foreign(task);
  });
  /** 任务还不能继续、还不能核对的原因。 */
  readonly taskNotice = computed(() => {
    const task = this.pageTask();
    if (!task || task.saved || task.acknowledged || task.status === 'failed') return '';
    if (task.status === 'needs_review') return this.refusal(task);
    if (this.resultReady()) return '';
    if (this.foreignTask()) return foreignTaskMessage;
    return this.tasks.taskAccess(task.id) === 'waiting' ?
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
      const catalog = await readMediaCapabilities(this.lifetime.signal);
      this.capabilities.set(catalog);
      this.catalogRead.emit(catalog);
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
      this.fail(this.uploadPaused(), 'speech-to-text');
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
      if (this.paused()) throw new Error(this.uploadPaused());
      const response = await this.client().send(apiEndpoint('/api/media/inputs'), {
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
      this.fail(this.submitPaused());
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
      if (this.paused()) throw new Error(this.submitPaused());
      const submission = await store.createMediaSubmission(request);
      submitted = submission.idempotencyKey;
      this.submitted.set(submitted);
      this.delivered.set(null);
      const refused = await this.tasks.exclusively(submitted, signal, () =>
        this.tasks.generate(store, request, submission, access, signal)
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
      await this.tasks.exclusively(task.id, this.copyLifetime.signal, async () => {
        const stored = await this.tasks.readTasks(store);
        const saved = stored.tasks.find(item => item.id === task.id && item.saved);
        if (!saved) return this.tasks.saveAndSettle(store, task, blob, settlement);
        // 另一个标签页已经存好、确认过了
        this.tasks.tickets = stored.tickets;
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
      const acknowledged = await this.tasks.markReviewed(store, task);
      if (store !== this.store()) return;
      if (this.task()?.id === task.id) this.task.set(acknowledged);
      if (this.problem()?.task?.id === task.id) this.problem.set(null);
      await this.tasks.releaseTicket(store, task.id);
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

  /** 浏览器照常走链接；安装版没有下载，改用系统的保存对话框。 */
  async downloadResult(event: Event, url: string): Promise<void> {
    const blob = this.transcriptDownload() ?? this.resultBlob;
    this.downloadError.set('');
    try {
      await interceptDownload(event, url, this.downloadName(), async () => {
        if (!blob) throw new Error('结果暂不可读。');
        return blob;
      });
    } catch (error) {
      const reason = error instanceof Error ? `原因：${error.message}` : '';
      this.downloadError.set(`文件保存未完成，请重试；结果保留。${reason}`);
    }
  }

  transcriptDownload(): Blob | null {
    const result = this.result();
    return isTranscriptResult(result) ? transcriptDownload(result) : null;
  }

  /** 现在不能提交的原因。要先换过去的写在按钮旁边：这里的话会留着，以后不用换了就不对。 */
  private submitPaused(): string {
    return this.switchReason() ? '没有提交，本次未扣积分。' : '正在核对本机工作区，请稍后再提交；本次未扣积分。';
  }

  /** 现在不能上传音频的原因。 */
  private uploadPaused(): string {
    return this.switchReason() ? '这段音频没有上传，请稍后再选一次。' : '正在核对本机工作区，请稍后再选择音频。';
  }

  private fail(text: string, about: MediaTask | MediaOperation = this.operation()): void {
    const task = typeof about === 'string' ? null : about;
    this.problem.set({ text, operation: task?.request.operation ?? (about as MediaOperation), task });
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
      const stored = await this.tasks.readTasks(store);
      if (generation !== this.generation || store !== this.store()) return;
      this.tasks.adopt(stored);
      const { tasks, tickets } = stored;
      if (!continuing) this.postponed.clear();
      const settled = tasks.filter(concluded);
      await this.tasks.closeSubmissions(store, settled);
      if (generation !== this.generation || store !== this.store()) return;
      for (const item of settled) this.showConcluded(item);
      const unsaved = this.unsavedTask();
      const kept = unsaved?.request.operation === this.operation() ? unsaved : null;
      const unfinished = tasks
        .filter(
          item =>
            item.request.operation === this.operation() &&
            item.id !== unsaved?.id &&
            (item.status === 'needs_review' || this.tasks.retrievable(item, tickets[item.id]))
        )
        .sort((left, right) => this.precedence(left) - this.precedence(right));
      const current =
        resumable || kept ?
          unfinished.find(
            item =>
              item.status !== 'needs_review' &&
              this.tasks.taskAccess(item.id) === 'ready' &&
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

  /**
   * 先处理哪个，小的在前：已经有结果的、还在生成的、以前没取成的、等人核对的、核对过的。
   * 别的账号的任务不能挡住自己的。
   */
  private precedence(task: MediaTask): number {
    if (this.tasks.foreign(task)) return 6;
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
    if (unsaved && this.tasks.taskAccess(unsaved.id) === 'ready') {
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
    const stored = store && (await this.tasks.readTasks(store).catch(() => null));
    // 读的时候可能换了副本、换了页，或者又提交了一个；读不出来就留着原来的说明
    if (!stored || store !== this.store() || this.pageTask() !== shown) return;
    const { tasks, owners, submitters } = stored;
    // 另一个标签页可能又记下了任务；只看任务、不看是谁的，会当成没记下账号的旧任务
    this.tasks.owners.set(owners);
    this.tasks.submitters.set(submitters);
    const own = tasks.find(
      item =>
        item.request.operation === this.operation() &&
        item.status === 'needs_review' &&
        !item.acknowledged &&
        !this.tasks.foreign(item)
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
    const done = closed || (shown && this.saved() && !this.tasks.tickets[settled]);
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

  /** 不能记录核查这个任务的原因，能记录时是空的。 */
  private refusal(task: MediaTask): string {
    return reviewRefusal('记录核查', this.tasks.submitter(task.id), this.relayAccount(), this.signInState());
  }

  private async resume(task: MediaTask, generation: number, continuing: boolean): Promise<void> {
    const { id } = task;
    const store = this.store();
    if (!store || generation !== this.generation || this.tasks.taskAccess(id) !== 'ready') return;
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
      closed = await this.tasks.exclusively(id, signal, () => this.tasks.continueStored(store, id, signal));
    } catch (error) {
      if (signal.aborted || store !== this.store()) return;
      this.fail(error instanceof Error ? error.message : '原媒体任务续接失败，请刷新重试。', task);
    } finally {
      this.finish(id, { closed, unfinished: !closed && !signal.aborted });
    }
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

  /** 又提交了和 `task` 一样的内容，要不要拦下；拦下时说明原因，结果还没存好的接着取。 */
  private repeated(task: MediaTask): boolean {
    if (task.status === 'needs_review' && !task.acknowledged && this.tasks.foreign(task))
      this.fail(duplicateSubmission);
    else if (task.status === 'needs_review')
      this.fail(
        task.acknowledged ?
          '同样的内容上次没有确认到结果，已经记录核查。要重新生成，请改一下内容再提交。'
        : '同样的内容已经提交过，还不知道有没有结果，请先核对原来的任务。',
        // 要核对的才带着任务，换到别的页还能找到它
        task.acknowledged ? undefined : task
      );
    else if (task.saved) this.fail('同样的内容已经生成并保存到本机。要再生成一次，请改一下内容或选项。');
    else if (!this.tasks.retrievable(task, this.tasks.tickets[task.id])) return false;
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

  /**
   * 提交被拒以后核对这项能力是不是换过：管理员改了它或者换了密钥，修订号就会变，页面还拿着旧的。换过就用上最新的，
   * 填好的内容不动，选着的选项最新的里没有才换。
   *
   * @returns 换掉了哪几个选项；能力没换过是 `null`，目录读不到也算没换过，照原来的原因提示
   */
  private async adoptUpdatedCapability(used: MediaCapability): Promise<string[] | null> {
    const catalog = await readMediaCapabilities(this.lifetime.signal).catch(() => null);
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
    this.downloadError.set('');
  }

  private async deleteInputIfHandled(request: MediaRequest): Promise<void> {
    if (request.operation !== 'speech-to-text') return;
    const reference = request.input;
    try {
      const access = await this.client().authorization();
      const response = await this.client().send(apiEndpoint(`/api/media/inputs/${reference.id}`), {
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
