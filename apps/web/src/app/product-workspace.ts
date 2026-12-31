import { MediaAccessRefused, validateSyncPayload, type TaskReport } from '@aiao-media/api-contracts';
import { BehaviorSubject } from 'rxjs';
import type { ProductSnapshot } from '../local-data/product-projection';
import type {
  ApplyProductSync,
  ProductConflict,
  ProductEntry,
  ProductRecord,
  ProductSyncOptions,
  ProductSyncResult,
  ProductSyncStore
} from '../local-data/product-sync-store';
import {
  joinsInNewCopy,
  replicaId,
  WorkspaceRegistry,
  type WorkspaceAccount,
  type WorkspaceProfile,
  type WorkspaceRegistryState
} from '../local-data/workspace-registry';
import { CopyKept } from './film/film-export-running';
import type { ProductClient } from './product-client';
import { serializePrompt } from './prompts/prompt-state';
import type { ProductAuthorization } from './supabase-auth';
import type { WorkspaceSession } from './workspace-session';

export type ProductReplica = Pick<
  ProductSyncStore,
  | 'records'
  | 'conflicts'
  | 'capture'
  | 'synchronize'
  | 'resolve'
  | 'enqueueReports'
  | 'deleteDraft'
  | 'removeWork'
  | 'accountCapabilities'
  | 'close'
>;
type ReplicaFactory = (
  replicaId: string,
  workspaceId: string,
  access: ProductAuthorization,
  signal: AbortSignal
) => Promise<ProductReplica>;
/** 同步开着时，隔多久问一次账号还能不能用。 */
const accountCheckInterval = 60_000;
const removalPending = '图库移除意图已保存，本机原图保留；远端尚未确认，请联网后同步。';
/** 新开的副本里草稿是空的，不算用户写的。 */
const written = (entry: ProductEntry): boolean =>
  entry.kind !== 'draft' || !!serializePrompt(validateSyncPayload('draft', entry.payload).state).text.trim();
type Counts = { drafts: number; providers: number; works: number };
type ProductApi = Pick<ProductClient, 'authorization' | 'ownWorkspace' | 'ensureWorkspace'>;
export interface ProductWorkspacePort {
  profile(): WorkspaceProfile | null;
  registry(state: WorkspaceRegistryState): void;
  ready(): Promise<void>;
  checkpoint(): Promise<void>;
  busy(): boolean;
  counts(): Promise<Counts>;
  snapshot(records: ProductRecord[]): Promise<ProductSnapshot>;
  project(
    records: ProductRecord[],
    blocked: Set<string>,
    versions: ProductSnapshot['versions'],
    force?: Set<string>
  ): Promise<void>;
  reports(workspaceId: string): Promise<TaskReport[]>;
}
export interface ProductWorkspaceState {
  status: 'local' | 'pending' | 'syncing' | 'synced' | 'paused' | 'conflict' | 'failed';
  busy: boolean;
  message: string;
  /** `newCopy` 是会另开一份本机副本，现在这份里的内容不动。 */
  confirmation: { existing: boolean; newCopy: boolean; counts: Counts } | null;
  conflicts: ProductConflict[];
  draftDeleted: boolean;
  pending: number;
}

interface EnablePlan {
  account: WorkspaceAccount;
  workspaceId: string | null;
  requestId?: string;
}

/** 首次确认、复制生命周期和私有工作区投影的应用接线。 */
export class ProductWorkspaceController {
  private generation = 0;
  private captureVersion = 0;
  /** 最近一次 `captureSoon` 的版本。作废以后要不要重采，只由这一次决定。 */
  private latestCapture = 0;
  private previewVersion = 0;
  private closed = false;
  private replica: ProductReplica | null = null;
  private openedProfileId: string | null = null;
  private connection?: AbortController;
  private captureTimer?: ReturnType<typeof setTimeout>;
  private accountTimer?: ReturnType<typeof setInterval>;
  private plan: EnablePlan | null = null;
  private readonly frame = new BehaviorSubject<ProductWorkspaceState>({
    status: 'local',
    busy: false,
    message: '',
    confirmation: null,
    conflicts: [],
    draftDeleted: false,
    pending: 0
  });
  readonly state$ = this.frame.asObservable();
  get state(): ProductWorkspaceState {
    return structuredClone(this.frame.value);
  }

