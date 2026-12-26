import type {
  AsrGenerationJobSummary,
  AsrJobRequest,
  AudioGenerationJobSummary,
  AudioJobRequest,
  MusicGenerationJobSummary,
  MusicJobRequest,
  VideoGenerationJobSummary,
  VideoJobRequest
} from '@aiao-media/api-contracts';
import {
  createRelayTaskToken,
  validateAsrGenerationJobSummary,
  validateAudioGenerationJobSummary,
  validateGenerationJobSummary,
  validateMusicGenerationJobSummary,
  validateVideoGenerationJobSummary
} from '@aiao-media/api-contracts';
import { signal } from '@angular/core';
import type { LocalMediaStore } from '../../local-data';
import { LocalMediaError } from '../../local-data/local-media-error';
import type { MediaSubmissionJob } from '../../local-data/media-submissions';
import { ProviderFailure } from '../local-provider';
import type { ProductClient } from '../product-client';
import {
  changeRelayTickets,
  deleteRelayTask,
  relayAccess,
  relayAuthorization,
  RelayContinuationFailure,
  relayOwnerChange,
  relayOwners,
  relayOwnersKey,
  relaySubmittersKey,
  relayTickets,
  runMediaRelayTask,
  type MediaRelayResult,
  type MediaRelayTicket,
  type RelayTicket
} from '../relay-task-client';
import type { ProductAuthorization } from '../supabase-auth';
import { trimJournal } from '../task-journal';
import { foreignTask } from '../task-review';

type MediaTaskState = {
  channel?: 'platform';
  saved?: boolean;
  acknowledged?: boolean;
};
/** 提交给平台的音视频请求。 */
export type MediaRequest = AudioJobRequest | AsrJobRequest | MusicJobRequest | VideoJobRequest;
/** 本机记着的一个音视频任务。`saved` 是结果已经存好并确认过，`acknowledged` 是人核对过。 */
export type MediaTask =
  | (AudioGenerationJobSummary & MediaTaskState)
  | (AsrGenerationJobSummary & MediaTaskState)
  | (MusicGenerationJobSummary & MediaTaskState)
  | (VideoGenerationJobSummary & MediaTaskState);
/** 向平台确认扣费，或者放弃结果。 */
export type MediaSettlement = Pick<MediaRelayResult, 'confirm' | 'discard'>;

/** 平台给了说法，不是断网、登录失效或者一时读不到。 */
const answered = (error: unknown): error is ProviderFailure =>
  error instanceof ProviderFailure && !(error instanceof RelayContinuationFailure);
/** 有了结论，不会再取，也不用人核对。 */
export const concluded = (task: MediaTask): boolean => !!task.saved || !!task.acknowledged || task.status === 'failed';
const mediaTicket = (ticket: RelayTicket | undefined): ticket is MediaRelayTicket => ticket?.kind === 'media';

/** 用它的页面：给出账号和本机副本的现状，并跟着任务的变化改显示。 */
export interface MediaTaskHost {
  /** 页面关掉时取消。 */
  readonly signal: AbortSignal;
  client(): ProductClient;
  /** 联合部署：每个请求都要带账号。 */
  appSessionRequired(): boolean;
  /** 已经核对完的账号。 */
  account(): string | null;
  /** 还在用这份本机副本。换走以后不再写它，也不再改页面。 */
  current(store: LocalMediaStore): boolean;
  /** 正在处理的任务变了。 */
  changed(task: MediaTask): void;
  /** 拿到了结果，还没有存进本机。 */
  received(task: MediaTask, result: MediaRelayResult): void;
  /** 这个任务有了结论；本机已经没有它时是 null。 */
  settled(id: string, task: MediaTask | null): void;
  /** 结果存好、确认过，令牌也清过了。 */
  saved(task: MediaTask): void;
  failed(text: string, task: MediaTask): void;
  /** 不影响结果的提示。 */
  notice(text: string): void;
  /** 平台和本机都清掉了它的令牌。 */
  released(id: string): void;
  /** 平台已经用掉了上传的这份音频。 */
  inputUsed(id: string): void;
  /** 任务存好了，清掉它在平台上的临时输入。 */
  releaseInput(request: MediaRequest): Promise<void>;
}

