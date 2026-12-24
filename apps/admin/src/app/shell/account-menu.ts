import {
  afterNextRender,
  Component,
  DestroyRef,
  effect,
  ElementRef,
  inject,
  Injector,
  input,
  untracked,
  viewChild
} from '@angular/core';
import { mountAccount } from '@rx-admin-template/collaboration/auth';
import { appConfig } from '../app-config';
import { ConsoleAccount } from '../console/console-account';
import { pageAddress } from './page-address';
import { workbenchShell } from './workbench-shell';

/**
 * 当前账号与设备数据入口：顶栏右侧与侧栏底部各挂一个（顶栏只显示头像，D-26），名称、邮箱与登录状态、「账户详情」、「此设备上的数据」（ADMIN-US-234）与
 * 退出账号；本机工作台库已下线，没有本机数据的入口（ADMIN-US-267）。侧栏模式显示当前账号，菜单向上展开。
 */
@Component({
  selector: 'app-account-menu',
  template: '<span #host [class.workbench-account-trigger]="sidebar()"></span>',
  host: { style: 'display: contents' }
})
export class AccountMenu {
  private readonly host = viewChild.required<ElementRef<HTMLSpanElement>>('host');
  /** 侧栏模式：挂载选项按侧栏布局，触发器带侧栏样式。 */
  readonly sidebar = input(false);
  constructor() {
    const destroy = inject(DestroyRef);
    const injector = inject(Injector);
    const account = inject(ConsoleAccount);
    afterNextRender(() => {
      const dispose = mountAccount(this.host().nativeElement, {
        placement: this.sidebar() ? 'sidebar' : 'header',
        translate: (key, values) => workbenchShell.i18n.t(key, values),
        subscribeLanguage: listener => {
          const sub = workbenchShell.i18n.changes$.subscribe(listener);
          return () => sub.unsubscribe();
        },
        displayName: () => account.displayName(),
        subscribeDisplayName: listener => {
          const redraw = effect(
            () => {
              account.displayName();
              account.role();
              untracked(listener);
            },
            { injector }
          );
          return () => redraw.destroy();
        },
        // 账户页只给管理员，见 console-pages
        links: () => (account.role() === 'admin' ? [{ label: '账户详情', url: '/account' }] : []),
        navigate: url => workbenchShell.navigate(url),
        currentUrl: () => pageAddress.current(),
        // 长期未推送提醒的阈值天数（ADMIN-US-234 AC#8）
        staleDays: appConfig.staleUnpushedDays,
        // 「此设备上的数据」（ADMIN-US-234）：工作台库的移除入口按需加载，不进首屏
        deviceData: {
          teamDatabase: () => import('../rx/team-database').then(module => module.createTeamDatabase)
        }
      });
      destroy.onDestroy(dispose);
    });
  }
}
