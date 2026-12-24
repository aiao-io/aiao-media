import './app/shell/package-setup';

import { provideAdminShell } from '@aiao/rx-admin-angular';
import { provideI18n } from '@aiao/rx-i18n-angular';
import { provideBrowserGlobalErrorListeners } from '@angular/core';
import { bootstrapApplication } from '@angular/platform-browser';
import { provideRouter, withEnabledBlockingInitialNavigation, withRouterConfig } from '@angular/router';
import { App } from './app/app';
import { routes } from './app/app.routes';
import { provideConsole } from './app/console/console-session';
import { bindWorkbenchDescription } from './app/i18n/workbench-i18n';
import { prepareOffline } from './app/shell/offline-shell';
import { workbenchShell } from './app/shell/workbench-shell';

const stopDescription = bindWorkbenchDescription(workbenchShell.i18n, document);
void bootstrapApplication(App, {
  providers: [
    provideBrowserGlobalErrorListeners(),
    // 离开拦截（ADMIN-US-237 AC#8、ADMIN-US-238 AC#4）拦下浏览器后退时，按历史记录的位置把地址退回原页面
    provideRouter(
      routes,
      withEnabledBlockingInitialNavigation(),
      withRouterConfig({ canceledNavigationResolution: 'computed' })
    ),
    provideI18n(workbenchShell.i18n),
    provideAdminShell(workbenchShell),
    provideConsole()
  ]
})
  .then(app => {
    app.onDestroy(() => {
      stopDescription();
      workbenchShell.destroy();
    });
    return prepareOffline();
  })
  .catch(error => console.error(error));
