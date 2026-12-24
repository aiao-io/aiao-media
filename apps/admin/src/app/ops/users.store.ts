import { computed, effect, inject, Injectable, signal, untracked } from '@angular/core';
import type { ConsoleUser, ConsoleUserQuery } from '../product-client-console';
import { formatCount } from './ops-format';
import { OpsSession } from './ops-session';
import { injectRemoteList } from './remote-list';

/** 积分列是 32 位整数，超过它数据库会拒绝。 */
const MAX_BALANCE = 2_147_483_647;
export const MAX_REASON = 500;

export type CreditDirection = 'add' | 'deduct';
export interface AccountNotice {
  readonly message: string;
  readonly success: boolean;
  /** 没有得到答复的写入：原样再发一次 */
  readonly retry?: () => Promise<void>;
}
interface Write<T> {
  readonly target: string;
  /** 同样内容的写入共用一个请求标识；内容变了就是另一次操作 */
  readonly intent: string;
  send(requestId: string): Promise<T>;
  done(result: T): string;
  /** 重新读取之后，能看出这次写入已经生效时返回说明 */
  seen(requestId: string): string | null;
}

/**
 * 用户列表、选中账号的详情和写入，由用户页提供。
 *
 * @remarks
 * 请求标识按写入内容保存，直到确认成功，或者在流水里看到它已经入账。没收到答复时重试、关掉详情再填同样的内容，
 * 都沿用同一个标识，数据库返回第一次的结果，不会重复入账。
 */
@Injectable()
export class UsersStore {
  private readonly session = inject(OpsSession);
  private readonly client = this.session.access.client;
  private readonly requests = new Map<string, string>();
  private readonly writing = signal<symbol | null>(null);
  private unanswered: { write: Pick<Write<unknown>, 'target' | 'intent' | 'seen'>; requestId: string } | null = null;
  readonly users = injectRemoteList({
    limit: 25,
    query: { search: '', status: '' } as ConsoleUserQuery,
    load: (query, page) => this.client.consoleUsers(query, page),
    total: data => data.total
  });
  readonly credits = injectRemoteList({
    limit: 20,
    query: null as string | null,
    load: (target: string, page) => this.client.consoleCredits(target, page),
    total: data => data.total
  });
  readonly user = signal<ConsoleUser | null>(null);
  readonly notice = signal<AccountNotice | null>(null);
  /** 每次写入成功加一，表单据此清空 */
  readonly completed = signal(0);
  readonly busy = computed(() => this.writing() !== null);
  /** 流水读到之前先用列表里的余额。 */
  readonly balance = computed(() => this.credits.view()?.data.account ?? this.user());
  /** 停用不了的原因，能停用时为空。服务端也会拒绝，这里只是提前说清楚。 */
  readonly suspendBlocked = computed(() => {
    const user = this.user();
    if (!user) return '';
    if (user.id === this.session.owner()) return '这是你自己的账号，不能停用。';
    return user.admin ? '管理员账号不能停用，请先撤掉对方的管理员角色。' : '';
  });

  constructor() {
    effect(() => {
      this.session.owner();
      untracked(() => {
        this.requests.clear();
        this.writing.set(null);
        this.show(null);
      });
    });
    effect(() => {
      const view = this.credits.view();
      if (view) untracked(() => this.forgetBooked(view.data.rows.map(row => row.request_id)));
    });
  }

  /** 正在写入时不换账号也不关详情，否则结果没有地方显示。 */
  open(id: string): boolean {
    const user = this.users.view()?.data.rows.find(row => row.id === id);
    if (this.busy() || !user) return false;
    this.show(user);
    return true;
  }

  close(): boolean {
    if (this.busy()) return false;
    this.show(null);
    return true;
  }

  creditError(direction: CreditDirection, amount: number | null): string {
    const balance = this.balance();
    if (!balance || amount === null) return '';
    if (!Number.isSafeInteger(amount) || amount <= 0) return '请填写大于 0 的整数。';
    if (direction === 'deduct' && amount > balance.available)
      return `最多可以扣减 ${formatCount(balance.available)} 积分，冻结中的不能扣。`;
    if (direction === 'add' && balance.balance + amount > MAX_BALANCE)
      return `调整后的余额不能超过 ${formatCount(MAX_BALANCE)}。`;
    return '';
  }

  async adjust(direction: CreditDirection, amount: number, text: string): Promise<void> {
    const user = this.user();
    const balance = this.balance();
    const owner = this.session.owner();
    const reason = text.trim();
    if (!user || !balance || !owner || this.busy() || !validReason(reason) || this.creditError(direction, amount))
      return;
    const delta = direction === 'add' ? amount : -amount;
    const verb = direction === 'add' ? '增加' : '扣减';
    const confirmed = await this.session.confirm({
      title: `确认${verb}积分`,
      description: '确认后立即生效，并写入积分流水和操作记录。',
      facts: [
        { label: '账号', value: user.email ?? user.id },
        { label: verb, value: `${formatCount(amount)} 积分` },
        { label: '余额', value: `${formatCount(balance.balance)} → ${formatCount(balance.balance + delta)}` },
        { label: '可用', value: `${formatCount(balance.available)} → ${formatCount(balance.available + delta)}` },
        { label: '原因', value: reason }
      ],
      action: `${verb} ${formatCount(amount)} 积分`,
      danger: direction === 'deduct'
    });
    if (!confirmed || this.session.owner() !== owner) return;
    // 生成任务也在扣积分，余额以服务端返回的为准，不用预览的数字
    const done = (entry: { balance_after: number }) =>
      `已${verb} ${formatCount(amount)} 积分，余额 ${formatCount(entry.balance_after)}。`;
    await this.write({
      target: user.id,
      intent: JSON.stringify(['credits', user.id, delta, reason]),
      send: requestId => this.client.consoleAdjustCredits(owner, user.id, { delta, reason, requestId }),
      done,
      seen: requestId => {
        const entry = this.credits.view()?.data.rows.find(row => row.request_id === requestId);
        return entry ? done(entry) : null;
      }
    });
  }

