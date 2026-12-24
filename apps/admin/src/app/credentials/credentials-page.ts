import { isProviderApiKey, isProviderBaseUrl } from '@aiao-media/api-contracts';
import {
  afterNextRender,
  ChangeDetectionStrategy,
  Component,
  computed,
  effect,
  inject,
  Injector,
  signal,
  untracked
} from '@angular/core';
import { FormsModule } from '@angular/forms';
import { RouterLink } from '@angular/router';
import { formatTime, personLabel, timezoneLabel } from '../ops/ops-format';
import { OpsSession, type OpsFailure } from '../ops/ops-session';
import { OpsFailureComponent, OpsPageComponent } from '../ops/ops-ui';
import { injectRemoteList } from '../ops/remote-list';
import { CREDENTIAL_REASONS } from '../product-client';
import type { ConsoleConnection, ConsoleWaitingEntry } from '../product-client-console';

interface Write {
  readonly connection: ConsoleConnection;
  send(requestId: string): Promise<unknown>;
  readonly done: string;
  /** 重新读取之后，能不能看出这次写入已经生效 */
  applied(now: ConsoleConnection): boolean;
}

const ENTRY_KINDS: Readonly<Record<ConsoleWaitingEntry['kind'], string>> = {
  'image-model': '图片模型',
  'media-capability': '音视频能力'
};
/** 能力还没改由工作台发布时，密钥只是先存着。 */
const NOT_YET = '图片模型和音视频能力还没有改由工作台发布，现在设置密钥还不影响用户端。';

/**
 * 供应商密钥（/credentials）：主干上的每个连接有没有地址和密钥，设置、更换和清除。
 *
 * @remarks
 * 地址和密钥只在输入框里待到发出去为止：不预填，不写进任何存储，关掉表单、发出去、换账号时清空，说明和报错里都不提。
 * 没收到答复时也不留着重试，重新读取核对之后由操作者决定要不要再填一次。只依赖 `CONSOLE_ACCESS`，命令服务停着也能用。
 */
@Component({
  selector: 'app-credentials-page',
  imports: [FormsModule, OpsFailureComponent, OpsPageComponent, RouterLink],
  providers: [OpsSession],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { style: 'display: contents' },
  templateUrl: './credentials-page.html'
})
export default class CredentialsPage {
  private readonly session = inject(OpsSession);
  private readonly client = this.session.access.client;
  private readonly injector = inject(Injector);
  private readonly writing = signal<symbol | null>(null);
  protected readonly timezone = timezoneLabel();
  protected readonly notYet = NOT_YET;
  protected readonly list = injectRemoteList({
    limit: 1,
    query: {},
    load: (_query, { signal: turn }) => this.client.consoleCredentials(turn)
  });
  protected readonly data = computed(() => this.list.view()?.data ?? null);
  /** 正在填写的连接 */
  protected readonly editing = signal<string | null>(null);
  protected readonly address = signal('');
  protected readonly key = signal('');
  protected readonly errors = signal({ address: '', key: '' });
  protected readonly notice = signal<{ readonly message: string; readonly success: boolean } | null>(null);
  protected readonly busy = computed(() => this.writing() !== null);

  constructor() {
    effect(() => {
      this.session.owner();
      untracked(() => {
        this.forget();
        this.writing.set(null);
        this.notice.set(null);
      });
    });
    effect(() => {
      const editing = this.editing();
      const connections = this.data()?.connections;
      if (!editing || !connections || connections.some(({ id }) => id === editing)) return;
      untracked(() => {
        this.forget();
        this.notice.set({ success: false, message: '正在填写的连接已经不在主干上了，填过的地址和密钥已清空。' });
      });
    });
  }

  protected entryLabel = ({ kind, name }: ConsoleWaitingEntry): string => `${ENTRY_KINDS[kind]}「${name}」`;

  /** 谁在什么时候设置的。设置的人后来被删掉时，只剩时间。 */
  protected history({ updatedAt, updatedBy }: ConsoleConnection): string {
    const person = updatedBy ? personLabel(updatedBy.id, { [updatedBy.id]: updatedBy }) : '已删除的账号';
    return updatedAt ? `${person} 于 ${formatTime(updatedAt)} 设置` : '';
  }

  /** 核对刚才的写入时也在读，这时不能再读一次，会把核对打断。 */
  protected refresh(): void {
    if (!this.list.loading() && !this.busy()) void this.list.reload();
  }

  protected open(connection: ConsoleConnection): void {
    if (this.busy()) return;
    this.forget();
    this.notice.set(null);
    this.editing.set(connection.id);
    this.focus('credential-address');
  }

  protected cancel(connection: ConsoleConnection): void {
    this.forget();
    this.focus(this.actionId(connection));
  }

