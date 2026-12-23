import { Dialog, type DialogRef } from '@angular/cdk/dialog';
import { computed, DestroyRef, effect, inject, Injectable, signal } from '@angular/core';
import { firstValueFrom } from 'rxjs';
import { ProductRequestError } from '../product-client';
import { ConfirmDialogComponent, type ConfirmRequest } from './confirm-dialog';
import { CONSOLE_ACCESS } from './console-access';

export interface OpsFailure {
  readonly message: string;
  readonly status: number | null;
  readonly code: string | null;
  /** 登录失效或权限被撤，页面上的内容不能再留着 */
  readonly denied: boolean;
  /** 没有得到明确的答复，写入可能已经生效 */
  readonly unsettled: boolean;
}

/** 外壳的登录检查在会话失效时抛出普通错误，只能从文字认出来。它改抛 401 之后就可以删掉。 */
const isSignedOut = (message: string): boolean => /^登录已(?:失效|过期)/.test(message);

export function describeFailure(error: unknown): OpsFailure {
  const message = error instanceof Error ? error.message : '';
  if (!(error instanceof ProductRequestError))
    return {
      // 不是我们写的中文说明就是浏览器或代码的报错，对操作者没有用
      message: /[\u4e00-\u9fff]/.test(message) ? message : '操作没有完成，请重试。',
      status: null,
      code: null,
      denied: isSignedOut(message),
      unsettled: false
    };
  return {
    message: error.status === 401 ? '登录已失效，请重新登录。' : message,
    status: error.status,
    code: error.code,
    denied: error.status === 401 || error.status === 403,
    unsettled: error.status === 0 || error.status >= 500
  };
}

/**
 * 一个运营页面的登录与权限状态，由页面组件提供，页面里的列表和表单共用。
 *
 * @remarks 任何一个请求得到 401 或 403，整页内容一起清空，不会留下半页旧数据。
 */
@Injectable()
export class OpsSession {
  private readonly dialog = inject(Dialog);
  private readonly refusal = signal<{ account: string; message: string } | null>(null);
  private open: DialogRef<boolean, ConfirmDialogComponent> | null = null;
  readonly access = inject(CONSOLE_ACCESS);
  readonly refused = computed(() => {
    const refusal = this.refusal();
    return refusal && refusal.account === this.access.identity()?.id ? refusal.message : null;
  });
  /** 页面内容属于这个账号。没有权限时为 null；变化时列表清空并丢掉在途结果。 */
  readonly owner = computed(() =>
    this.refused() === null && this.access.role() === 'admin' ? (this.access.identity()?.id ?? null) : null
  );

  constructor() {
    effect(() => {
      this.owner();
      this.open?.close(false);
    });
    inject(DestroyRef).onDestroy(() => this.open?.close(false));
  }

  /** 归类一次失败；权限没了就清空整页。 */
  fail(error: unknown): OpsFailure {
    const failure = describeFailure(error);
    const account = this.access.identity()?.id;
    if (failure.denied && account) this.refusal.set({ account, message: failure.message });
    return failure;
  }

  recheck(): void {
    this.refusal.set(null);
  }

  async confirm(request: ConfirmRequest): Promise<boolean> {
    this.open?.close(false);
    const ref = this.dialog.open<boolean, ConfirmRequest, ConfirmDialogComponent>(ConfirmDialogComponent, {
      data: request,
      role: 'alertdialog',
      ariaModal: true,
      ariaLabelledBy: 'ops-confirm-title',
      ariaDescribedBy: 'ops-confirm-description',
      autoFocus: '[data-confirm-cancel]'
    });
    this.open = ref;
    const confirmed = await firstValueFrom(ref.closed);
    if (this.open === ref) this.open = null;
    return confirmed === true;
  }
}
