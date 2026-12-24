import { Component, inject } from '@angular/core';
import { AdminPlatformConfigComponent } from '../admin-platform-config';
import { CONSOLE_ACCESS } from '../ops/console-access';

/** 媒体平台与能力。 */
@Component({
  selector: 'app-platforms-page',
  imports: [AdminPlatformConfigComponent],
  host: { class: 'page-host overflow-auto' },
  template: `<app-admin-platform-config [client]="access.client" (denied)="access.check()" />`
})
export default class PlatformsPage {
  readonly access = inject(CONSOLE_ACCESS);
}
