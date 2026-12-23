import { DIALOG_DATA, DialogRef } from '@angular/cdk/dialog';
import { ChangeDetectionStrategy, Component, inject } from '@angular/core';

export interface ConfirmRequest {
  readonly title: string;
  readonly description: string;
  /** 确认前要核对的内容，逐行列出 */
  readonly facts: readonly { readonly label: string; readonly value: string }[];
  /** 确认按钮写明动作，不写「确定」 */
  readonly action: string;
  readonly danger?: boolean;
}

/** 写入前的第二次确认。打开时焦点在「取消」上，关闭后由 CDK 把焦点还给原来的按钮。 */
@Component({
  selector: 'aiao-media-confirm-dialog',
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: {
    class:
      'bg-base-100 text-base-content rounded-box border-base-300 block w-[min(30rem,calc(100vw-2rem))] border p-5 shadow-xl'
  },
  template: `
    <h2 class="text-lg font-semibold" id="ops-confirm-title">{{ request.title }}</h2>
    <p class="text-base-content/70 mt-2 text-sm" id="ops-confirm-description">{{ request.description }}</p>
    <dl class="mt-4 grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-2 text-sm">
      @for (fact of request.facts; track fact.label) {
        <dt class="text-base-content/70">{{ fact.label }}</dt>
        <dd class="break-words whitespace-pre-wrap">{{ fact.value }}</dd>
      }
    </dl>
    <div class="mt-6 flex justify-end gap-2">
      <button class="btn btn-sm" (click)="ref.close(false)" data-confirm-cancel type="button">取消</button>
      <button
        class="btn btn-sm"
        [class.btn-error]="request.danger"
        [class.btn-primary]="!request.danger"
        (click)="ref.close(true)"
        type="button"
      >
        {{ request.action }}
      </button>
    </div>
  `
})
export class ConfirmDialogComponent {
  protected readonly ref = inject<DialogRef<boolean>>(DialogRef);
  protected readonly request = inject<ConfirmRequest>(DIALOG_DATA);
}