  constructor(
    private readonly registry: WorkspaceRegistry,
    private readonly session: Pick<WorkspaceSession<unknown>, 'bind'>,
    private readonly api: ProductApi,
    private readonly port: ProductWorkspacePort,
    private readonly factory: ReplicaFactory = async (replica, workspaceId, access, signal) => {
      const { ProductSyncStore } = await import('../local-data/product-sync-store');
      return ProductSyncStore.open(replica, workspaceId, access, signal);
    }
  ) {}

  selection(): void {
    const profile = this.port.profile();
    if (this.openedProfileId && this.openedProfileId !== profile?.id)
      this.publish({ conflicts: [], draftDeleted: false, pending: 0 });
    if (!this.replica)
      this.publish({
        status:
          profile?.binding ?
            profile.binding.initialized ?
              'paused'
            : 'pending'
          : 'local'
      });
  }

  pause(): void {
    ++this.generation;
    ++this.captureVersion;
    ++this.previewVersion;
    this.plan = null;
    if (this.captureTimer) clearTimeout(this.captureTimer);
    clearInterval(this.accountTimer);
    this.connection?.abort();
    const old = this.replica;
    this.replica = null;
    if (old) void old.close();
    this.publish({ status: this.port.profile()?.binding ? 'paused' : 'local', busy: false, confirmation: null });
  }

  async requestEnable(): Promise<void> {
    const version = ++this.previewVersion,
      generation = this.generation;
    try {
      const access = await this.api.authorization(),
        workspace = await this.api.ownWorkspace(access),
        counts = await this.port.counts();
      if (!this.current(generation) || version !== this.previewVersion) return;
      this.plan = {
        account: { projectOrigin: access.config.url, userId: access.userId },
        workspaceId: workspace?.id ?? null,
        requestId: workspace?.request_id
      };
      const newCopy = this.opensNewCopy(this.plan);
      this.publish({ confirmation: { existing: workspace !== null, newCopy, counts }, message: '' });
    } catch (error) {
      if (this.current(generation)) this.fail(error);
    }
  }

  cancelEnable(): void {
    ++this.previewVersion;
    this.plan = null;
    this.publish({ confirmation: null });
  }

  async confirmEnable(): Promise<void> {
    const plan = this.plan,
      confirmation = this.frame.value.confirmation;
    if (!plan || !confirmation || this.frame.value.busy || this.port.busy()) return;
    let generation = this.generation;
    try {
      const counts = await this.port.counts();
      if (!this.current(generation) || this.plan !== plan) return;
      const newCopy = this.opensNewCopy(plan);
      if (newCopy !== confirmation.newCopy || JSON.stringify(counts) !== JSON.stringify(confirmation.counts)) {
        this.publish({
          confirmation: { ...confirmation, newCopy, counts },
          message: '本机数据范围已变化，请再次确认。'
        });
        return;
      }
      const binding = await this.session.bind(plan.account, newCopy).catch((error: unknown) => {
        // 换副本一开始就暂停过一次同步。后来没有别的操作，才由这里说明没启用成
        if (this.generation === generation + 1) generation++;
        throw error;
      });
      if (!binding || this.generation !== generation + 1) return;
      generation++;
      this.publish({ busy: true, status: 'syncing', confirmation: null, message: '正在确认同步工作区…' });
      await this.port.ready();
      const access = await this.api.authorization();
      this.accountMatches(access, plan.account);
      if (!this.current(generation)) return;
      const remote = await this.api.ensureWorkspace(access, binding.requestId);
      if (!this.current(generation)) return;
      if (
        !binding.initialized &&
        binding.mode === 'create' &&
        !remote.created &&
        remote.request_id !== binding.requestId
      )
        throw new Error('工作区范围已变化，请重新确认。');
      await this.registry.recordRemote(plan.account, binding.requestId, remote.id);
      this.port.registry(await this.registry.read());
      const replica = await this.open(access, remote.id, generation);
      if (!replica) return;
      await this.round(replica, generation, binding.mode === 'join' && !binding.initialized);
      if (!this.current(generation)) return;
      await this.registry.activateBinding(plan.account, binding.requestId, remote.id);
      this.port.registry(await this.registry.read());
      this.plan = null;
    } catch (error) {
      if (this.current(generation)) this.fail(error, error instanceof CopyKept ? error.message : undefined);
    } finally {
      if (this.current(generation)) this.publish({ busy: false });
    }
  }

