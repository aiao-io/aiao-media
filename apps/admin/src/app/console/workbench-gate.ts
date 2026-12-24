import { Component, inject } from '@angular/core';
import { RouterOutlet } from '@angular/router';
import { ConsoleAccount } from './console-account';

/** 部署上还没启用工作台时的说明。 */
@Component({
  selector: 'app-workbench-off',
  host: {
    class: 'page-host items-center justify-center gap-2 p-8 text-center',
    'data-testid': 'workbench-off',
    role: 'status'
  },
  template: `<h2 class="text-lg font-semibold">协作工作台还没有启用</h2>
    <p class="text-base-content/70 text-sm">提示词模板、成员和审核要等部署者装好工作台才能用。其他页面不受影响。</p>`
})
export class WorkbenchOff {}

/**
 * 工作台那一层路由的门：部署上还没启用工作台时说明一句，不去连命令服务。还不知道启用没有时放行，
 * 载入失败由工作台自己的页面说明。
 */
@Component({
  selector: 'app-workbench-gate',
  imports: [RouterOutlet, WorkbenchOff],
  host: { class: 'flex min-h-0 flex-1 flex-col' },
  template: `@if (account.workbench() === false) {
      <app-workbench-off />
    } @else {
      <router-outlet />
    }`
})
export class WorkbenchGate {
  readonly account = inject(ConsoleAccount);
}
