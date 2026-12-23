import { Component, inject, signal } from '@angular/core';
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
    void this.open();
  }

  async logout(): Promise<void> {
    await this.console.session.logout();
    await this.router.navigateByUrl('/login');
  }

  private async open(): Promise<void> {
    const { session } = this.console;
    const installation = await this.console.load().catch(() => null);
    await session.initialize().catch(() => undefined);
    if (installation?.preview && session.user) this.email.set(session.user.email);
    else await this.router.navigateByUrl(installation && !installation.preview ? '/' : '/login', { replaceUrl: true });
  }
}
