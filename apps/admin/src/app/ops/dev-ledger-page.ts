import type { BillingOverview, BillingPack } from '@aiao-media/api-contracts';
import { ChangeDetectionStrategy, Component, computed, effect, inject, signal, untracked } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { OpsSession } from './ops-session';
import { OpsFailureComponent, OpsPageComponent } from './ops-ui';
import { injectRemoteList } from './remote-list';

/** 测试账本（/dev-ledger）。只读写本机的隔离支付环境，正式部署没有这个入口。 */
@Component({
  selector: 'app-dev-ledger-page',
  imports: [FormsModule, OpsFailureComponent, OpsPageComponent],
  providers: [OpsSession],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { style: 'display: contents' },
  templateUrl: './dev-ledger-page.html'
})
export default class DevLedgerPage {
  private readonly session = inject(OpsSession);
  private readonly client = this.session.access.client;
  protected readonly currencies = ['usd', 'eur', 'cny', 'gbp', 'hkd'];
  protected readonly credits = signal<number | null>(null);
  protected readonly amount = signal<number | null>(null);
  protected readonly currency = signal('usd');
  protected readonly note = signal('');
  protected readonly busy = signal(false);
  protected readonly notice = signal('');
  protected readonly ledger = injectRemoteList({
    limit: 1,
    query: 'admin' as const,
    // 只有归属账号确定之后才会读取，这里一定有值
    load: async query => (await this.client.billing(this.session.owner()!, query)) as BillingOverview
  });
  protected readonly priceReady = computed(
    () => !this.busy() && !!this.credits() && !!this.amount() && this.note().trim().length >= 2
  );
  protected readonly refundReady = computed(() => !this.busy() && this.note().trim().length >= 4);

  constructor() {
    effect(() => {
      const pack = this.ledger.view()?.data.pack;
      untracked(() => {
        this.credits.set(pack?.credits ?? null);
        this.amount.set(pack?.amount ?? null);
        this.currency.set(pack?.currency ?? 'usd');
        this.note.set('');
        this.notice.set('');
      });
    });
  }

  protected price({ currency, amount }: BillingPack): string {
    return `${currency.toUpperCase()} ${(amount / 100).toFixed(2)}`;
  }

  protected async savePrice(): Promise<void> {
    if (!this.priceReady()) return;
    const pack = { credits: this.credits(), amount: this.amount(), currency: this.currency() };
    await this.write('admin/price', { pack, note: this.note().trim() });
  }

  protected async refund(orderId: string, price: string): Promise<void> {
    if (!this.refundReady()) return;
    const note = this.note().trim();
    const confirmed = await this.session.confirm({
      title: '确认全额退款',
      description: '会先冻结这笔订单的测试积分，再向支付测试环境申请退款。',
      facts: [
        { label: '订单', value: orderId },
        { label: '金额', value: price },
        { label: '原因', value: note }
      ],
      action: `退款 ${price}`,
      danger: true
    });
    if (confirmed) await this.write('admin/refund', { orderId, note });
  }

  private async write(path: 'admin/price' | 'admin/refund', payload: unknown): Promise<void> {
    const owner = this.session.owner();
    if (!owner || this.busy()) return;
    this.busy.set(true);
    this.notice.set('');
    try {
      await this.client.billing(owner, path, payload);
      if (this.session.owner() === owner) await this.ledger.reload();
    } catch (error) {
      if (this.session.owner() !== owner) return;
      const failure = this.session.fail(error);
      this.notice.set(
        failure.unsettled ? `${failure.message}这次操作可能已经生效，请先刷新测试账本核对。` : failure.message
      );
    } finally {
      this.busy.set(false);
    }
  }
}
