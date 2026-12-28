import {
  ChangeDetectionStrategy,
  Component,
  computed,
  ElementRef,
  inject,
  linkedSignal,
  signal,
  viewChild
} from '@angular/core';
import { FormsModule } from '@angular/forms';
import { IMAGE_LIMIT_HINT } from '../product-client';
import {
  IMAGE_LIMIT,
  validImageLimit,
  type ConsoleGenerationSettings,
  type ConsoleImageLimitChange
} from '../product-client-console';
import { formatTime, personLabel } from './ops-format';
import { OpsSession } from './ops-session';
import { OpsFailureComponent, OpsPageComponent } from './ops-ui';
import { injectRemoteList } from './remote-list';

interface Notice {
  readonly message: string;
  readonly success: boolean;
  /** 没有得到答复的保存：原样再发一次 */
  readonly retry?: () => Promise<void>;
}
const author = ({ updatedBy, updatedAt, people }: ConsoleGenerationSettings): string =>
  updatedBy === null ? '' : `由 ${personLabel(updatedBy, people)} 于 ${formatTime(updatedAt)} 修改`;

/** 生成设置（/generation-settings）。数据库函数直接读写，不经过协作工作台。 */
@Component({
  selector: 'app-generation-settings-page',
  imports: [FormsModule, OpsFailureComponent, OpsPageComponent],
  providers: [OpsSession],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { style: 'display: contents' },
  templateUrl: './generation-settings-page.html'
})
export default class GenerationSettingsPage {
  private readonly session = inject(OpsSession);
  private readonly client = this.session.access.client;
  private readonly field = viewChild<ElementRef<HTMLInputElement>>('field');
  /** 没有得到答复的那一次。同样的内容再保存时沿用它的请求标识，数据库返回第一次的结果。 */
  private unanswered: ConsoleImageLimitChange | null = null;
  protected readonly range = IMAGE_LIMIT;
  protected readonly hint = IMAGE_LIMIT_HINT;
  protected readonly settings = injectRemoteList({
    limit: 1,
    query: 'current' as const,
    load: (_query, page) => this.client.consoleGenerationSettings(page.signal)
  });
  protected readonly current = computed(() => this.settings.view()?.data ?? null);
  protected readonly state = computed(() => {
    const current = this.current();
    if (!current) return '';
    const by = author(current);
    return `现在是 ${current.imageLimit} 张，${by ? `上次${by}` : '这是默认值，还没有人改过'}。`;
  });
  /** 每次重新读到设置，输入框跟着回到现在的值。 */
  protected readonly value = linkedSignal<number | null>(() => this.current()?.imageLimit ?? null);
  protected readonly invalid = signal(false);
  protected readonly busy = signal(false);
  protected readonly notice = linkedSignal<string | null, Notice | null>({
    source: this.session.owner,
    computation: () => null
  });

  protected edit(value: number | null): void {
    this.value.set(value);
    this.invalid.set(false);
  }

  protected async refresh(): Promise<void> {
    this.notice.set(null);
    this.invalid.set(false);
    await this.settings.reload();
  }

  protected async save(): Promise<void> {
    const shown = this.current();
    const owner = this.session.owner();
    const imageLimit = this.value();
    if (!shown || !owner || this.busy()) return;
    this.notice.set(null);
    this.invalid.set(!validImageLimit(imageLimit));
    if (!validImageLimit(imageLimit)) {
      this.field()?.nativeElement.focus();
      return;
    }
    if (imageLimit === shown.imageLimit) return this.compare(imageLimit);
    const confirmed = await this.session.confirm({
      title: '确认修改图片上限',
      description: '保存后，下一次提交就按新的上限判断。正在生成的图片照常完成。',
      facts: [{ label: '每个账号最多同时生成', value: `${shown.imageLimit} 张 → ${imageLimit} 张` }],
      action: `改成 ${imageLimit} 张`
    });
    if (!confirmed || this.session.owner() !== owner) return;
    const { revision } = shown;
    const again = this.unanswered;
    await this.write(
      again?.imageLimit === imageLimit && again.revision === revision ?
        again
      : { imageLimit, revision, requestId: crypto.randomUUID() }
    );
  }

  /** 页面上的数可能已经旧了：先重新读一次，真的一样才说没有改动。 */
  private async compare(imageLimit: number): Promise<void> {
    await this.settings.reload();
    const latest = this.current();
    if (!latest || this.settings.failure()) return;
    if (latest.imageLimit === imageLimit)
      this.notice.set({ message: `现在就是 ${imageLimit} 张，没有改动。`, success: true });
    else this.conflict(latest);
  }

  private conflict(latest: ConsoleGenerationSettings): void {
    this.notice.set({
      message: `设置已经被改过，现在是 ${latest.imageLimit} 张，${author(latest)}。请核对后再保存。`,
      success: false
    });
  }

  private async write(change: ConsoleImageLimitChange): Promise<void> {
    const owner = this.session.owner();
    if (!owner || this.busy()) return;
    this.busy.set(true);
    this.unanswered = null;
    this.notice.set(null);
    try {
      const saved = await this.client.consoleSetImageLimit(owner, change);
      if (this.session.owner() !== owner) return;
      await this.settings.reload();
      if (this.session.owner() !== owner) return;
      // 重试一次早就生效的保存时，这中间别人可能又改过：返回的是现在的设置
      if (saved.imageLimit !== change.imageLimit) return this.conflict(saved);
      this.notice.set({
        message: `已改成 ${change.imageLimit} 张，下一次提交就按新的上限判断。`,
        success: true
      });
    } catch (error) {
      if (this.session.owner() !== owner) return;
      const failure = this.session.fail(error);
      if (failure.denied) return;
      if (failure.unsettled) {
        this.unanswered = change;
        this.notice.set({
          message: `${failure.message}这次修改可能已经生效：重试不会重复执行，也可以先刷新再核对。`,
          success: false,
          retry: () => this.write(change)
        });
        return;
      }
      if (failure.status !== 409) {
        this.notice.set({ message: failure.message, success: false });
        return;
      }
      this.notice.set({ message: '设置已经被改过，这次修改没有保存。', success: false });
      await this.settings.reload();
      const latest = this.current();
      if (this.session.owner() === owner && latest && !this.settings.failure()) this.conflict(latest);
    } finally {
      this.busy.set(false);
    }
  }
}
