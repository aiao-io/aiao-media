import { NgTemplateOutlet } from '@angular/common';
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
import type { ConsoleOperationQuery } from '../product-client-console';
import { focusOnOpen } from './detail-focus';
import { operationChanges, templateRelease } from './operation-detail';
import {
  formatTime,
  formatZonedTime,
  localInputToIso,
  operationActionOptions,
  operationLabel,
  operationReason,
  operationSummary,
  personLabel,
  timezoneLabel
} from './ops-format';
import { OpsSession } from './ops-session';
import { OpsTableComponent, type OpsColumn, type OpsRow } from './ops-table';
import { OpsCopyIdComponent, OpsPageComponent } from './ops-ui';
import { injectRemoteList } from './remote-list';

/** 操作记录（/operations）。 */
@Component({
  selector: 'app-operations-page',
  imports: [FormsModule, NgTemplateOutlet, OpsCopyIdComponent, OpsPageComponent, OpsTableComponent],
  providers: [OpsSession],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { style: 'display: contents' },
  templateUrl: './operations-page.html'
})
export default class OperationsPage {
  private readonly session = inject(OpsSession);
  private readonly table = viewChild.required(OpsTableComponent);
  private readonly title = viewChild<ElementRef<HTMLElement>>('title');
  protected readonly timezone = timezoneLabel();
  protected readonly actions = operationActionOptions;
  protected readonly action = signal('');
  protected readonly text = signal('');
  protected readonly from = signal('');
  protected readonly to = signal('');
  protected readonly invalid = signal('');
  protected readonly list = injectRemoteList({
    limit: 50,
    query: { action: '', search: '', from: null, to: null } as ConsoleOperationQuery,
    load: (query, page) => this.session.access.client.consoleOperations(query, page),
    total: data => data.total
  });
  protected readonly columns: readonly OpsColumn[] = [
    { field: 'time', title: '时间', width: 180 },
    { field: 'operation', title: '操作', width: 140 },
    { field: 'actor', title: '操作人', width: 240 },
    { field: 'target', title: '对象', width: 280 },
    { field: 'summary', title: '摘要', width: 280 }
  ];
  protected readonly rows = computed<OpsRow[]>(() => {
    const data = this.list.view()?.data;
    return (data?.rows ?? []).map(entry => ({
      id: String(entry.id),
      time: formatTime(entry.createdAt),
      operation: operationLabel(entry.action, entry.after),
      actor: personLabel(entry.actorId, data!.people),
      target: personLabel(entry.targetId, data!.people),
      summary: operationSummary(entry.action, entry.before, entry.after)
    }));
  });
  /** 换页、换条件之后详情对应的那一行不在了，一起关掉。 */
  protected readonly selectedId = linkedSignal<unknown, string | null>({
    source: () => this.list.view(),
    computation: () => null
  });
  protected readonly selected = computed(() => {
    const data = this.list.view()?.data;
    const entry = data?.rows.find(row => String(row.id) === this.selectedId());
    if (!data || !entry) return null;
    return {
      ...entry,
      label: operationLabel(entry.action, entry.after),
      time: formatZonedTime(entry.createdAt),
      actor: personLabel(entry.actorId, data.people),
      target: personLabel(entry.targetId, data.people),
      reason: operationReason(entry.after),
      release: entry.action === 'template-commit-release' ? templateRelease(entry.after) : null,
      changes: operationChanges(entry.before, entry.after)
    };
  });

  constructor() {
    focusOnOpen(this.selectedId, this.title);
  }

  protected search(): void {
    const from = localInputToIso(this.from());
    const to = localInputToIso(this.to());
    this.invalid.set(from && to && from >= to ? '起始时间必须早于结束时间。' : '');
    if (this.invalid()) return;
    void this.list.search({ action: this.action(), search: this.text(), from, to });
  }

  protected open(id: string): void {
    this.selectedId.set(id);
  }

  protected close(): void {
    this.selectedId.set(null);
    this.table().restoreFocus();
  }
}
