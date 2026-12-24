import { actionsColumn, buildPropertyColumn } from '@aiao/rx-model';
import { QueryTableComponent } from '@aiao/rx-model-angular';
import {
  afterNextRender,
  ChangeDetectionStrategy,
  Component,
  computed,
  ElementRef,
  inject,
  Injector,
  input,
  output,
  viewChild
} from '@angular/core';
import { OpsFailureComponent, OpsPagerComponent } from './ops-ui';
import type { RemoteList } from './remote-list';

/** 表格里的一行。各列都是已经格式化好的文字。 */
export type OpsRow = { readonly id: string } & Readonly<Record<string, string>>;
export interface OpsColumn {
  readonly field: string;
  readonly title: string;
  readonly width?: number;
}

/**
 * 服务端分页的表格：失败提示、表格和页码。
 *
 * @remarks 表格画在画布上，读屏只能读到每行的前三列，所以每个列表都要有详情，把全部字段写成文字。
 */
@Component({
  selector: 'app-ops-table',
  imports: [OpsFailureComponent, OpsPagerComponent, QueryTableComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <section class="flex min-w-0 flex-col gap-2 outline-none" #region [attr.aria-label]="label()" tabindex="-1">
      <app-ops-failure [list]="list()" />
      <div class="border-base-300 rounded-box ops-table-body overflow-hidden border">
        <rx-query-table
          [columns]="definitions()"
          [loading]="list().loading() && !list().view()"
          [records]="records()"
          [rowDragEnabled]="false"
          [tableOptions]="tableOptions"
          (iconClicked)="open($event.record)"
        >
          <p class="text-base-content/70 p-8 text-center text-sm" emptyState>{{ emptyText() }}</p>
        </rx-query-table>
      </div>
      <app-ops-pager [label]="label()" [list]="list()" [total]="total()" />
    </section>
  `,
  styles: `
    .ops-table-body {
      height: clamp(18rem, 100dvh - 24rem, 46rem);
    }
  `
})
export class OpsTableComponent {
  private readonly injector = inject(Injector);
  private readonly region = viewChild.required<ElementRef<HTMLElement>>('region');
  private readonly table = viewChild.required(QueryTableComponent);
  protected readonly tableOptions = { menu: { contextMenuItems: ['copy'] } };
  protected readonly records = computed(() => this.rows().map(row => ({ ...row })));
  protected readonly definitions = computed(() => [
    ...this.columns().map(({ field, title, width }) =>
      buildPropertyColumn({ field, title, type: 'string', readonly: true, sort: false, width })
    ),
    actionsColumn('操作', '', () => false, '查看')
  ]);
  protected readonly emptyText = computed(() =>
    this.list().view() ? '没有符合条件的记录。'
    : this.list().failure() ? '没有读到内容。'
    : '正在读取…'
  );
  readonly list = input.required<RemoteList<unknown, unknown>>();
  readonly rows = input.required<readonly OpsRow[]>();
  readonly columns = input.required<readonly OpsColumn[]>();
  readonly total = input.required<number>();
  readonly label = input.required<string>();
  readonly opened = output<string>();

  /** 关闭详情后把焦点还给那一行。用鼠标打开的没有行可还，落在列表上，不让它丢到页面开头。 */
  restoreFocus(): void {
    // 等详情移除之后再判断：在那之前焦点还在它的关闭按钮上
    afterNextRender(
      () => {
        this.table().restoreRowFocus();
        const region = this.region().nativeElement;
        if (region.ownerDocument.activeElement === region.ownerDocument.body) region.focus();
      },
      { injector: this.injector }
    );
  }

  protected open(record: Readonly<Record<string, unknown>>): void {
    this.opened.emit(String(record['id']));
  }
}
