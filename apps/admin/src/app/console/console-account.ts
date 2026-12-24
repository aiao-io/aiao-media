import { signal } from '@angular/core';
import type { AuthSession } from '@rx-admin-template/collaboration/auth';
import type { ConsoleRole } from '../ops/console-access';
import { ProductRequestError, type ProductClient } from '../product-client';

/**
 * 当前账号在后台的角色，以及工作台有没有启用、平台能力有没有改由它发布。来自数据库函数 `media_console_account`，不经命令服务。
 *
 * @remarks 换账号或退出时清空，晚到的结果丢掉。
 */
export class ConsoleAccount {
  private checking: Promise<void> | null = null;
  readonly identity = signal<{ readonly id: string; readonly email: string } | null>(null);
  /** 正在核对或没核对成时为 undefined，没有后台角色时为 null。 */
  readonly role = signal<ConsoleRole | null | undefined>(undefined);
  /** 管理员给自己填的名称。没填、读不出来或不是管理员时为空，显示名称的地方改用邮箱。 */
  readonly displayName = signal<string | null>(null);
  /** 工作台是否启用；还不知道时为 undefined。 */
  readonly workbench = signal<boolean | undefined>(undefined);
  /**
   * 图片模型和音视频能力有没有改由工作台发布；还不知道时为 undefined。没改之前它们合并进主干也不影响用户端，
   * 仍由「媒体平台」页维护。
   */
  readonly capabilities = signal<boolean | undefined>(undefined);
  /** 没核对成的原因。这时不下结论，页面给出重试。 */
  readonly failure = signal('');
  /** 没核对成是因为请求没有得到回应，不是服务器报错。只在有 {@link failure} 时有意义。 */
  readonly unreachable = signal(false);
  /** 被拒绝时服务端给的说明。 */
  readonly refusal = signal('');

  constructor(
    private readonly session: AuthSession,
    private readonly client: Pick<ProductClient, 'adminAccountIdentity' | 'adminProfile'>
  ) {
    this.follow();
    session.addEventListener('identity', () => this.follow());
  }

  /** 等当前账号核对完；核对过的不再问。 */
  async ready(): Promise<void> {
    if (this.role() === undefined) await this.check();
  }

  check(): Promise<void> {
    if (this.checking) return this.checking;
    const checking = this.read(this.identity()?.id ?? null).finally(() => {
      if (this.checking === checking) this.checking = null;
    });
    this.checking = checking;
    return checking;
  }

  private async read(userId: string | null): Promise<void> {
    if (!userId) return;
    this.failure.set('');
    try {
      const account = await this.client.adminAccountIdentity();
      if (this.identity()?.id !== userId) return;
      if (account.role === undefined)
        throw new Error('后台数据库还没有升级到这一版，请先执行「运营页分页与筛选（34 → 35）」。');
      this.role.set(account.role);
      this.workbench.set(account.workbench === true);
      this.capabilities.set(account.capabilities === true);
      if (account.role === 'admin') void this.readName(userId);
    } catch (error) {
      if (this.identity()?.id !== userId) return;
      this.fail(error);
    }
  }

  /** 名称只用来显示：读不出来不算失败，也不挡住页面。 */
  private async readName(userId: string): Promise<void> {
    const profile = await this.client.adminProfile().catch(() => null);
    if (profile && this.identity()?.id === userId) this.displayName.set(profile.displayName);
  }

  private fail(error: unknown): void {
    const status = error instanceof ProductRequestError ? error.status : null;
    this.unreachable.set(status === 0);
    if (status === 401) this.session.signOut();
    if (status === 403) {
      this.refusal.set((error as Error).message);
      this.role.set(null);
    } else this.failure.set(error instanceof Error ? error.message : '暂时读不到你的后台角色，请重试。');
  }

  private follow(): void {
    const user = this.session.user;
    if (user?.id === this.identity()?.id) return;
    this.identity.set(user && { id: user.id, email: user.email });
    this.role.set(undefined);
    this.displayName.set(null);
    this.workbench.set(undefined);
    this.capabilities.set(undefined);
    this.failure.set('');
    this.refusal.set('');
    this.checking = null;
  }
}
