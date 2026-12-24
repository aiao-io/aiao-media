import { Component, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { Router } from '@angular/router';
import { CONSOLE_SESSION } from '../console/console-session';
import { requestInstallation } from '../console/installation';
import { PublicPage, submit } from '../console/public-page';

/** 首次安装：连接账号服务、设置第一名管理员。装好之后这个地址转到登录页。 */
@Component({
  selector: 'app-install-page',
  imports: [FormsModule, PublicPage],
  host: { style: 'display: contents' },
  templateUrl: './install-page.html'
})
export default class InstallPage {
  private readonly router = inject(Router);
  readonly console = inject(CONSOLE_SESSION);
  readonly busy = signal(false);
  readonly message = signal('');
  readonly form = {
    email: '',
    password: '',
    confirmation: '',
    bootstrapSecret: '',
    supabaseUrl: '',
    anonKey: '',
    serviceRoleKey: ''
  };

  constructor() {
    void this.check();
  }

  check(): Promise<void> {
    return submit(this, async () => {
      const { status } = await this.console.reload();
      if (status.initialized) await this.router.navigateByUrl('/login', { replaceUrl: true });
    });
  }

  async initialize(): Promise<void> {
    if (this.form.password !== this.form.confirmation) {
      this.message.set('两次输入的密码不一致。');
      return;
    }
    await submit(this, async () => {
      const { email, password, bootstrapSecret, supabaseUrl, anonKey, serviceRoleKey } = this.form;
      await requestInstallation({
        email,
        password,
        bootstrapSecret,
        ...(this.console.installation()?.status.managed ? {} : { supabaseUrl, anonKey, serviceRoleKey })
      });
      this.form.password = this.form.confirmation = this.form.bootstrapSecret = this.form.serviceRoleKey = '';
      await this.console.reload();
      this.console.notice.set('初始化完成，请使用管理员账号登录。');
      await this.router.navigateByUrl('/login', { replaceUrl: true });
    });
  }
}
