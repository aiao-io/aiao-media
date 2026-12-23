import { Component, effect, inject, input } from '@angular/core';
import { Title } from '@angular/platform-browser';
import { appConfig } from '../app-config';

/** 登录、安装这些公开页面共用的外框：居中的一张卡片，不带后台外壳。 */
@Component({
  selector: 'app-public-page',
  host: { class: 'bg-base-200 text-base-content block min-h-full overflow-auto' },
  template: `<main class="mx-auto flex min-h-dvh max-w-2xl flex-col justify-center gap-6 p-6">
    <header>
      <p class="text-base-content/70 text-xs tracking-widest">AIAO MEDIA / ADMIN</p>
      <h1 class="text-2xl font-semibold">后台管理</h1>
    </header>
    @if (message()) {
      <p class="alert alert-info alert-soft text-base-content" role="status">{{ message() }}</p>
    }
    <section class="card bg-base-100 border-base-300 border" [attr.aria-label]="heading()">
      <div class="card-body gap-4">
        <h2 class="card-title">{{ heading() }}</h2>
        <ng-content />
      </div>
    </section>
  </main>`
})
export class PublicPage {
  readonly heading = input.required<string>();
  /** 上一步的结果或失败原因，显示在卡片上方。 */
  readonly message = input('');

  constructor() {
    const title = inject(Title);
    // 外壳不在时没人管页面标题，退出后不能留着上一页的
    effect(() => title.setTitle(`${this.heading()} · ${appConfig.brandTitle}`));
  }
}

/** 公开页面上提交一次操作：同时只有一个，失败时把原因写进提示。 */
export async function submit(
  page: { busy: { (): boolean; set(value: boolean): void }; message: { set(value: string): void } },
  operation: () => Promise<void>
): Promise<void> {
  if (page.busy()) return;
  page.busy.set(true);
  page.message.set('');
  try {
    await operation();
  } catch (error) {
    page.message.set(error instanceof Error ? error.message : '请求失败，请重试。');
  } finally {
    page.busy.set(false);
  }
}
