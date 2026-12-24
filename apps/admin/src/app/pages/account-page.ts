import { Component, DestroyRef, effect, inject, untracked } from '@angular/core';
import { AdminAccount } from '../admin-account';
import { AdminAccountState } from '../admin-account-state';
import { ConsoleAccount } from '../console/console-account';
import { CONSOLE_ACCESS } from '../ops/console-access';

/** 当前管理员的账户资料。 */
@Component({
  selector: 'app-account-page',
  imports: [AdminAccount],
  host: { class: 'page-host overflow-auto' },
  template: `@if (identity(); as user) {
    <app-admin-account [client]="client" [state]="state" [user]="user" />
  }`
})
export default class AccountPage {
  private readonly access = inject(CONSOLE_ACCESS);
  readonly client = this.access.client;
  readonly identity = this.access.identity;
  readonly state = new AdminAccountState(this.client, () => void this.access.check());

  constructor() {
    const account = inject(ConsoleAccount);
    effect(() => {
      const profile = this.state.profile();
      if (profile) account.displayName.set(profile.displayName);
    });
    effect(() => {
      const userId = this.identity()?.id ?? null;
      untracked(() => void this.state.connect(userId));
    });
    inject(DestroyRef).onDestroy(() => void this.state.connect(null));
  }
}
