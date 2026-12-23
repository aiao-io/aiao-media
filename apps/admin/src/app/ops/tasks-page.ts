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
import { JOINT_DEPLOYMENT } from '../product-client';
import type { ConsoleTaskQuery } from '../product-client-console';
import { focusOnOpen } from './detail-focus';
import {
  formatCount,
  formatTime,
  formatZonedTime,
  localInputToIso,
  localTimezone,
  modelLabel,
  settledTime,
  taskCredits,
  taskOperationLabel,
  taskOperations,
  taskStateLabel,
  taskStates,
  timezoneLabel,
  toLocalInput
} from './ops-format';
import { OpsSession } from './ops-session';
import { OpsTableComponent, type OpsColumn, type OpsRow } from './ops-table';
import { OpsCopyIdComponent, OpsFailureComponent, OpsPageComponent } from './ops-ui';
import { injectRemoteList } from './remote-list';

const MAX_USAGE_DAYS = 93;

/** 最近 30 个本地自然日，包括今天。结束时间不含边界，所以取明天零点。 */
function recentDays(): { from: string; to: string } {
  const now = new Date();
  const midnight = (offset: number) =>
    toLocalInput(new Date(now.getFullYear(), now.getMonth(), now.getDate() + offset));
  return { from: midnight(-29), to: midnight(1) };
}

/** 两个本地时间按日历相差多少天。直接用时刻相减，夏令时切换那天会多或少一小时。 */
const calendarDays = (from: string, to: string): number => (Date.parse(`${to}Z`) - Date.parse(`${from}Z`)) / 86_400_000;

/** 任务与用量（/tasks）。 */
@Component({
  selector: 'app-tasks-page',
  imports: [FormsModule, OpsCopyIdComponent, OpsFailureComponent, OpsPageComponent, OpsTableComponent],
  providers: [OpsSession],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { style: 'display: contents' },
  templateUrl: './tasks-page.html'
})
export default class TasksPage {
  private readonly client = inject(OpsSession).access.client;
  private readonly initial = recentDays();
  private readonly table = viewChild.required(OpsTableComponent);
  private readonly title = viewChild<ElementRef<HTMLElement>>('title');
  protected readonly timezone = timezoneLabel();
  protected readonly operations = Object.entries(taskOperations);
  protected readonly states = Object.entries(taskStates);
  protected readonly count = formatCount;
  protected readonly zonedTime = formatZonedTime;
  protected readonly operationLabel = taskOperationLabel;
  protected readonly stateLabel = taskStateLabel;
  protected readonly modelLabel = modelLabel;
  protected readonly credits = taskCredits;
  protected readonly settledTime = settledTime;
  protected readonly from = signal(this.initial.from);
  protected readonly to = signal(this.initial.to);
  protected readonly operation = signal<ConsoleTaskQuery['operation']>('');
  protected readonly model = signal('');
  protected readonly state = signal<ConsoleTaskQuery['state']>('');
  protected readonly text = signal('');
  protected readonly invalid = signal('');
  protected readonly usageUnavailable = signal('');
  protected readonly tasks = injectRemoteList({
    limit: 50,
    query: this.query(),
    load: (query, page) => this.client.consoleTasks(query, page),
    total: data => data.total
  });
  protected readonly usage = injectRemoteList({
    limit: 1,
    query: this.query() as ConsoleTaskQuery | null,
    load: (query: ConsoleTaskQuery, { signal: turn }) => this.client.consoleUsage(query, localTimezone(), turn)
  });
  protected readonly joint = computed(() => this.tasks.failure()?.code === JOINT_DEPLOYMENT);
  /** 只列出当前范围内用过的模型，其他标识可以直接填。 */
  protected readonly models = computed(() => [
    ...new Set((this.usage.view()?.data.rows ?? []).flatMap(row => row.modelId ?? []))
  ]);
  protected readonly totals = computed(() => {
    const totals = this.usage.view()?.data.totals;
    if (!totals) return [];
    return [
      { label: '任务', value: totals.tasks },
      { label: '已扣费', value: totals.charged },
      { label: '未扣费', value: totals.released },
      { label: '冻结中', value: totals.reserved },
      { label: '已扣积分', value: totals.credits },
      { label: '冻结积分（不算消费）', value: totals.reservedCredits }
    ];
  });
  protected readonly columns: readonly OpsColumn[] = [
    { field: 'account', title: '账号', width: 240 },
    { field: 'operation', title: '能力类型', width: 130 },
    { field: 'state', title: '状态' },
    { field: 'credits', title: '积分' },
    { field: 'model', title: '模型', width: 220 },
    { field: 'created', title: '创建时间', width: 180 },
    { field: 'settled', title: '结算时间', width: 180 }
  ];
  protected readonly rows = computed<OpsRow[]>(() =>
    (this.tasks.view()?.data.rows ?? []).map(task => ({
      id: task.id,
      account: task.email ?? task.userId,
      operation: taskOperationLabel(task.operation),
      state: taskStateLabel(task.state),
      credits: taskCredits(task),
      model: modelLabel(task),
      created: formatTime(task.createdAt),
      settled: settledTime(task)
    }))
  );
  protected readonly selectedId = linkedSignal<unknown, string | null>({
    source: () => this.tasks.view(),
    computation: () => null
  });
  protected readonly selected = computed(
    () => this.tasks.view()?.data.rows.find(task => task.id === this.selectedId()) ?? null
  );

  constructor() {
    focusOnOpen(this.selectedId, this.title);
  }

  protected search(): void {
    const query = this.query();
    const { from, to } = query;
    this.invalid.set(from && to && from >= to ? '起始时间必须早于结束时间。' : '');
    if (this.invalid()) return;
    this.usageUnavailable.set(
      !from || !to ? '用量要先选好起始和结束时间。任务列表不受影响。'
      : calendarDays(this.from(), this.to()) > MAX_USAGE_DAYS ?
        `用量一次最多汇总 ${MAX_USAGE_DAYS} 天，请缩短时间范围。任务列表不受影响。`
      : ''
    );
    void this.tasks.search(query);
    void this.usage.search(this.usageUnavailable() ? null : query);
  }

  protected refresh(): void {
    void this.tasks.reload();
    void this.usage.reload();
  }

  protected open(id: string): void {
    this.selectedId.set(id);
  }

  protected close(): void {
    this.selectedId.set(null);
    this.table().restoreFocus();
  }

  private query(): ConsoleTaskQuery {
    return {
      from: localInputToIso(this.from()),
      to: localInputToIso(this.to()),
      operation: this.operation(),
      model: this.model().trim(),
      state: this.state(),
      search: this.text()
    };
  }
}
