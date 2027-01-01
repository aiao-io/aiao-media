import { ChangeDetectionStrategy, Component, computed, inject, signal, viewChild } from '@angular/core';
import { FormsModule } from '@angular/forms';
import type { ConsoleUserQuery } from '../product-client-console';
import { AccountDetailComponent } from './account-detail';
import { accountRole, formatCount, formatTime, timezoneLabel } from './ops-format';
import { OpsSession } from './ops-session';
import { OpsTableComponent, type OpsColumn, type OpsRow } from './ops-table';
import { OpsPageComponent } from './ops-ui';
import { UsersStore } from './users.store';

/** 用户与积分（/users）。 */
@Component({
  selector: 'app-users-page',
  imports: [AccountDetailComponent, FormsModule, OpsPageComponent, OpsTableComponent],
  providers: [OpsSession, UsersStore],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { style: 'display: contents' },
  templateUrl: './users-page.html'
})
export default class UsersPage {
  protected readonly table = viewChild.required(OpsTableComponent);
  protected readonly store = inject(UsersStore);
  protected readonly timezone = timezoneLabel();
  protected readonly text = signal('');
  protected readonly status = signal<ConsoleUserQuery['status']>('');
  protected readonly columns: readonly OpsColumn[] = [
    { field: 'account', title: '邮箱（名称）', width: 280 },
    { field: 'available', title: '可用积分' },
    { field: 'access', title: '媒体访问' },
    { field: 'role', title: '角色' },
    { field: 'registered', title: '注册时间', width: 180 },
    { field: 'signedIn', title: '最近登录', width: 180 }
  ];
  protected readonly rows = computed<OpsRow[]>(() =>
    (this.store.users.view()?.data.rows ?? []).map(user => ({
      id: user.id,
      account: user.displayName ? `${user.email ?? user.id}（${user.displayName}）` : (user.email ?? user.id),
      available: formatCount(user.available),
      access: user.disabled ? '已停用' : '正常',
      role: accountRole(user),
      registered: formatTime(user.createdAt),
      signedIn: formatTime(user.lastSignInAt, '从未登录')
    }))
  );

  protected search(): void {
    void this.store.users.search({ search: this.text(), status: this.status() });
  }
}
