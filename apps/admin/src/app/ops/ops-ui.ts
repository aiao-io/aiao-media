import { ChangeDetectionStrategy, Component, computed, inject, input, signal } from '@angular/core';
import { OpsSession } from './ops-session';
import type { RemoteList } from './remote-list';

/** 运营页面的标题和权限判断。没有管理员权限时不显示内容，页面里的列表也不会发请求。 */
@Component({
  selector: 'app-ops-page',
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'bg-base-100 text-base-content flex h-full flex-col gap-4 overflow-auto p-4' },
  template: `
    <header>
      <h2 class="text-lg font-semibold">{{ heading() }}</h2>
      <p class="text-base-content/70 mt-1 text-sm">{{ description() }}</p>
    </header>
    @if (session.owner()) {
      <ng-content />
    } @else if (session.refused(); as message) {
      <div class="alert alert-warning alert-soft text-base-content" role="alert">
        <span>{{ message }}页面上的内容已经清空。</span>
        <button class="btn btn-sm" (click)="session.recheck()" type="button">重新检查</button>
      </div>
    } @else {
      <p role="status">{{ waiting() }}</p>
    }
  `
})
export class OpsPageComponent {
  protected readonly session = inject(OpsSession);
  protected readonly waiting = computed(() =>
    !this.session.access.identity() ? '请先登录。'
    : this.session.access.role() === undefined ? '正在核对权限…'
    : '没有权限：这个页面只对管理员开放。'
  );
  readonly heading = input.required<string>();
  readonly description = input.required<string>();
}

/** 读取失败的说明和重试。上一次读到的内容还在时要说明它不是最新的。 */
@Component({
  selector: 'app-ops-failure',
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { style: 'display: contents' },
  template: `
    @if (list().failure(); as failure) {
      <div class="alert alert-warning alert-soft text-base-content text-sm" role="alert">
        <span>{{ failure.message }}{{ list().view() ? '下面仍是上次读到的内容。' : '' }}</span>
        <!-- 不用 disabled：按钮正有焦点时禁用它，键盘焦点会丢 -->
        <button
          class="btn btn-sm"
          [attr.aria-disabled]="list().loading() || null"
          (click)="list().loading() || list().reload()"
          type="button"
        >
          重试
        </button>
      </div>
    }
  `
})
export class OpsFailureComponent {
  readonly list = input.required<RemoteList<unknown, unknown>>();
}

/** 页码和总数取自正在显示的那一页，翻页失败时不会跳到没读到的页码。 */
@Component({
  selector: 'app-ops-pager',
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'flex flex-wrap items-center justify-between gap-2 text-sm' },
  template: `
    <span class="text-base-content/70" role="status">{{ summary() }}</span>
    <nav class="join" [attr.aria-label]="label() + '翻页'">
      <button
        class="btn btn-sm join-item"
        [attr.aria-disabled]="page() <= 1 || list().loading() || null"
        [class.btn-disabled]="page() <= 1"
        (click)="go(-1)"
        type="button"
      >
        上一页
      </button>
      <button
        class="btn btn-sm join-item"
        [attr.aria-disabled]="page() >= list().pages() || list().loading() || null"
        [class.btn-disabled]="page() >= list().pages()"
        (click)="go(1)"
        type="button"
      >
        下一页
      </button>
    </nav>
  `
})
export class OpsPagerComponent {
  protected readonly page = computed(() => this.list().view()?.page ?? 1);
  protected readonly summary = computed(() => {
    if (this.list().loading()) return '正在读取…';
    if (!this.list().view()) return '还没有内容';
    return `第 ${this.page()} 页 / 共 ${this.list().pages()} 页，共 ${this.total()} 条`;
  });
  readonly list = input.required<RemoteList<unknown, unknown>>();
  readonly total = input.required<number>();
  readonly label = input.required<string>();

  protected go(step: number): void {
    const target = this.page() + step;
    if (this.list().loading() || target < 1 || target > this.list().pages()) return;
    void this.list().go(target);
  }
}

/** 完整标识和复制按钮。表格画在画布上选不中文字，要复制的内容都放在详情里。 */
@Component({
  selector: 'app-ops-copy-id',
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'inline-flex flex-wrap items-center gap-2' },
  template: `
    <code class="text-xs break-all">{{ value() }}</code>
    <button class="btn btn-ghost btn-xs" [attr.aria-label]="'复制' + label()" (click)="copy()" type="button">
      复制
    </button>
    <span class="text-base-content/70 text-xs" role="status">{{ result() }}</span>
  `
})
export class OpsCopyIdComponent {
  protected readonly result = signal('');
  readonly value = input.required<string>();
  readonly label = input.required<string>();

  protected async copy(): Promise<void> {
    // 浏览器不给剪贴板权限时，文字仍然可以手动选中
    const copied = await navigator.clipboard.writeText(this.value()).then(
      () => true,
      () => false
    );
    this.result.set(copied ? '已复制' : '没有复制成功，请手动选中');
  }
}