/**
 * 音视频任务的提交、续接、保存和结算，音视频页和图文成片共用，扣积分的规则只有这一份。
 *
 * 每一步都先写进本机再往下走：关掉页面以后，照着本机的记录就能接着做，不会重复提交。
 */
export class MediaTaskRunner {
  /** 本机记着的令牌，凭它才能取回结果。 */
  tickets: Record<string, RelayTicket> = {};
  readonly owners = signal<Record<string, string>>({});
  /** 独立部署里提交各个任务的账号，只用来判断谁能记录核查。 */
  readonly submitters = signal<Record<string, string>>({});

  constructor(private readonly host: MediaTaskHost) {}

  /** 用上刚从本机读到的令牌和账号。 */
  adopt({ tickets, owners, submitters }: Awaited<ReturnType<MediaTaskRunner['readTasks']>>): void {
    this.tickets = tickets;
    this.owners.set(owners);
    this.submitters.set(submitters);
  }

  /**
   * 先记下任务和令牌，再记发送时间，最后发请求。平台明确拒绝时返回是哪一种：
   * `refused` 没有接单，多半是积分、账号或能力的问题；`rejected` 接单以后没有做成，只和这一次的内容有关。
   */
  async generate(
    store: LocalMediaStore,
    request: MediaRequest,
    submission: { key: string; idempotencyKey: string },
    access: ProductAuthorization,
    signal: AbortSignal
  ): Promise<'refused' | 'rejected' | null> {
    const task = this.pendingTask(submission.idempotencyKey, request, new Date().toISOString());
    const ticket: MediaRelayTicket = { token: createRelayTaskToken(), accepted: false, kind: 'media' };
    try {
      await this.writeTask(store, task, ticket, access.userId);
    } catch (error) {
      // 撤不掉也不要紧：没发出去的不挡住下一次提交
      await store.discardUnsentMediaSubmission(submission.key).catch(() => undefined);
      throw error;
    }
    if (!this.host.current(store)) return null;
    this.host.changed(task);
    try {
      await store.markMediaSubmissionSent(submission.key);
    } catch (error) {
      await this.recordFailure(store, task, true);
      throw error;
    }
    try {
      await this.receive(store, task, ticket, signal, { request, accessToken: access.session.access_token });
      return null;
    } catch (error) {
      if (signal.aborted || !this.host.current(store)) return null;
      await this.settleFailure(store, task, error);
      if (!(error instanceof ProviderFailure && error.rejected)) return null;
      return ticket.accepted ? 'rejected' : 'refused';
    }
  }