  async setDisabled(disabled: boolean, text: string): Promise<void> {
    const user = this.user();
    const owner = this.session.owner();
    const reason = text.trim();
    if (!user || !owner || this.busy() || !validReason(reason) || (disabled && this.suspendBlocked())) return;
    const action = disabled ? '停用媒体访问' : '恢复媒体访问';
    const confirmed = await this.session.confirm({
      title: `确认${action}`,
      description:
        disabled ?
          '停用后，这个账号不能再读写媒体数据，也不能提交生成任务，但仍可登录。'
        : '恢复后，这个账号可以重新使用媒体功能。',
      facts: [
        { label: '账号', value: user.email ?? user.id },
        { label: '原因', value: reason }
      ],
      action,
      danger: disabled
    });
    if (!confirmed || this.session.owner() !== owner) return;
    const done = () =>
      disabled ? '媒体访问已停用，此账号仍可登录。'
      : loginRestricted(user) ? '媒体访问已恢复。账号服务里仍限制此账号登录，要在 Supabase 的账号管理里解除。'
      : '媒体访问已恢复。';
    await this.write({
      target: user.id,
      intent: JSON.stringify(['state', user.id, disabled, user.revision, reason]),
      send: requestId =>
        this.client.consoleSetAccount(owner, user.id, { disabled, revision: user.revision, reason, requestId }),
      done: account => {
        this.user.update(current => (current?.id === user.id ? { ...current, ...account } : current));
        return done();
      },
      seen: () => (this.user()?.disabled === disabled ? done() : null)
    });
  }

  /** 重新读取列表、账号和流水。选中的账号可能已经不在当前筛选结果里，所以单独再读一次。 */
  async reread(): Promise<void> {
    const target = this.user()?.id;
    const owner = this.session.owner();
    if (!target || !owner) return;
    const current = () => this.session.owner() === owner && this.user()?.id === target;
    const [found] = await Promise.all([
      this.client.consoleUsers({ search: target, status: '' }, { page: 1, limit: 1 }).catch((error: unknown) => {
        if (current()) this.session.fail(error);
        return null;
      }),
      this.credits.go(1),
      this.users.reload()
    ]);
    if (!current()) return;
    const user = found?.rows.find(row => row.id === target);
    if (user) this.user.set(user);
    const { unanswered } = this;
    if (!unanswered || !user || this.credits.failure()) return;
    const message = unanswered.write.seen(unanswered.requestId);
    if (message) this.finish(unanswered.write.intent, message);
    else
      this.notice.update(notice => notice && { ...notice, message: '已重新读取，还没有看到这次操作生效，可以重试。' });
  }

  private show(user: ConsoleUser | null): void {
    this.unanswered = null;
    this.notice.set(null);
    this.user.set(user);
    // 列表换条件时会留着上一次的内容，这里先清空：那是另一个账号的余额和流水
    void this.credits.search(null);
    if (user) void this.credits.search(user.id);
  }

  /**
   * 操作者已经在流水里看到上次没有答复的那一笔，再填同样的内容就是新的一笔，不能再沿用旧标识。
   * 提交途中和还等着重试的时候不清：那时同样的内容仍是同一次操作。
   */
  private forgetBooked(ids: readonly string[]): void {
    if (this.busy() || this.unanswered) return;
    for (const [intent, id] of this.requests) if (ids.includes(id)) this.requests.delete(intent);
  }

  private finish(intent: string, message: string): void {
    this.requests.delete(intent);
    this.unanswered = null;
    this.notice.set({ message, success: true });
    this.completed.update(count => count + 1);
  }

  private async write<T>(
    write: Write<T>,
    requestId = this.requests.get(write.intent) ?? crypto.randomUUID()
  ): Promise<void> {
    const owner = this.session.owner();
    if (this.busy() || !owner) return;
    this.requests.set(write.intent, requestId);
    const mine = Symbol();
    this.writing.set(mine);
    this.unanswered = null;
    this.notice.set(null);
    try {
      const result = await write.send(requestId);
      if (this.session.owner() !== owner) return;
      this.finish(write.intent, write.done(result));
    } catch (error) {
      if (this.session.owner() !== owner) return;
      const failure = this.session.fail(error);
      if (failure.denied) return;
      if (failure.unsettled) {
        this.unanswered = { write, requestId };
        this.notice.set({
          success: false,
          message: `${failure.message}这次操作可能已经生效：重试不会重复执行，也可以先重新读取再核对。`,
          retry: () => this.write(write, requestId)
        });
        return;
      }
      this.notice.set({
        success: false,
        message: failure.status === 409 ? '数据刚被改过，已经重新读取，请核对后再提交。' : failure.message
      });
      // 没有状态码说明还没发出去，数据没有变
      if (failure.status === null) return;
    } finally {
      this.writing.update(current => (current === mine ? null : current));
    }
    await this.reread();
  }
}

export const validReason = (reason: string): boolean => reason.trim().length > 0 && reason.trim().length <= MAX_REASON;

/** 停用只写媒体访问，不碰账号服务。旧版后台在那边设过的登录限制还在。 */
export const loginRestricted = (user: Pick<ConsoleUser, 'bannedUntil'>): boolean =>
  user.bannedUntil !== null && Date.parse(user.bannedUntil) > Date.now();