  async resume(options: ProductSyncOptions = {}): Promise<void> {
    const profile = this.port.profile(),
      generation = this.generation;
    if (!profile?.account || !profile.binding?.initialized || !profile.binding.remoteWorkspaceId || this.port.busy())
      return;
    this.publish({ busy: true, status: 'syncing', message: '' });
    try {
      await this.port.ready();
      const access = await this.api.authorization();
      this.accountMatches(access, profile.account);
      const replica = await this.open(access, profile.binding.remoteWorkspaceId, generation);
      if (replica) await this.round(replica, generation, false, options);
    } catch (error) {
      if (this.current(generation)) this.fail(error);
    } finally {
      if (this.current(generation)) this.publish({ busy: false });
    }
  }

  async synchronize(options: ProductSyncOptions = {}): Promise<void> {
    if (!this.replica) return this.resume(options);
    if (this.frame.value.busy || this.port.busy()) return;
    const generation = this.generation,
      replica = this.replica,
      account = this.port.profile()?.account;
    this.publish({ busy: true, status: 'syncing', message: '' });
    try {
      const access = await this.api.authorization();
      if (!account) throw new Error('当前副本没有绑定账号。');
      this.accountMatches(access, account);
      if (this.current(generation)) await this.round(replica, generation, false, options);
    } catch (error) {
      if (this.current(generation)) this.fail(error);
    } finally {
      if (this.current(generation)) this.publish({ busy: false });
    }
  }

  /** 别的请求因为没有权限被拒以后：问同步服务账号还能不能用，不能用就断开。没问成不算。 */
  async checkAccount(): Promise<void> {
    const generation = this.generation;
    try {
      await this.replica?.accountCapabilities();
    } catch (error) {
      if (this.current(generation) && error instanceof MediaAccessRefused) this.fail(error);
    }
  }

  /** 停下 350 毫秒后采集。那时正忙就接着等，空闲了再采。 */
  captureSoon(): void {
    const version = ++this.captureVersion,
      generation = this.generation;
    this.latestCapture = version;
    if (this.captureTimer) clearTimeout(this.captureTimer);
    this.captureTimer = setTimeout(() => {
      void this.capture(version, generation);
    }, 350);
  }

  async reportTasks(): Promise<void> {
    const profile = this.port.profile(),
      replica = this.replica,
      generation = this.generation;
    if (!profile?.binding?.remoteWorkspaceId || !replica || this.frame.value.busy) return;
    try {
      const reports = await this.port.reports(profile.binding.remoteWorkspaceId);
      if (!this.current(generation)) return;
      await replica.enqueueReports(reports);
      if (this.current(generation)) await this.synchronize();
    } catch (error) {
      if (this.current(generation)) this.fail(error);
    }
  }

  async deleteDraft(): Promise<void> {
    const replica = this.replica,
      generation = this.generation;
    if (!replica || this.frame.value.busy || this.port.busy()) return;
    try {
      await this.port.checkpoint();
      if (!this.current(generation)) return;
      await replica.deleteDraft();
      if (this.current(generation)) await this.synchronize();
    } catch (error) {
      if (this.current(generation)) this.fail(error);
    }
  }

