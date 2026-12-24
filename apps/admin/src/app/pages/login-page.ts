import { Location } from '@angular/common';
import { Component, DestroyRef, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { ActivatedRoute, Router } from '@angular/router';
import { CONSOLE_SESSION } from '../console/console-session';
import { PublicPage, submit } from '../console/public-page';
import { keepReturnAddress, returnTarget, type ReturnAddress } from '../console/return-address';
import { pageAddress } from '../shell/page-address';

/**
 * 登录页（后台外壳之外）。协作包自带的是邮箱验证码登录，媒体用邮箱密码或平台统一登录，所以自己写。
 *
 * @remarks 独立部署登录成功后整页载入 `redirect` 指向的后台地址：页面按新账号重新启动，打开它自己的本机库，不沿用登录之前的。
 * 联合部署的登录状态只在内存里，整页载入会丢，只能站内跳转。
 */
@Component({
  selector: 'app-login-page',
  imports: [FormsModule, PublicPage],
  host: { style: 'display: contents' },
  template: `<app-public-page [message]="message()" heading="管理员登录">
    @if (!console.installation()) {
      <p role="status">{{ busy() ? '正在检查安装状态…' : '无法读取安装状态。' }}</p>
      <button class="btn self-start" [disabled]="busy()" (click)="check()" type="button">重新检查</button>
    } @else if (offline()) {
      <p role="status">现在连不上账号服务，联网后才能登录。这台设备上没推送的修改都还在。</p>
      <button class="btn self-start" [disabled]="busy()" (click)="check()" type="button">重新检查</button>
    } @else if (console.installation()?.sso) {
      <button class="btn btn-primary self-start" [disabled]="busy()" (click)="startPlatformLogin()" type="button">
        前往平台统一登录
      </button>
    } @else {
      <form class="contents" #form="ngForm" (ngSubmit)="form.valid && signIn()">
        <fieldset class="flex flex-col gap-4" [disabled]="busy()">
          <label class="flex flex-col gap-1 text-sm">
            邮箱
            <input
              class="input w-full"
              [(ngModel)]="email"
              autocomplete="username"
              name="email"
              required
              type="email"
            />
          </label>
          <label class="flex flex-col gap-1 text-sm">
            密码
            <input
              class="input w-full"
              [(ngModel)]="password"
              autocomplete="current-password"
              name="password"
              required
              type="password"
            />
          </label>
          <button class="btn btn-primary self-start" [disabled]="form.invalid" type="submit">
            {{ busy() ? '正在验证…' : '登录后台' }}
          </button>
        </fieldset>
      </form>
    }
  </app-public-page>`
})
export default class LoginPage {
  private readonly router = inject(Router);
  private readonly route = inject(ActivatedRoute);
  private readonly location = inject(Location);
  private left = false;
  readonly console = inject(CONSOLE_SESSION);
  readonly busy = signal(false);
  readonly message = signal('');
  /** 没连上账号服务：填了也登录不了。断网打开、本机的登录又过期时停在这里。 */
  readonly offline = signal(false);
  email = '';
  password = '';

  constructor() {
    const { session, notice } = this.console;
    const notes = notice();
    notice.set('');
    // 别的标签页登录了，这一页也接着往下走
    const follow = () => this.leaveWhenSignedIn();
    const recheck = () => void this.check();
    session.addEventListener('identity', follow);
    window.addEventListener('online', recheck);
    inject(DestroyRef).onDestroy(() => {
      session.removeEventListener('identity', follow);
      window.removeEventListener('online', recheck);
    });
    void this.check().then(() => {
      if (notes && !this.message()) this.message.set(notes);
    });
  }

  check(): Promise<void> {
    return submit(this, async () => {
      const { status } = await this.console.load();
      if (!status.initialized) {
        await this.router.navigateByUrl('/install');
        return;
      }
      const { session } = this.console;
      await session.initialize();
      if (!session.online) await session.reconnect();
      this.offline.set(!session.online);
      this.leaveWhenSignedIn();
    });
  }

  signIn(): Promise<void> {
    return submit(this, async () => {
      await this.console.signIn(this.email, this.password);
      this.password = '';
      this.leaveWhenSignedIn();
    });
  }

  startPlatformLogin(): Promise<void> {
    return submit(this, async () => {
      const address = await this.console.startPlatformLogin();
      // 平台只认登记过的回调地址，带不了要去的页面
      keepReturnAddress(this.returnAddress());
      pageAddress.leave(address);
    });
  }

  private leaveWhenSignedIn(): void {
    const { user } = this.console.session;
    if (this.left || !user) return;
    this.left = true;
    const target = returnTarget(this.returnAddress(), user.id);
    if (this.console.installation()?.sso) void this.router.navigateByUrl(target, { replaceUrl: true });
    else pageAddress.open(target);
  }

  private returnAddress(): ReturnAddress {
    const { leftBy } = (this.location.getState() ?? {}) as { leftBy?: string };
    return { path: this.route.snapshot.queryParamMap.get('redirect'), leftBy };
  }
}