  async readTasks(store: LocalMediaStore) {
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
  retrievable(task: MediaTask, ticket: RelayTicket | undefined): boolean {
    return !task.saved && mediaTicket(ticket) && (task.status === 'processing' || task.status === 'completed');
  }

  /**
   * 任务有了结论，提交记录就要结掉，不然同样的内容再也不能提交。旧版本先写任务再结它，会停在中间；
   * 已保存的文件在本机，平台上的任务由外层页面删掉，没确认的积分会退回。
   */
  async closeSubmissions(store: LocalMediaStore, tasks: readonly MediaTask[]): Promise<void> {
    if (!tasks.length) return;
    for (const { key, idempotencyKey, jobId, firstSentAt, resultHandled } of await store.mediaSubmissions()) {
      const task = tasks.find(item => item.id === (jobId ?? idempotencyKey));
      if (!task || resultHandled || !firstSentAt) continue;
      if (!jobId) await store.confirmMediaSubmission(key, this.protocolTask(task));
      await store.markMediaSubmissionHandled(task.id);
    }
  }

  taskAccess(id: string) {
    return relayAccess(this.owners()[id], this.host.appSessionRequired(), this.host.account());
  }

  /** 提交这个任务的账号；以前的版本没有记下来的是 undefined。 */
  submitter(id: string): string | undefined {
    return this.owners()[id] ?? this.submitters()[id];
  }

  foreign(task: MediaTask): boolean {
    return foreignTask(task.status, this.taskAccess(task.id), this.submitter(task.id), this.host.account());
  }

  /** 同一个任务一次只由一个标签页处理：不然慢的那个会把另一个记下的结果改掉。 */
  exclusively<T>(id: string, signal: AbortSignal, work: () => Promise<T>): Promise<T> {
    return navigator.locks.request(`aiao-media-task-${id}`, { signal }, work) as Promise<T>;
  }

  /** 接着取本机记着的任务。返回它是不是存好了，或者已经有了结论，不用再取。 */
  async continueStored(store: LocalMediaStore, id: string, signal: AbortSignal): Promise<boolean> {
    // 等着的时候，另一个标签页可能已经处理完
    const { tasks, tickets } = await this.readTasks(store);
    if (!this.host.current(store)) return false;
    const task = tasks.find(item => item.id === id);
    const ticket = tickets[id];
    if (!task || !mediaTicket(ticket) || !this.retrievable(task, ticket)) {
      this.tickets = tickets;
      this.host.settled(id, task ?? null);
      return true;
    }
    try {
      return await this.receive(store, task, ticket, signal);
    } catch (error) {
      if (signal.aborted || !this.host.current(store)) return false;
      if (answered(error) && (await this.storedLocally(store, task))) {
        await this.closeSubmissions(store, [task]);
        await this.recordSaved(store, task);
        return true;
      }
      return this.settleFailure(store, task, error);
    }
  }

  /**
   * 存进 `store`，向平台确认，最后才记成已保存：外层页面看到已保存就会删掉平台上的任务，没确认的会退回积分。
   * 中途换了本机副本就停下：令牌还在原来那份里，换回去会再取一次、接着确认。
   */
  async saveAndSettle(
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

  /** 清掉平台上的任务，再清掉本机的令牌。已经去平台删过的带着 `removed`。 */
  async releaseTicket(store: LocalMediaStore, id: string, removed?: boolean | null): Promise<void> {
    if (!this.tickets[id]) return;
    const answer = removed === undefined ? await this.removeTask(id) : removed;
    const cleared = answer !== null && (await this.dropTicket(store, id));
    if (!this.host.current(store)) return;
    if (!cleared) {
      this.host.notice('媒体任务已结算，本机令牌清理未完成；刷新后会继续清理。');
      return;
    }
    delete this.tickets[id];
    this.host.released(id);
  }

  /** 记下已经核对过。先结掉提交记录再写任务，停在中间还能再点一次。返回记下的任务，令牌由调用方接着清。 */
  async markReviewed(store: LocalMediaStore, task: MediaTask): Promise<MediaTask> {
    const reviewed = { ...task, acknowledged: true, updatedAt: new Date().toISOString() } as MediaTask;
    await this.closeSubmissions(store, [task]);
    await this.writeTask(store, reviewed, this.tickets[task.id]);
    return reviewed;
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

  /** 等平台的结果，存进本机再结算。返回有没有存好，没存好的以后再取。`submitted` 是第一次提交时才有的。 */
  private async receive(
    store: LocalMediaStore,
    task: MediaTask,
    ticket: MediaRelayTicket,
    signal: AbortSignal,
    submitted?: { request: MediaRequest; accessToken: string }
  ): Promise<boolean> {
    const result = await runMediaRelayTask({
      id: task.id,
      authorize: this.relayAuthorization(this.owners()[task.id]),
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
    if (!this.host.current(store)) return false;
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
    if (!this.host.current(store)) return false;
    this.host.changed(completed);
    this.host.received(completed, result);
    return this.saveCompleted(store, completed, result);
  }

  /** 平台给了说法的记下来；断网、登录失效和本机出错的保持原状，令牌还在，以后接着取。返回有没有记下来。 */
  private async settleFailure(store: LocalMediaStore, task: MediaTask, error: unknown): Promise<boolean> {
    const recorded = answered(error) ? await this.recordFailure(store, task, error.rejected) : null;
    if (!this.host.current(store)) return !!recorded;
    const interrupted = error instanceof TypeError || error instanceof DOMException;
    this.host.failed(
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
      if (this.host.current(store)) this.host.changed(failed);
      if (rejected) await this.releaseTicket(store, task.id, removed);
      // 平台记下过的，有了结论就会删掉它的音频；预占积分被拒的没有接单，但是也记下过。没问到的当作记下过
      if (task.request.operation === 'speech-to-text' && (accepted || (refusedInput && removed !== false)))
        this.host.inputUsed(task.request.input.id);
      return failed;
    } catch {
      if (this.host.current(store)) this.host.notice('任务状态未能写回本机，请保留当前页面并刷新核对。');
      return null;
    }
  }

  private async saveCompleted(store: LocalMediaStore, task: MediaTask, result: MediaRelayResult): Promise<boolean> {
    try {
      await this.saveAndSettle(store, task, result.blob, result);
      return this.host.current(store);
    } catch (error) {
      if (this.host.current(store))
        this.host.failed(error instanceof Error ? error.message : '媒体结果已收到，但本机保存未完成。', task);
      return false;
    }
  }

  /** 记成已保存，再清掉令牌和转写用过的音频。 */
  private async recordSaved(store: LocalMediaStore, task: MediaTask): Promise<void> {
    if (!this.host.current(store)) return;
    const savedTask = { ...task, saved: true, updatedAt: new Date().toISOString() } as MediaTask;
    await this.writeTask(store, savedTask, this.tickets[task.id]);
    if (!this.host.current(store)) return;
    this.host.settled(task.id, savedTask);
    await this.releaseTicket(store, task.id);
    await this.host.releaseInput(savedTask.request);
    this.host.saved(savedTask);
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
    return this.host.appSessionRequired() ? relayAuthorization(this.host.client(), owner) : undefined;
  }

  /** 删掉平台上的任务。返回平台上有没有它，没问到是 null。 */
  private async removeTask(id: string): Promise<boolean | null> {
    const ticket = this.tickets[id];
    if (!ticket) return false;
    const authorize = this.relayAuthorization(this.owners()[id]);
    return deleteRelayTask(id, ticket, this.host.signal, authorize).catch(() => null);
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
    if (!this.host.current(store)) return;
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

  /** 记下任务。别的页面会同时来清令牌、记自己的任务：写冲突时照最新的再写一次。 */
  private async writeTask(
    store: LocalMediaStore,
    task: MediaTask,
    ticket?: RelayTicket,
    submitter?: string
  ): Promise<void> {
    const [key, known] =
      this.host.appSessionRequired() ? [relayOwnersKey, this.owners] : [relaySubmittersKey, this.submitters];
    while (!(await this.tryWriteTask(store, task, ticket, submitter && { key, id: submitter })));
    if (!this.host.current(store)) return;
    if (ticket) this.tickets = { ...this.tickets, [task.id]: ticket };
    if (submitter) known.update(saved => ({ ...saved, [task.id]: submitter }));
  }

  /** 返回有没有写成，遇到写冲突是 false，别的错误照样抛出。 */
  private async tryWriteTask(
    store: LocalMediaStore,
    task: MediaTask,
    ticket: RelayTicket | undefined,
    submitter: { key: string; id: string } | '' | undefined
  ): Promise<boolean> {
    const valid = this.protocolTask(task);
    const row = await store.preference('tasks-v1');
    const relay = await store.preference('relay-tasks-v1');
    const tickets = relayTickets(relay?.payload ?? null);
    const submitters = submitter ? await store.preference(submitter.key) : null;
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
    try {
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
          ...(submitter ? [relayOwnerChange(submitters, tickets, task.id, submitter.id, submitter.key)] : [])
        ],
        true
      );
      return true;
    } catch (error) {
      if (error instanceof LocalMediaError && error.code === 'conflict') return false;
      throw error;
    }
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
}
