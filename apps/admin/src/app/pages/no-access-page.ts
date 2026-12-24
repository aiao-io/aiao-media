import { Component, inject, signal } from '@angular/core';
import { Router, RouterLink } from '@angular/router';
import { ConsoleAccount } from '../console/console-account';
import { CONSOLE_SESSION } from '../console/console-session';
import { PublicPage } from '../console/public-page';

/** 账号没有后台权限：说明原因，并退出这个账号，免得它一直占着登录状态。 */
@Component({
  selector: 'app-no-access-page',
  imports: [PublicPage, RouterLink],
  host: { style: 'display: contents' },
  template: `<app-public-page [heading]="reason() ? '没有后台权限' : '核对权限'">
    @if (reason(); as text) {
      <p role="alert">{{ text }}</p>
      <p>
        已经退出登录。
        @if (notMember()) {
          需要使用后台时，请联系管理员把你的账号加为成员，再重新登录。
        }
      </p>
      <a class="btn btn-primary self-start" routerLink="/login">换个账号登录</a>
    } @else {
      <p role="status">正在核对权限…</p>
    }
  </app-public-page>`
})
export default class NoAccessPage {
  private readonly account = inject(ConsoleAccount);
  private readonly console = inject(CONSOLE_SESSION);
  private readonly router = inject(Router);
  /** 被拒绝的原因，确实退出之后才有。 */
  readonly reason = signal('');
  /** 账号本身没问题，只是还没加为成员。平台或数据库拒绝的，加为成员也没有用。 */
  readonly notMember = signal(false);

  constructor() {
    void this.decide();
  }

  /** 刷新或从收藏打开时，会话还没恢复，角色也没核对过，要先等它们。 */
  private async decide(): Promise<void> {
    const { session } = this.console;
    const installation = await this.console.load().catch(() => null);
    await session.initialize().catch(() => undefined);
    // 登录预发环境不查后台角色
    if (!installation?.preview) await this.account.ready();
    if (!session.user || this.account.role() !== null) {
      // 没登录、有权限或一时核对不出来，都不能在这里下结论：回后台，由登录守卫和页面的门接着处理
      await this.router.navigateByUrl('/', { replaceUrl: true });
      return;
    }
    // 退出会清掉账号信息，先记下原因
    const refusal = this.account.refusal();
    // 先清本机的会话再发请求：请求失败时人已经退出了，只是服务器上的续期凭据还在
    await session.logout().catch((error: unknown) => {
      if (session.user) throw error;
    });
    this.notMember.set(!refusal);
    this.reason.set(refusal || '这个账号不是后台成员。');
  }
}