  async removeWork(sourceId: string): Promise<boolean> {
    const replica = this.replica,
      generation = this.generation,
      account = this.port.profile()?.account;
    if (!replica || !account || this.frame.value.busy || this.port.busy()) return false;
    this.publish({ busy: true, status: 'pending', message: '' });
    ++this.captureVersion;
    let saved = false;
    try {
      await this.port.checkpoint();
      if (!this.current(generation)) return false;
      const snapshot = await this.port.snapshot(await replica.records());
      if (!this.current(generation)) return false;
      await replica.removeWork(sourceId);
      saved = true;
      const local = { records: await replica.records(), conflicts: await replica.conflicts(), pending: 1 };
      if (!this.current(generation)) return saved;
      await this.apply(snapshot, generation)(local);
      if (!this.current(generation)) return saved;
      this.accountMatches(await this.api.authorization(), account);
      if (!this.current(generation)) return saved;
      const result = await replica.synchronize(this.apply(snapshot, generation));
      if (this.current(generation)) {
        this.accept(result);
        if (result.pending && !result.conflicts.length) this.publish({ message: removalPending });
      }
    } catch (error) {
      if (this.current(generation) && saved && !(error instanceof MediaAccessRefused))
        this.publish({ status: 'pending', message: removalPending });
      else if (this.current(generation)) this.fail(error);
    } finally {
      if (this.current(generation)) this.publish({ busy: false });
    }
    return saved;
  }

  async resolveConflict(id: string, choice: 'local' | 'remote'): Promise<void> {
    const replica = this.replica,
      generation = this.generation;
    const conflict = this.frame.value.conflicts.find(item => item.id === id);
    if (!replica || !conflict || this.frame.value.busy || this.port.busy()) return;
    this.publish({ busy: true, status: 'syncing' });
    ++this.captureVersion;
    try {
      await this.port.checkpoint();
      if (!this.current(generation)) return;
      const snapshot = await this.port.snapshot(await replica.records());
      if (!this.current(generation)) return;
      const local = snapshot.entries.find(
        entry => entry.kind === conflict.local.kind && entry.sourceId === conflict.local.sourceId
      );
      const result = await replica.resolve(
        id,
        choice,
        choice === 'local' ? { payload: local?.payload ?? conflict.local.payload, deleted: !local } : undefined,
        this.apply(snapshot, generation, choice === 'remote' ? new Set([conflict.recordId]) : undefined)
      );
      if (this.current(generation)) this.accept(result);
    } catch (error) {
      if (this.current(generation) && error instanceof MediaAccessRefused) this.fail(error);
      else if (this.current(generation)) {
        const conflicts = await replica.conflicts();
        if (this.current(generation))
          this.publish({
            conflicts,
            status: 'conflict',
            message: '同步端修订或授权已变化。双方版本保留，请核对后重新选择。'
          });
      }
    } finally {
      if (this.current(generation)) this.publish({ busy: false });
    }
  }

  close(): void {
    this.closed = true;
    this.pause();
    this.frame.complete();
  }

  /** 远端工作区是别处建的才另开一份；这份副本自己建的、上次没加入完的，接着用它。确认前说的和实际做的都按这个。 */
  private opensNewCopy(plan: EnablePlan): boolean {
    const previous = this.port.profile()?.binding;
    return (
      !!plan.workspaceId &&
      joinsInNewCopy(previous) &&
      previous?.remoteWorkspaceId !== plan.workspaceId &&
      previous?.requestId !== plan.requestId
    );
  }

  /**
   * 加入别处建的工作区时，新开的副本是空的，直接把远端的写进来。上次没做完、后来又写过东西的，先只拉取再采集：
   * 和远端不同的草稿记成冲突，两份都留着。直接写进来会盖掉本机写的。
   */
  private async round(
    replica: ProductReplica,
    generation: number,
    initialJoin: boolean,
    options: ProductSyncOptions = {}
  ): Promise<void> {
    ++this.captureVersion;
    await this.port.checkpoint();
    if (!this.current(generation)) return;
    const snapshot = await this.port.snapshot(await replica.records());
    if (!this.current(generation)) return;
    const entries = initialJoin ? snapshot.entries.filter(written) : snapshot.entries;
    if (initialJoin && entries.length) await replica.synchronize();
    if (!this.current(generation)) return;
    if (!initialJoin || entries.length) await replica.capture(entries);
    const result = await replica.synchronize(this.apply(snapshot, generation), options);
    if (this.current(generation)) this.accept(result);
  }

