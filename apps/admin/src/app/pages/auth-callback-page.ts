import { Location } from '@angular/common';
import { Component, inject } from '@angular/core';
import { Router } from '@angular/router';
import { CONSOLE_SESSION } from '../console/console-session';
import { PublicPage } from '../console/public-page';

/** 平台统一登录的回调。地址里的一次性授权码先从地址栏去掉，再拿去换会话。 */
@Component({
  selector: 'app-auth-callback-page',
  imports: [PublicPage],
  host: { style: 'display: contents' },
  template: `<app-public-page heading="平台统一登录"><p role="status">正在验证…</p></app-public-page>`
})
export default class AuthCallbackPage {
  private readonly console = inject(CONSOLE_SESSION);
  private readonly router = inject(Router);

  constructor() {
    const callback = new URL(window.location.href);
    inject(Location).replaceState('/');
    void this.complete(callback);
  }

  private async complete(callback: URL): Promise<void> {
    try {
      await this.console.completePlatformLogin(callback);
      await this.router.navigateByUrl('/', { replaceUrl: true });
    } catch (error) {
      this.console.notice.set(error instanceof Error ? error.message : '登录没有完成，请重新登录。');
      await this.router.navigateByUrl('/login', { replaceUrl: true });
    }
  }
}
