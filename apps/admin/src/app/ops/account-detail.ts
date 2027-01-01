import { NgTemplateOutlet } from '@angular/common';
import {
  afterNextRender,
  ChangeDetectionStrategy,
  Component,
  computed,
  effect,
  ElementRef,
  inject,
  Injector,
  output,
  signal,
  untracked,
  viewChild
} from '@angular/core';
import { FormsModule } from '@angular/forms';
import { focusOnOpen } from './detail-focus';
import { accountRole, formatCount, formatDelta, formatZonedTime, personLabel } from './ops-format';
import { OpsCopyIdComponent, OpsFailureComponent, OpsPagerComponent } from './ops-ui';
import { loginRestricted, MAX_REASON, UsersStore, validReason, type CreditDirection } from './users.store';

type AccountForm = CreditDirection | 'state';

/** 选中账号的资料、积分调整、停用与流水。表格画在画布上，这里用文字写出全部字段。 */
@Component({
  selector: 'app-ops-account-detail',
  imports: [FormsModule, NgTemplateOutlet, OpsCopyIdComponent, OpsFailureComponent, OpsPagerComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'border-base-300 rounded-box flex min-w-0 flex-col gap-5 border p-4' },
  templateUrl: './account-detail.html'
})
export class AccountDetailComponent {
  private readonly injector = inject(Injector);
  private readonly title = viewChild<ElementRef<HTMLElement>>('title');
  private readonly noticeBox = viewChild<ElementRef<HTMLElement>>('noticeBox');
  private readonly firstField = viewChild<ElementRef<HTMLElement>>('firstField');
  private readonly reasonInput = viewChild<ElementRef<HTMLElement>>('reasonInput');
  protected readonly store = inject(UsersStore);
  protected readonly maxReason = MAX_REASON;
  protected readonly count = formatCount;
  protected readonly delta = formatDelta;
  protected readonly time = formatZonedTime;
  protected readonly person = personLabel;
  protected readonly role = accountRole;
  protected readonly form = signal<AccountForm | null>(null);
  protected readonly amount = signal<number | null>(null);
  protected readonly reason = signal('');
  protected readonly direction = computed(() => {
    const form = this.form();
    return form === 'state' ? null : form;
  });
  protected readonly restricted = computed(() => {
    const user = this.store.user();
    return user !== null && loginRestricted(user);
  });
  protected readonly amountError = computed(() => {
    const direction = this.direction();
    return direction ? this.store.creditError(direction, this.amount()) : '';
  });
  protected readonly preview = computed(() => {
    const balance = this.store.balance();
    const amount = this.amount();
    if (!balance || amount === null) return '填写数量后显示调整后的余额。';
    const delta = this.direction() === 'deduct' ? -amount : amount;
    const change = (value: number) => `${formatCount(value)} → ${formatCount(value + delta)}`;
    return `余额 ${change(balance.balance)}，可用 ${change(balance.available)}`;
  });
  protected readonly reasonReady = computed(() => !this.store.busy() && validReason(this.reason()));
  protected readonly creditsReady = computed(
    () => this.reasonReady() && this.amount() !== null && this.amountError() === ''
  );
  readonly closed = output();

  constructor() {
    const target = computed(() => this.store.user()?.id ?? null);
    focusOnOpen(target, this.title);
    effect(() => {
      target();
      untracked(() => this.reset());
    });
    effect(() => {
      if (this.store.completed()) untracked(() => this.reset());
    });
    // 结果写在面板顶部，提交按钮在下面，成功后按钮还会消失，所以每次有新结果都把焦点移过去
    effect(() => {
      if (this.store.notice()) untracked(() => this.focus(this.noticeBox));
    });
  }

  protected toggle(form: AccountForm): void {
    const next = this.form() === form ? null : form;
    this.reset();
    this.form.set(next);
    if (next) this.focus(next === 'state' ? this.reasonInput : this.firstField);
  }

  protected submitCredits(): void {
    const direction = this.direction();
    const amount = this.amount();
    if (direction && amount !== null && this.creditsReady()) void this.store.adjust(direction, amount, this.reason());
  }

  protected submitState(disabled: boolean): void {
    if (this.reasonReady()) void this.store.setDisabled(disabled, this.reason());
  }

  private reset(): void {
    this.form.set(null);
    this.amount.set(null);
    this.reason.set('');
  }

  private focus(target: () => ElementRef<HTMLElement> | undefined): void {
    afterNextRender(() => target()?.nativeElement.focus(), { injector: this.injector });
  }
}