  private apply(snapshot: ProductSnapshot, generation: number, force?: Set<string>): ApplyProductSync {
    return async result => {
      if (!this.current(generation)) return [];
      await this.port.project(
        result.records,
        new Set(result.conflicts.map(conflict => conflict.recordId)),
        snapshot.versions,
        force
      );
      return this.current(generation) ? (await this.port.snapshot(result.records)).entries : [];
    };
  }

  private async open(
    access: ProductAuthorization,
    workspaceId: string,
    generation: number
  ): Promise<ProductReplica | undefined> {
    const profile = this.port.profile();
    if (!profile || !this.current(generation)) return;
    if (this.replica && this.openedProfileId === profile.id) return this.replica;
    this.connection = new AbortController();
    const replica = await this.factory(replicaId(profile, workspaceId), workspaceId, access, this.connection.signal);
    if (!this.current(generation) || this.port.profile()?.id !== profile.id) {
      await replica.close();
      return;
    }
    this.replica = replica;
    this.openedProfileId = profile.id;
    clearInterval(this.accountTimer);
    this.accountTimer = setInterval(() => void this.inspectAccount(), accountCheckInterval);
    return replica;
  }

  /** 页面一直没有别的请求时，靠它发现账号停用了。页面在后台时不问，回到前台登录库会重新核对。 */
  private async inspectAccount(): Promise<void> {
    if (document.visibilityState === 'hidden') return;
    await this.checkAccount();
    // 断开了就再取一次授权：是平台不让用的，页面才会说明原因，恢复以后重新获得焦点就能连上
    if (!this.replica) await this.api.authorization().catch(() => undefined);
  }

  private async capture(version: number, generation: number): Promise<void> {
    const replica = this.replica;
    if (!replica || !this.current(generation)) return;
    if (this.frame.value.busy || this.port.busy()) return this.captureSoon();
    // 第一次同步没做完：现在采集出来的冲突选完了也不算启用，等用户重试，那一轮会接着采集
    if (!this.port.profile()?.binding?.initialized) return;
    try {
      const snapshot = await this.port.snapshot(await replica.records());
      // 读的时候又改了：后一次采集已经在排队或在读，交给它。这里再排会让它也作废，两次互相作废就永远采不进去
      if (!this.current(generation) || version !== this.latestCapture) return;
      // 读的时候别的操作改了记录，或者正在进行：这份不能用，重新采
      if (version !== this.captureVersion || this.frame.value.busy) return this.captureSoon();
      const changed = await replica.capture(snapshot.entries),
        conflicts = await replica.conflicts();
      if (this.current(generation))
        this.publish({
          conflicts,
          ...(conflicts.length ? { status: 'conflict' }
          : changed ? { status: 'pending' }
          : {})
        });
    } catch (error) {
      if (this.current(generation)) this.fail(error);
    }
  }

  private accountMatches(access: ProductAuthorization, account: WorkspaceAccount): void {
    if (access.userId !== account.userId || access.config.url !== account.projectOrigin)
      throw new Error('当前同步账号已变化。');
  }
  private accept(result: ProductSyncResult): void {
    this.publish({
      status:
        result.conflicts.length ? 'conflict'
        : result.pending ? 'pending'
        : 'synced',
      conflicts: result.conflicts,
      pending: result.pending,
      draftDeleted: result.records.some(
        record => record.kind === 'draft' && record.sourceId === 'main' && record.deleted
      ),
      message: result.conflicts.length ? '双方修订已保留；冲突记录暂停，其它内容可继续同步。' : ''
    });
  }
  private current(generation: number): boolean {
    return !this.closed && generation === this.generation;
  }
  private publish(update: Partial<ProductWorkspaceState>): void {
    if (!this.closed) this.frame.next({ ...this.frame.value, ...update });
  }
  private fail(error: unknown, message = '同步操作未确认，本机内容和未确认改动保留。请重试或重新验证当前账号。'): void {
    if (!(error instanceof MediaAccessRefused)) return this.publish({ status: 'failed', message });
    // 没有权限：关掉副本，实时连接随之断开、不再重连；下次同步通过核对后重新打开
    this.pause();
    this.publish({ status: 'failed', message: error.message });
  }
}
