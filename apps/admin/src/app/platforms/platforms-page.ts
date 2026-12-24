import { Component, inject } from '@angular/core';
import { CONSOLE_ACCESS } from '../ops/console-access';
import { AdminPlatformConfigComponent } from './admin-platform-config';

/** 媒体平台与能力。 */
@Component({
  selector: 'app-platforms-page',
  imports: [AdminPlatformConfigComponent],
  host: { class: 'page-host overflow-auto' },
  template: `<app-admin-platform-config [client]="client" />`
})
export default class PlatformsPage {
  readonly client = inject(CONSOLE_ACCESS).client;
}
