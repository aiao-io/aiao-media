import {
  ChangeDetectionStrategy,
  Component,
  computed,
  effect,
  ElementRef,
  input,
  OnDestroy,
  output,
  signal,
  untracked,
  viewChild,
  type AfterViewInit
} from '@angular/core';
import { WorkLibrarySession, type LibraryState, type LibraryWork, type WorkLibraryPort } from '../work-library-session';
import { WorkVisibleDirective } from '../work-visible.directive';

/** 选图的用途，决定标题、按钮和能不能多选。 */
export type FilmPickPurpose = 'create' | 'add' | 'replace';

const titles: Record<FilmPickPurpose, string> = {
  create: '选择图片，新建成片',
  add: '选择要加入的图片',
  replace: '选择替换的图片'
};

/** 从本机图库选图。多选时按点选的顺序排列，翻页后选好的还在。 */
@Component({
  selector: 'app-film-picker',
  imports: [WorkVisibleDirective],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <div class="picker-head">
      <h2 #heading tabindex="-1">{{ title() }}</h2>
      @if (purpose() !== 'replace') {
        <p>一张图片对应一个镜头，按点选的顺序排列，最多还能选 {{ limit() }} 张。</p>
      }
    </div>
    @if (library()?.error; as error) {
      <p class="notice" role="alert">
        {{ error }}
        <button class="text-link" (click)="turn(1)">重新读取</button>
      </p>
    } @else if (library()?.total === 0) {
      <div class="picker-empty">
        <p>图库里还没有图片。成片只能用图库里的图片。</p>
        <button class="primary" (click)="openStudio.emit($event)">去生成图片</button>
      </div>
    }
    <ul class="picker-grid">
      @for (work of library()?.works; track work.viewKey) {
        <li (visibleChange)="session?.setVisible(work.jobId, $event)" appWorkVisible>
          <button
            [attr.aria-label]="'选择 ' + work.prompt"
            [attr.aria-pressed]="purpose() === 'replace' ? null : order(work.jobId) > 0"
            [disabled]="unreadable(work) || (full() && !order(work.jobId))"
            (click)="choose(work.jobId)"
          >
            @if (work.url) {
              <img [src]="work.url" alt="" />
            }
            @if (order(work.jobId); as number) {
              <span class="picker-order" aria-hidden="true">{{ number }}</span>
            }
            <span class="picker-name">{{ unreadable(work) ? '图片读不出来，不能使用' : work.prompt }}</span>
          </button>
        </li>
      }
    </ul>
    @if ((library()?.total ?? 0) > pageSize) {
      <nav class="picker-pages" aria-label="图片分页">
        <button class="secondary sm" [disabled]="page() === 1" (click)="turn(page() - 1)">上一页</button>
        <span>第 {{ page() }} / {{ pages() }} 页</span>
        <button class="secondary sm" [disabled]="page() >= pages()" (click)="turn(page() + 1)">下一页</button>
      </nav>
    }
    <div class="picker-actions">
      @if (purpose() !== 'replace') {
        <button class="primary" [disabled]="!chosen().length" (click)="picked.emit(chosen())">
          {{ purpose() === 'create' ? '用 ' + chosen().length + ' 张图片新建' : '加入 ' + chosen().length + ' 张图片' }}
        </button>
      }
      <button class="secondary" (click)="cancelled.emit()">取消</button>
    </div>
  `,
  styles: `
    h2 {
      margin: 0;
      font-size: 18px;
      outline: none;
    }
    p {
      margin: 6px 0 0;
      color: var(--muted);
      font-size: 13px;
    }
    .picker-empty {
      padding: 32px 0;
    }
    .picker-empty button {
      margin-top: 14px;
    }
    .picker-grid {
      display: grid;
      grid-template-columns: repeat(auto-fill, minmax(140px, 1fr));
      gap: 12px;
      margin: 18px 0;
      padding: 0;
      list-style: none;
    }
    .picker-grid button {
      position: relative;
      display: block;
      width: 100%;
      overflow: hidden;
      padding: 0;
      border: 2px solid var(--line);
      border-radius: var(--radius-sm);
      background: var(--canvas);
      text-align: left;
    }
    .picker-grid button[aria-pressed='true'] {
      border-color: var(--green);
    }
    img {
      display: block;
      width: 100%;
      aspect-ratio: 1;
      object-fit: cover;
    }
    .picker-grid button:not(:has(img))::before {
      display: block;
      aspect-ratio: 1;
      content: '';
    }
    .picker-order {
      position: absolute;
      top: 8px;
      right: 8px;
      min-width: 26px;
      padding: 3px 6px;
      border-radius: 13px;
      background: var(--green);
      color: #fff;
      font-size: 13px;
      font-weight: 650;
      text-align: center;
    }
    .picker-name {
      display: block;
      overflow: hidden;
      padding: 8px 10px;
      background: var(--paper);
      font-size: 12px;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .picker-pages,
    .picker-actions {
      display: flex;
      align-items: center;
      gap: 12px;
      font-size: 13px;
    }
    .picker-actions {
      position: sticky;
      bottom: 0;
      margin-top: 18px;
      padding: 14px 0;
      background: var(--bg);
    }
  `
})
export class FilmPicker implements AfterViewInit, OnDestroy {
  private readonly heading = viewChild.required<ElementRef<HTMLElement>>('heading');
  readonly store = input.required<WorkLibraryPort>();
  readonly purpose = input.required<FilmPickPurpose>();
  /** 最多还能选几张。 */
  readonly limit = input.required<number>();
  readonly picked = output<readonly string[]>();
  readonly cancelled = output<void>();
  readonly openStudio = output<Event>();

  readonly library = signal<LibraryState | null>(null);
  readonly chosen = signal<readonly string[]>([]);
  readonly full = computed(() => this.chosen().length >= this.limit());
  readonly title = computed(() => titles[this.purpose()]);
  readonly pageSize = 24;
  readonly page = computed(() => this.library()?.page ?? 1);
  readonly pages = computed(() => Math.ceil((this.library()?.total ?? 0) / this.pageSize));
  session?: WorkLibrarySession;

  constructor() {
    effect(onCleanup => {
      const store = this.store();
      untracked(() => {
        const session = new WorkLibrarySession(
          store,
          state => this.library.set(state),
          () => undefined
        );
        this.session = session;
        session.start();
        onCleanup(() => session.close());
      });
    });
  }

  ngAfterViewInit(): void {
    this.heading().nativeElement.focus();
  }

  ngOnDestroy(): void {
    this.session?.close();
  }

  /** 第几个选的，从 1 开始，没选是 0。 */
  order(jobId: string): number {
    return this.chosen().indexOf(jobId) + 1;
  }

  unreadable(work: LibraryWork): boolean {
    return work.status === 'broken' || work.previewStatus === 'error';
  }

  choose(jobId: string): void {
    if (this.purpose() === 'replace') this.picked.emit([jobId]);
    else if (this.order(jobId)) this.chosen.update(ids => ids.filter(id => id !== jobId));
    else this.chosen.update(ids => [...ids, jobId]);
  }

  turn(page: number): void {
    this.session?.query({ offset: (page - 1) * this.pageSize });
  }
}
