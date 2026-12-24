import { Component, DestroyRef, inject, signal } from '@angular/core';
import { Router } from '@angular/router';
import { CONSOLE_SESSION } from '../console/console-session';
import { PublicPage } from '../console/public-page';

/** 联合部署的登录预发环境：只证明平台管理员身份能换成媒体的会话，不开放后台。 */
@Component({
  selector: 'app-preview-page',
  imports: [PublicPage],
  host: { style: 'display: contents' },
  template: `@if (email(); as address) {
    <app-public-page heading="平台管理员身份已验证">
      <p>{{ address }}</p>
      <p>当前是登录预发环境，暂未开放媒体后台操作。</p>
      <button class="btn self-start" (click)="logout()" type="button">退出后台会话</button>
    </app-public-page>
  }`
})
export default class PreviewPage {
  private readonly console = inject(CONSOLE_SESSION);
  private readonly router = inject(Router);
  readonly email = signal('');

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

  private async open(): Promise<void> {
    const { session } = this.console;
    const installation = await this.console.load().catch(() => null);
    await session.initialize().catch(() => undefined);
    this.email.set((installation?.preview && session.user?.email) || '');
    if (!this.email())
      await this.router.navigateByUrl(installation && !installation.preview ? '/' : '/login', { replaceUrl: true });
  }
}