  protected actionId = ({ id }: ConsoleConnection): string => `credential-action-${id}`;

  protected async save(connection: ConsoleConnection): Promise<void> {
    const owner = this.session.owner();
    if (!owner || this.busy() || !this.valid()) return;
    const baseUrl = this.address();
    const apiKey = this.key();
    const enabled = this.data()?.enabled === true;
    const waiting = connection.waiting.length;
    const confirmed = await this.session.confirm({
      title: `确认${connection.configured ? '更换' : '设置'}密钥`,
      description:
        !enabled ? NOT_YET
        : waiting ? `保存后马上发布，在等它的 ${waiting} 项会出现在用户端。`
        : '保存后马上发布，用这个连接的图片模型和音视频能力改用新的地址和密钥。',
      facts: [
        { label: '连接', value: `${connection.name}（${connection.key}）` },
        { label: '地址', value: baseUrl },
        { label: '密钥', value: '已填写，不显示' }
      ],
      action: enabled ? '保存并生效' : '保存'
    });
    if (!confirmed || this.session.owner() !== owner || this.editing() !== connection.id) return;
    await this.write(owner, {
      connection,
      send: requestId => this.client.consoleSetCredential(owner, connection.id, { baseUrl, apiKey, requestId }),
      done: `「${connection.name}」的地址和密钥已保存。`,
      // 时间变了但不是自己改的，是别的管理员在这期间换过
      applied: now => now.configured && now.updatedAt !== connection.updatedAt && now.updatedBy?.id === owner
    });
  }

  protected async clear(connection: ConsoleConnection): Promise<void> {
    const owner = this.session.owner();
    if (!owner || this.busy()) return;
    this.forget();
    const confirmed = await this.session.confirm({
      title: '确认清除密钥',
      description:
        this.data()?.enabled ?
          '清除后马上生效：用这个连接的图片模型和音视频能力会从用户端消失，重新设置之后才回来。'
        : NOT_YET,
      facts: [{ label: '连接', value: `${connection.name}（${connection.key}）` }],
      action: '清除密钥',
      danger: true
    });
    if (!confirmed || this.session.owner() !== owner) return;
    await this.write(owner, {
      connection,
      send: requestId => this.client.consoleClearCredential(owner, connection.id, requestId),
      done: `「${connection.name}」的地址和密钥已清除。`,
      applied: now => !now.configured
    });
  }

  private async write(owner: string, write: Write): Promise<void> {
    const mine = Symbol();
    this.forget();
    this.writing.set(mine);
    this.notice.set(null);
    // 换账号时已经重置过，晚到的结果不能再动页面
    const current = () => this.writing() === mine && this.session.owner() === owner;
    const failure = await write.send(crypto.randomUUID()).then(
      () => null,
      (error: unknown) => (current() ? this.session.fail(error) : null)
    );
    if (!current()) return;
    const before = this.list.view();
    await this.list.reload();
    if (!current()) return;
    this.writing.set(null);
    this.notice.set(this.outcome(write, failure, this.list.view() !== before));
    this.focus(this.actionId(write.connection));
  }

  /** @param checked - 写入之后重新读到了列表；没读到时显示的还是写入之前的，不能拿来下结论 */
  private outcome({ connection, done, applied }: Write, failure: OpsFailure | null, checked: boolean) {
    if (!failure) return { success: true, message: done };
    if (!failure.unsettled) return { success: false, message: `${failure.message}没有改动。` };
    if (!checked)
      return { success: false, message: `${failure.message}这次操作可能已经生效，请刷新核对之后再决定要不要重做。` };
    const now = this.data()?.connections.find(item => item.id === connection.id);
    return now && applied(now) ?
        { success: true, message: `刚才那次已经生效：${done}` }
      : { success: false, message: `${failure.message}还没有看到这次操作生效，请重做一次。` };
  }

  private valid(): boolean {
    const errors = {
      address: isProviderBaseUrl(this.address()) ? '' : CREDENTIAL_REASONS.base_url_invalid,
      key: isProviderApiKey(this.key()) ? '' : CREDENTIAL_REASONS.api_key_invalid
    };
    this.errors.set(errors);
    if (errors.address) this.focus('credential-address');
    else if (errors.key) this.focus('credential-key');
    return !errors.address && !errors.key;
  }

  /** 关掉表单，忘掉填过的内容。 */
  private forget(): void {
    this.editing.set(null);
    this.address.set('');
    this.key.set('');
    this.errors.set({ address: '', key: '' });
  }

  private focus(id: string): void {
    afterNextRender(() => document.getElementById(id)?.focus(), { injector: this.injector });
  }
}
