import { Component, DestroyRef, inject, signal } from '@angular/core';
import { Router } from '@angular/router';
import { CONSOLE_SESSION } from '../console/console-session';
import { PublicPage } from '../console/public-page';
import { isDenied } from '../ops/console-access';

/**
 * 联合部署的登录预发环境：只证明平台管理员身份能换成媒体的会话，不开放后台。
 *
 * @remarks 登录存在本机，恢复出来的会话不能说明权限还在，所以每次打开都向平台核对，核对过才显示账号。
 */
@Component({
  selector: 'app-preview-page',
  imports: [PublicPage],
  host: { style: 'display: contents' },
  template: `<app-public-page [heading]="email() ? '平台管理员身份已验证' : '核对权限'" [message]="message()">
    @if (email(); as address) {
      <p>{{ address }}</p>
      <p>当前是登录预发环境，暂未开放媒体后台操作。</p>
      <button class="btn self-start" (click)="logout()" type="button">退出后台会话</button>
    } @else if (message()) {
      <p>现在核对不了平台权限。</p>
      <button class="btn self-start" (click)="open()" type="button">重试</button>
    } @else {
      <p role="status">正在核对权限…</p>
    }
  </app-public-page>`
})
export default class PreviewPage {
  private readonly console = inject(CONSOLE_SESSION);
  private readonly router = inject(Router);
  private turn = 0;
  readonly email = signal('');
  readonly message = signal('');

  constructor() {
    const { session } = this.console;
    // 会话在别的标签页退出或换了账号时，外壳不管公开页面，这里自己跟着变
    const follow = () => void this.open();
    session.addEventListener('identity', follow);
    inject(DestroyRef).onDestroy(() => session.removeEventListener('identity', follow));
    void this.open();
  }

  /** 退出之后去登录页由 {@link PreviewPage.open} 处理，和在别的标签页退出一样。 */
  logout(): Promise<void> {
    return this.console.session.logout();
  }

  async open(): Promise<void> {
    const turn = ++this.turn;
    this.email.set('');
    this.message.set('');
    const { session, notice } = this.console;
    const installation = await this.console.load().catch(() => null);
    await session.initialize().catch(() => undefined);
    // 恢复会话时身份变了，已经重新开始了一次
    if (turn !== this.turn) return;
    const { user } = session;
    if (!installation?.preview || !user) {
      await this.router.navigateByUrl(installation && !installation.preview ? '/' : '/login', { replaceUrl: true });
      return;
    }
    const failure = await this.console.authorization().then(
      () => null,
      (error: unknown) => error as Error
    );
    // 核对期间换了账号或退出了，这个结果不是当前账号的
    if (turn !== this.turn) return;
    if (!failure) this.email.set(user.email);
    else if (isDenied(failure)) {
      // 登录页显示原因；退出引出的身份变化会再走一次这里，带去登录页
      notice.set(failure.message);
      await this.logout();
    } else this.message.set(failure.message);
  }
}
