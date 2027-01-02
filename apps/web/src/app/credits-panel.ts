import {
  localBillingPreview,
  type BillingAccount,
  type BillingPack,
  type CreditSnapshot
} from '@aiao-media/api-contracts';
import { ChangeDetectionStrategy, Component, effect, input, signal, untracked } from '@angular/core';
import type { ProductClient } from './product-client';

@Component({
  selector: 'app-credits-panel',
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <section aria-label="平台积分">
      <h3>平台积分</h3>
      @if (snapshot(); as value) {
        <p>
          可用积分 {{ value.account.available }} · 余额 {{ value.account.balance }} · 预占 {{ value.account.reserved }}
        </p>
        <p>结果一取回就扣积分，重新取回不重复扣。生成失败或没有取回的不扣积分。</p>
        <ul>
          @for (entry of value.entries; track entry.id) {
            <li>
              {{ entry.created_at }} · {{ entry.source === 'admin' ? '后台调整' : '生成消费' }} {{ entry.delta }} · 余额
              {{ entry.balance_after }} · {{ entry.reason }} · {{ entry.request_id }}
            </li>
          } @empty {
            <li>暂无积分流水</li>
          }
        </ul>
        @if (value.entries.length === 50) {
          <button
            class="secondary sm"
            [disabled]="busy()"
            (click)="load(value.entries[value.entries.length - 1].id)"
            type="button"
          >
            更早的流水
          </button>
        }
      }
      @if (message()) {
        <p role="status">{{ message() }}</p>
      }
      <button class="secondary sm" [disabled]="busy()" (click)="load()" type="button">
        {{ busy() ? '正在读取积分…' : '刷新积分' }}
      </button>
      @if (preview) {
        <section aria-label="测试支付">
          <h4>测试支付</h4>
          <p>仅供本机验收。测试积分与生图余额分开，付款返回后请刷新查看入账结果。</p>
          <button class="secondary sm" [disabled]="busy()" (click)="loadBilling()" type="button">刷新测试账本</button>
          @if (billing(); as data) {
            <p>测试余额 {{ data.account.credits }} 积分</p>
            @for (entry of data.account.ledger; track $index) {
              <p>{{ entry.action }} · {{ entry.amount }} · {{ entry.reference }}</p>
            }
            @if (data.pack; as pack) {
              <button class="secondary sm" [disabled]="busy() || !!checkoutUrl()" (click)="checkout()" type="button">
                创建测试订单 · {{ pack.credits }} 积分 / {{ pack.currency.toUpperCase() }}
                {{ (pack.amount / 100).toFixed(2) }}
              </button>
              @if (checkoutUrl(); as url) {
                <a class="secondary sm" [href]="url" rel="noreferrer">前往 Stripe 测试结账</a>
              }
            } @else {
              <p>尚未配置测试积分包。</p>
            }
          }
        </section>
      }
    </section>
  `
})
export class CreditsPanel {
  private generation = 0;
  private checkoutId?: string;
  private orderId?: string;
  readonly preview = localBillingPreview(new URL(location.href));
  readonly billing = signal<{ account: BillingAccount; pack: BillingPack | null } | null>(null);
  readonly checkoutUrl = signal<string | null>(null);
  readonly client = input.required<ProductClient>();
  readonly identity = input.required<string>();
  readonly snapshot = signal<CreditSnapshot | null>(null);
  readonly message = signal('');
  readonly busy = signal(false);

  constructor() {
    effect(onCleanup => {
      const identity = this.identity();
      untracked(() => {
        ++this.generation;
        this.snapshot.set(null);
        this.billing.set(null);
        this.checkoutId = undefined;
        this.orderId = undefined;
        this.checkoutUrl.set(null);
        this.message.set('');
        this.busy.set(false);
        if (identity) void this.load();
      });
      onCleanup(() => {
        ++this.generation;
      });
    });
  }

  async loadBilling() {
    if (this.busy() || !this.identity()) return;
    const generation = this.generation;
    this.busy.set(true);
    this.message.set('');
    try {
      const [catalog, response] = await Promise.all([
        this.client().billing(this.identity(), 'catalog'),
        this.client().billing(this.identity(), 'account')
      ]);
      if (generation !== this.generation) return;
      const { pack } = catalog as { pack: BillingPack | null };
      const account = response as BillingAccount;
      const previous = this.billing()?.pack;
      if (
        account.ledger.some(entry => entry.action === 'purchase' && entry.reference === this.orderId) ||
        pack?.credits !== previous?.credits ||
        pack?.amount !== previous?.amount ||
        pack?.currency !== previous?.currency
      ) {
        this.checkoutId = undefined;
        this.orderId = undefined;
        this.checkoutUrl.set(null);
      }
      this.billing.set({ account, pack });
    } catch {
      if (generation === this.generation) {
        this.billing.set(null);
        this.checkoutUrl.set(null);
        this.message.set('测试账本不可用，请核对本机配置与账号。');
      }
    } finally {
      if (generation === this.generation) this.busy.set(false);
    }
  }

  async checkout() {
    const pack = this.billing()?.pack;
    if (!pack || !this.identity() || this.busy() || this.checkoutUrl()) return;
    const generation = this.generation;
    this.busy.set(true);
    this.message.set('');
    this.checkoutId ??= crypto.randomUUID();
    try {
      const { url, orderId } = (await this.client().billing(this.identity(), 'checkout', {
        requestId: this.checkoutId,
        pack
      })) as {
        url: string;
        orderId: string;
      };
      const destination = new URL(url);
      if (destination.origin !== 'https://checkout.stripe.com' || destination.username || destination.password)
        throw new Error();
      if (generation === this.generation) {
        this.orderId = orderId;
        this.checkoutUrl.set(destination.href);
      }
    } catch {
      if (generation === this.generation) this.message.set('测试订单未确认。请刷新报价或使用同一订单重试。');
    } finally {
      if (generation === this.generation) this.busy.set(false);
    }
  }

  async load(before?: number): Promise<void> {
    if (this.busy() || !this.identity()) return;
    const generation = this.generation;
    this.busy.set(true);
    this.message.set('');
    try {
      const value = await this.client().credits(before);
      if (generation === this.generation) this.snapshot.set(value);
    } catch (error) {
      if (generation === this.generation)
        this.message.set(error instanceof Error ? error.message : '积分暂不可读，请重试。');
    } finally {
      if (generation === this.generation) this.busy.set(false);
    }
  }
}
