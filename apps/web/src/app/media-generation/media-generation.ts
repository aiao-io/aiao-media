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
import type { MediaSubmissionJob } from '../../local-data/media-submissions';
import { apiEndpoint, confirmAction } from '../../platform/local-backend';
import { ProviderFailure } from '../local-provider';
import type { ProductClient } from '../product-client';
import {
  deleteRelayTask,
  foreignTaskMessage,
  MediaRelayTicket,
  relayAccess,
  relayAuthorization,
  RelayContinuationFailure,
  relayOwnerChange,
  relayOwners,
  relayOwnersKey,
  RelayTicket,
  relayTickets,
  runMediaRelayTask,
  type MediaRelayResult
} from '../relay-task-client';
import { trimJournal } from '../task-journal';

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
  private tickets: Record<string, RelayTicket> = {};
  private readonly taskOwners = signal<Record<string, string>>({});
  /** 忙的时候账号核对完了，忙完再看有没有等它的任务。 */
  private continueLater = false;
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

  readonly client = input.required<ProductClient>();
  readonly appSessionRequired = input(false);
  readonly store = input<LocalMediaStore | null>(null);
  readonly authReady = input(false);
  /** 已经核对完、可以继续任务的账号；联合部署才需要。 */
  readonly relayAccount = input<string | null>(null);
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
  readonly busy = signal(false);
  readonly error = signal('');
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
    if (!capability || !this.authReady() || !this.store() || this.busy()) return false;
    if (this.operation() === 'speech-to-text') return !this.inputBusy() && this.inputReference() !== null;
    const maxLength = this.textMaxLength();
    return maxLength !== null && this.text().trim().length > 0 && this.text().trim().length <= maxLength;
  });
  /** 是另一个账号提交的任务。 */
  readonly foreignTask = computed(() => {
    const task = this.task();
    return !!task && this.taskAccess(task.id) === 'foreign';
  });
  /** 任务还不能继续的原因。 */
  readonly taskNotice = computed(() => {
    const task = this.task();
    if (!task || this.resultReady() || task.saved || task.acknowledged || task.status === 'failed') return '';
    if (this.foreignTask()) return foreignTaskMessage;
    return task.status !== 'needs_review' && this.taskAccess(task.id) === 'waiting' ?
        this.accountNotice() || '登录并通过验证后，会接着取回这个任务的结果。'
      : '';
  });
  readonly statusLabel = computed(() => {
    const task = this.task();
    if (!task) return '等待输入';
    if (task.status === 'processing' || task.status === 'queued') return '正在生成';
    if (task.status === 'completed' && this.saved()) return '已保存到本机';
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
  readonly operationLabel = computed(
    () =>
      ({
        'text-to-speech': 'TTS 配音',
        'speech-to-text': 'ASR 转写',
        'text-to-music': '生成音乐',
        'text-to-video': '生成视频'
      })[this.operation()]
  );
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
    this.error.set('');
    this.message.set('');
    this.clearResult();
  }

  async selectFile(event: Event): Promise<void> {
    const input = event.target as HTMLInputElement;
    const file = input.files?.[0] ?? null;
    input.value = '';
    if (!file || this.inputBusy()) return;
    this.inputBusy.set(true);
    this.inputMessage.set('');
    this.error.set('');
    try {
      const capability = this.capabilities()?.capabilities.find(item => item.operation === 'speech-to-text');
      if (!capability || capability.operation !== 'speech-to-text') throw new Error('ASR 能力目录不可用。');
      if (file.size > capability.input.maxBytes)
        throw new Error(`音频超过 ${capability.input.maxBytes} 字节限制，请剪短后重新上传。`);
      const durationMs = await this.wavDurationMs(file);
      if (durationMs > capability.input.maxDurationMs)
        throw new Error(`音频超过 ${capability.input.maxDurationMs / 1000} 秒限制，请剪短后重新上传。`);
      const access = await this.client().authorization();
      const response = await fetch(apiEndpoint('/api/media/inputs'), {
        method: 'POST',
        cache: 'no-store',
        credentials: 'omit',
        redirect: 'error',
        headers: { authorization: `Bearer ${access.session.access_token}`, 'content-type': 'audio/wav' },
        body: file,
        signal: this.lifetime.signal
      });
      if (!response.ok) throw new Error('音频上传失败，请检查格式后重试。');
      const reference = validateAudioInputReference(await response.json());
      this.inputReference.set(reference);
      this.inputName.set(file.name);
      this.inputMessage.set(`已上传 ${file.name}，${Math.round(reference.durationMs / 1000)} 秒`);
    } catch (error) {
      this.inputReference.set(null);
      this.inputName.set('');
      this.error.set(error instanceof Error ? error.message : '音频上传失败，请重试。');
    } finally {
      this.inputBusy.set(false);
    }
  }

  async submit(): Promise<void> {
    const store = this.store();
    const capability = this.selectedCapability();
    if (!store || !capability || !this.canSubmit() || this.submissionInFlight) return;
    const unsaved = this.result() && !this.saved() ? this.resultTask() : null;
    if (unsaved && this.requested(unsaved, capability)) {
      this.error.set('同样的内容已经有结果，只是还没有保存到本机，请点「重试保存到本机」。');
      return;
    }
    const previous = this.task();
    if (previous && this.requested(previous, capability) && this.repeated(previous)) return;
    if (
      unsaved &&
      !(await confirmAction(
        '上一次的结果还没有保存到本机，新的结果出来以后就会换掉它；从提交那次算起 24 小时内，重新打开这个页面还能取回。仍要提交新任务吗？'
      ))
    )
      return;
    if (!this.canSubmit() || this.submissionInFlight) return;
    this.submissionInFlight = true;
    this.busy.set(true);
    this.error.set('');
    this.message.set('');
    const { signal } = this.copyLifetime;
    let taskId = '';
    try {
      const access = await this.client().authorization();
      const balance = await this.client().credits();
      if (balance.account.available < capability.credits)
        throw new Error(`可用积分不足，本次需要 ${capability.credits} 积分。`);
      const request = this.buildRequest(capability);
      const submission = await store.createMediaSubmission(request);
      if (!submission.firstSentAt) await store.markMediaSubmissionSent(submission.key);
      taskId = submission.idempotencyKey;
      const now = new Date().toISOString();
      const task = this.pendingTask(taskId, request, now);
      const ticket: MediaRelayTicket = { token: createRelayTaskToken(), accepted: false, kind: 'media' };
      const owner = this.appSessionRequired() ? access.userId : undefined;
      await this.writeTask(store, task, ticket, owner);
      if (store !== this.store()) return;
      this.task.set(task);
      const result = await runMediaRelayTask({
        id: taskId,
        authorize: this.relayAuthorization(owner),
        ticket,
        request,
        accessToken: access.session.access_token,
        signal,
        accepted: async () => {
          ticket.accepted = true;
          await this.writeTicket(store, taskId, ticket);
        }
      });
      // 等结果时换了本机副本：任务和令牌还在原来那份里，换回去再接着取
      if (store !== this.store()) return;
      const completed = {
        ...task,
        status: 'completed' as const,
        updatedAt: new Date().toISOString(),
        delivery: { status: 'available' as const, expiresAt: null, acknowledgedAt: null },
        failure: null,
        result: result.manifest,
        ...(result.providerRequestId ? { providerRequestId: result.providerRequestId } : {})
      } as MediaTask;
      await store.confirmMediaSubmission(submission.key, this.protocolTask(completed));
      await this.writeTask(store, completed, ticket);
      if (store !== this.store()) return;
      this.task.set(completed);
      this.setResult(completed, result);
      await this.saveCompleted(store, completed, result);
    } catch (error) {
      if (signal.aborted || store !== this.store()) return;
      if (error instanceof RelayContinuationFailure) {
        this.error.set(error.message);
        return;
      }
      const refused = error instanceof ProviderFailure && error.rejected;
      const current = this.task();
      if (current?.id === taskId) await this.recordFailure(store, current, refused);
      if (store !== this.store()) return;
      const replaced = refused ? await this.adoptUpdatedCapability(capability) : null;
      if (store !== this.store()) return;
      if (replaced?.length)
        this.error.set(
          `这项能力刚刚更新过，已经换成最新的。原来选的没有了，${replaced.join('、')}，请核对后再提交；本次未扣积分。`
        );
      else if (replaced) this.error.set('这项能力刚刚更新过，已经换成最新的，请再提交一次；本次未扣积分。');
      else this.error.set(error instanceof Error ? error.message : '媒体任务失败，请核对任务状态。');
    } finally {
      this.submissionInFlight = false;
      this.finish();
    }
  }

  async retrySave(): Promise<void> {
    const store = this.store();
    const task = this.resultTask();
    if (!store || !task || !this.result()) return;
    const blob = this.resultBlob;
    if (!blob) return;
    this.busy.set(true);
    this.error.set('');
    try {
      await this.saveAndSettle(store, task, blob);
    } catch (error) {
      if (store === this.store())
        this.error.set(error instanceof Error ? error.message : '本机保存失败，请释放空间后重试。');
    } finally {
      this.finish(task.id);
    }
  }

  async acknowledge(): Promise<void> {
    const store = this.store();
    const task = this.task();
    if (!store || !task || task.status !== 'needs_review' || task.acknowledged || this.foreignTask()) return;
    try {
      const acknowledged = { ...task, acknowledged: true, updatedAt: new Date().toISOString() } as MediaTask;
      await this.writeTask(store, acknowledged, this.tickets[task.id]);
      await store.markMediaSubmissionHandled(task.id);
      if (store !== this.store()) return;
      this.task.set(acknowledged);
      await this.releaseTicket(store, task.id);
      if (store === this.store()) this.message.set('已记录待核查结果，不会自动重新生成。');
    } catch {
      if (store === this.store()) this.error.set('核对记录保存失败，请重试。');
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
      this.error.set('复制失败，请手动选择文本。');
    }
  }

  transcriptDownload(): Blob | null {
    const result = this.result();
    return isTranscriptResult(result) ? transcriptDownload(result) : null;
  }

  /** `resumable` 只找现在就能接着取的，没有就不换页面上的任务。 */
  private async loadWorkspace(store: LocalMediaStore, generation: number, resumable = false): Promise<void> {
    try {
      const rows = await store.collection('tasks');
      const relay = await store.preference('relay-tasks-v1');
      const owners = await store.preference(relayOwnersKey);
      if (generation !== this.generation || store !== this.store()) return;
      this.tickets = relayTickets(relay?.payload ?? null);
      this.taskOwners.set(relayOwners(owners?.payload ?? null));
      const tasks = rows.map(row => this.decodeTask(row.payload)).filter((task): task is MediaTask => task !== null);
      const unfinished = tasks
        .filter(
          item =>
            item.request.operation === this.operation() &&
            (item.status === 'needs_review' ||
              (mediaTicket(this.tickets[item.id]) && (item.status === 'processing' || item.status === 'completed')))
        )
        .sort((left, right) => this.precedence(left) - this.precedence(right));
      const current =
        resumable ?
          unfinished.find(item => item.status !== 'needs_review' && this.taskAccess(item.id) === 'ready')
        : unfinished[0];
      if (!current) return;
      this.task.set(current);
      if (current.status === 'needs_review') return;
      const ticket = this.tickets[current.id];
      if (mediaTicket(ticket)) void this.resume(current, ticket, generation);
    } catch (error) {
      if (generation === this.generation)
        this.message.set(error instanceof Error ? error.message : '媒体任务读取失败，请刷新重试。');
    }
  }

  /** 先处理哪个，小的在前：已经有结果的、还在生成的、等人核对的、核对过的。别的账号的任务不能挡住自己的。 */
  private precedence(task: MediaTask): number {
    if (this.taskAccess(task.id) === 'foreign') return 4;
    if (task.status === 'needs_review') return task.acknowledged ? 3 : 2;
    return task.status === 'completed' ? 0 : 1;
  }

  /** 换到了另一个媒体页：读那一页自己没取完的任务，手上有别的就等它结束。 */
  private openOperation(): void {
    const store = this.store();
    if (this.busy()) this.continueLater = true;
    else if (store && this.openedWorkspace) void this.loadWorkspace(store, this.generation);
  }

  private continueTask(): void {
    if (this.busy()) {
      this.continueLater = true;
      return;
    }
    const store = this.store();
    // 任务还没读出来时不用管，读的时候会自己看账号；它的结果已经在页面上就不再取
    if (store && this.task() && !this.resultReady()) void this.loadWorkspace(store, this.generation);
  }

  /** `settled` 是刚处理的任务：存好了，令牌也清掉了，就接着取下一个没取完的。 */
  private finish(settled = ''): void {
    this.busy.set(false);
    const later = this.continueLater;
    this.continueLater = false;
    const store = this.store();
    if (store && settled && this.saved() && this.resultTask()?.id === settled && !this.tickets[settled])
      void this.loadWorkspace(store, this.generation, true);
    else if (later) this.continueTask();
  }

  private taskAccess(id: string) {
    return relayAccess(this.taskOwners()[id], this.appSessionRequired(), this.relayAccount());
  }

  private async resume(task: MediaTask, ticket: MediaRelayTicket, generation: number): Promise<void> {
    const store = this.store();
    if (!store || generation !== this.generation || this.taskAccess(task.id) !== 'ready') return;
    if (this.busy()) {
      this.continueLater = true;
      return;
    }
    this.busy.set(true);
    if (this.appSessionRequired()) this.error.set('');
    const { signal } = this.copyLifetime;
    try {
      const result = await runMediaRelayTask({
        id: task.id,
        authorize: this.relayAuthorization(this.taskOwners()[task.id]),
        ticket,
        request: null,
        signal,
        accepted: async () => {
          ticket.accepted = true;
          await this.writeTicket(store, task.id, ticket);
        }
      });
      if (store !== this.store()) return;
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
      if (store !== this.store()) return;
      this.task.set(completed);
      this.setResult(completed, result);
      await this.saveCompleted(store, completed, result);
    } catch (error) {
      if (signal.aborted || store !== this.store()) return;
      if (error instanceof ProviderFailure && !(error instanceof RelayContinuationFailure))
        await this.recordFailure(store, task, error.rejected);
      if (store !== this.store()) return;
      this.error.set(error instanceof Error ? error.message : '原媒体任务续接失败，请刷新重试。');
    } finally {
      this.finish(task.id);
    }
  }

  /** 平台没给出结果时记下来：明确拒绝的算失败，同样的内容可以再提交；说不准的等人核对。 */
  private async recordFailure(store: LocalMediaStore, task: MediaTask, rejected: boolean): Promise<void> {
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
    try {
      const submission = (await store.mediaSubmissions()).find(item => item.idempotencyKey === task.id);
      if (submission) await store.confirmMediaSubmission(submission.key, this.protocolTask(failed));
      await this.writeTask(store, failed, this.tickets[task.id]);
      if (store === this.store()) this.task.set(failed);
      if (!rejected) return;
      if (submission) await store.markMediaSubmissionHandled(task.id);
      await this.releaseTicket(store, task.id);
    } catch {
      if (store === this.store()) this.message.set('任务状态未能写回本机，请保留当前页面并刷新核对。');
    }
  }

  private async saveCompleted(store: LocalMediaStore, task: MediaTask, result: MediaRelayResult): Promise<void> {
    try {
      await this.saveAndSettle(store, task, result.blob);
    } catch (error) {
      if (store === this.store())
        this.error.set(error instanceof Error ? error.message : '媒体结果已收到，但本机保存未完成。');
    }
  }

  /**
   * 存进 `store`，向平台确认，最后才记成已保存：外层页面看到已保存就会删掉平台上的任务，没确认的会退回积分。
   * 中途换了本机副本就停下：令牌还在原来那份里，换回去会再取一次、接着确认。
   */
  private async saveAndSettle(store: LocalMediaStore, task: MediaTask, blob: Blob): Promise<void> {
    const settlement = this.settlement;
    await this.saveStoredResult(store, task, blob);
    if (!settlement) throw new Error('媒体结算上下文已丢失，请刷新继续原任务。');
    await this.confirmAndHandle(store, task, settlement);
    if (store !== this.store()) return;
    const savedTask = { ...task, saved: true, updatedAt: new Date().toISOString() } as MediaTask;
    await this.writeTask(store, savedTask, this.tickets[task.id]);
    if (store !== this.store()) return;
    // 页面上可能已经是下一个任务，或者结果已经收起来了
    if (this.task()?.id === task.id) this.task.set(savedTask);
    await this.releaseTicket(store, task.id);
    await this.deleteInputIfHandled(savedTask.request);
    if (this.resultTask()?.id === task.id) this.saved.set(true);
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

  private async confirmAndHandle(store: LocalMediaStore, task: MediaTask, settlement: MediaSettlement): Promise<void> {
    await settlement.confirm();
    await store.markMediaSubmissionHandled(task.id);
  }

  private relayAuthorization(owner?: string) {
    return this.appSessionRequired() ? relayAuthorization(this.client(), owner) : undefined;
  }
  private async releaseTicket(store: LocalMediaStore, id: string): Promise<void> {
    const ticket = this.tickets[id];
    if (!ticket) return;
    try {
      await deleteRelayTask(id, ticket, this.lifetime.signal, this.relayAuthorization(this.taskOwners()[id]));
      const row = await store.preference('relay-tasks-v1');
      const current = relayTickets(row?.payload ?? null);
      const next = Object.fromEntries(Object.entries(current).filter(([key]) => key !== id));
      await store.savePreference('relay-tasks-v1', JSON.stringify(next), row?.revision ?? null);
      if (store !== this.store()) return;
      delete this.tickets[id];
      // 页面上可能还是上一个任务没保存成的结果，它自己的结算要留着
      if (this.resultTask()?.id === id) this.settlement = null;
    } catch {
      if (store === this.store()) this.message.set('媒体任务已结算，本机令牌清理未完成；刷新后会继续清理。');
    }
  }

  /** 换了本机副本就不写：原来那份已经锁上，令牌留在里面，换回去照样能续。 */
  private async writeTicket(store: LocalMediaStore, id: string, ticket: MediaRelayTicket): Promise<void> {
    if (store !== this.store()) return;
    this.tickets = { ...this.tickets, [id]: ticket };
    const row = await store.preference('relay-tasks-v1');
    const current = relayTickets(row?.payload ?? null);
    await store.savePreference('relay-tasks-v1', JSON.stringify({ ...current, [id]: ticket }), row?.revision ?? null);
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
    owner?: string
  ): Promise<void> {
    const valid = this.protocolTask(task);
    const row = await store.preference('tasks-v1');
    const relay = await store.preference('relay-tasks-v1');
    const tickets = relayTickets(relay?.payload ?? null);
    const owners = owner ? await store.preference(relayOwnersKey) : null;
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
        ...(owner ? [relayOwnerChange(owners, tickets, task.id, owner)] : [])
      ],
      true
    );
    if (store !== this.store()) return;
    if (ticket) this.tickets = { ...this.tickets, [task.id]: ticket };
    if (owner) this.taskOwners.update(known => ({ ...known, [task.id]: owner }));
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
    if (task.status === 'needs_review')
      this.error.set(
        task.acknowledged ?
          '同样的内容上次没有确认到结果，已经记录核查。要重新生成，请改一下内容再提交。'
        : '同样的内容已经提交过，还不知道有没有结果，请先核对原来的任务。'
      );
    else if (task.status !== 'completed') return false;
    else if (task.saved) this.error.set('同样的内容已经生成并保存到本机。要再生成一次，请改一下内容或选项。');
    else {
      this.error.set('');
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
    this.error.set('');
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
      this.inputReference.set(null);
      this.inputName.set('');
    } catch {
      this.message.set('ASR 输入已完成任务，但临时输入清理未确认。');
    }
  }
}
