import { Component, computed, effect, inject, untracked } from '@angular/core';
import { toSignal } from '@angular/core/rxjs-interop';
import { NavigationEnd, Router, RouterOutlet } from '@angular/router';
import { roleLabel } from '@rx-admin-template/collaboration/auth';
import { filter, map } from 'rxjs';
import { ConsoleAccount } from './console-account';
import { CONSOLE_PAGES } from './console-pages';
import { WorkbenchOff } from './workbench-gate';

/**
 * 普通页面的门：角色不够，或者页面要用到还没启用的工作台时，内容区说明原因，地址不变，页面本身不创建，也就不会去读数据。
 * 已经被工作台里的页面替代的，转到新地址；要等账号核对完才知道，所以放在这里，不放在路由表里。
 * 门只决定显示什么，能不能读写由数据库函数判断。
 */
@Component({
  selector: 'app-console-gate',
  imports: [RouterOutlet, WorkbenchOff],
  host: { class: 'flex min-h-0 flex-1 flex-col', 'data-testid': 'console-gate' },
  template: `@if (account.role() === undefined) {
      <div class="page-host items-center justify-center gap-3 p-8">
        @if (account.failure()) {
          @if (account.unreachable() && page(); as page) {
            <h2 class="text-lg font-semibold">「{{ page.menu.label }}」要联网才能打开</h2>
          }
          <p role="alert">{{ account.failure() }}</p>
          <button class="btn btn-sm" (click)="account.check()" type="button">重试</button>
        } @else {
          <p role="status">正在核对权限…</p>
        }
      </div>
    } @else if (replacement()) {
      <p class="page-host items-center justify-center p-8" role="status">正在打开新的页面…</p>
    } @else if (refused(); as page) {
      <div
        class="page-host items-center justify-center gap-2 p-8 text-center"
        data-testid="console-refused"
        role="alert"
      >
        <h2 class="text-lg font-semibold">没有权限打开「{{ page.menu.label }}」</h2>
        <p class="text-base-content/70 text-sm">需要{{ label(page.role) }}角色。要用这个页面，请联系工作台的管理员。</p>
      </div>
    } @else if (page()?.workbench && account.workbench() === false) {
      <app-workbench-off />
    } @else {
      <router-outlet />
    }`
})
export class ConsoleGate {
  private readonly router = inject(Router);
  private readonly url = toSignal(
    this.router.events.pipe(
      filter(event => event instanceof NavigationEnd),
      map(event => event.urlAfterRedirects)
    ),
    { initialValue: this.router.url }
  );
  readonly account = inject(ConsoleAccount);
  readonly label = roleLabel;
  readonly page = computed(() => {
    const segment = this.url().split(/[/?#]/)[1];
    return CONSOLE_PAGES.find(item => item.segment === segment);
  });
  readonly replacement = computed(() => (this.account.capabilities() ? this.page()?.replacedBy : undefined));
  readonly refused = computed(() => {
    const page = this.page();
    return page && this.account.role() !== page.role ? page : null;
  });

  constructor() {
    effect(() => {
      const url = this.replacement();
      if (url) untracked(() => void this.router.navigateByUrl(url, { replaceUrl: true }));
    });
  }
}
