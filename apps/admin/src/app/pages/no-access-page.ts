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
  template: `<app-public-page heading="没有后台权限">
    <p role="alert">{{ reason() || '这个账号不是后台成员。' }}</p>
    <p>已经退出登录。需要使用后台时，请联系管理员把你的账号加为成员，再重新登录。</p>
    <a class="btn btn-primary self-start" routerLink="/login">换个账号登录</a>
  </app-public-page>`
})
export default class NoAccessPage {
  readonly reason = signal('');

  constructor() {
    const account = inject(ConsoleAccount);
    const { session } = inject(CONSOLE_SESSION);
    // 退出会清掉账号信息，先记下原因
    this.reason.set(account.refusal());
    if (account.role() === null) void session.logout();
    // 有权限的人直接打开这个地址：回到后台，不能把他退出
    else if (session.user) void inject(Router).navigateByUrl('/', { replaceUrl: true });
  }
}
