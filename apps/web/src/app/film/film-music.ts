import type { FilmMusic } from '@aiao-media/domain/film';
import {
  ChangeDetectionStrategy,
  Component,
  computed,
  ElementRef,
  input,
  OnDestroy,
  output,
  signal,
  viewChild,
  type AfterViewInit
} from '@angular/core';
import type { LocalAssetSummary } from '../../local-data';
import { keepFocus } from './keep-focus';

/** 本机的一段音频。 */
export type FilmAudioWork = Extract<LocalAssetSummary, { kind: 'audio' }>;

/** 试听要用到的存储，`LocalMediaStore` 就是。 */
export interface FilmMusicPort {
  previewAsset(kind: 'audio', jobId: string): Promise<string>;
  release(url: string): void;
}

const facts = (work: FilmAudioWork): string =>
  `${work.music ? '音乐' : '配音'} · ${((work.result?.durationMs ?? 0) / 1000).toFixed(1)} 秒`;

/** 工程用的背景音乐，和选、换、不用的按钮。 */
@Component({
  selector: 'app-film-music-panel',
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <div>
      <strong>背景音乐</strong>
      @if (!music()) {
        <p>没有背景音乐。</p>
      } @else if (lost()) {
        <p class="film-warning" role="alert">这段音乐已经不在本机，或者读不出来。请换一段，或不用音乐。</p>
      } @else if (work(); as work) {
        <p>{{ work.prompt }}（{{ describe(work) }}）</p>
      }
    </div>
    <button class="secondary sm" id="film-music-pick" (click)="pick.emit()" type="button">
      {{ music() ? '换一段音乐' : '选择音乐' }}
    </button>
    @if (music()) {
      <button class="secondary sm" (click)="cleared.emit()" type="button">不用音乐</button>
    }
  `,
  styles: `
    :host {
      display: flex;
      align-items: center;
      gap: 12px;
      margin-top: 16px;
      font-size: 13px;
    }
    div {
      flex: 1;
      min-width: 0;
    }
    p {
      display: -webkit-box;
      overflow: hidden;
      margin: 4px 0 0;
      color: var(--muted);
      -webkit-box-orient: vertical;
      -webkit-line-clamp: 2;
    }
    .film-warning {
      color: var(--danger);
    }
  `
})
export class FilmMusicPanel {
  readonly music = input.required<FilmMusic | null>();
  /** 本机能用的音频，还没读到时为空。 */
  readonly works = input.required<readonly FilmAudioWork[] | null>();
  readonly pick = output<void>();
  readonly cleared = output<void>();

  readonly work = computed(() => this.works()?.find(work => work.jobId === this.music()?.jobId) ?? null);
  readonly lost = computed(() => this.works() !== null && !this.work());
  readonly describe = facts;
}

/** 从本机的音频里选背景音乐，音乐排在配音前面，选之前可以试听。 */
@Component({
  selector: 'app-film-music-picker',
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <h2 #heading tabindex="-1">选择背景音乐</h2>
    <p>比成片短就循环，比成片长就截断，结尾淡出。说话时自动压低。</p>
    @if (problem()) {
      <p class="notice" role="alert">{{ problem() }}</p>
    }
    @if (works()?.length === 0) {
      <div class="music-empty">
        <p>本机还没有音频。背景音乐只能用本机作品库里的。</p>
        <button class="primary" (click)="openMusic.emit($event)" type="button">去生成音乐</button>
      </div>
    }
    <ul class="music-list">
      @for (work of shown(); track work.jobId) {
        <li>
          <div>
            <strong>{{ work.prompt }}</strong>
            <span>{{ describe(work) }}</span>
          </div>
          @if (heard()?.jobId === work.jobId) {
            <audio
              #player
              [attr.aria-label]="'播放音频：' + work.prompt"
              [src]="heard()!.url"
              autoplay
              controls
              tabindex="0"
            ></audio>
          } @else {
            <button
              class="secondary sm"
              [attr.aria-label]="'试听 ' + work.prompt"
              (click)="listen(work.jobId)"
              type="button"
            >
              试听
            </button>
          }
          <button
            class="primary sm"
            [attr.aria-label]="'用 ' + work.prompt"
            (click)="picked.emit(work.jobId)"
            type="button"
          >
            用这段
          </button>
        </li>
      }
    </ul>
    <div class="music-actions">
      @if (pages() > 1) {
        <button class="secondary sm" [disabled]="page() === 1" (click)="turn(page() - 1)" type="button">上一页</button>
        <span>第 {{ page() }} / {{ pages() }} 页</span>
        <button class="secondary sm" [disabled]="page() === pages()" (click)="turn(page() + 1)" type="button">
          下一页
        </button>
      }
      <button class="secondary" (click)="cancelled.emit()" type="button">取消</button>
    </div>
  `,
  styles: `
    h2 {
      margin: 0;
      font-size: 18px;
      outline: none;
    }
    p,
    span {
      color: var(--muted);
      font-size: 13px;
    }
    p {
      margin: 6px 0 0;
    }
    .music-empty {
      padding: 32px 0;
    }
    .music-empty button {
      margin-top: 14px;
    }
    .music-list {
      display: grid;
      gap: 12px;
      margin: 18px 0;
      padding: 0;
      list-style: none;
    }
    li {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 12px;
      padding: 14px 16px;
      border: 1px solid var(--line);
      border-radius: var(--radius);
      background: var(--paper);
    }
    li div {
      display: grid;
      flex: 1 1 200px;
      gap: 4px;
      min-width: 0;
    }
    strong {
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    audio {
      flex: 1 1 260px;
      max-width: 100%;
      height: 36px;
    }
    .music-actions {
      display: flex;
      align-items: center;
      gap: 12px;
    }
  `
})
export class FilmMusicPicker implements AfterViewInit, OnDestroy {
  private readonly heading = viewChild.required<ElementRef<HTMLElement>>('heading');
  private readonly player = viewChild<ElementRef<HTMLElement>>('player');
  /** 第几次点试听，只有最后一次算数。 */
  private turns = 0;
  private readonly turned = signal(1);
  readonly store = input.required<FilmMusicPort>();
  readonly works = input.required<readonly FilmAudioWork[] | null>();
  readonly picked = output<string>();
  readonly cancelled = output<void>();
  readonly openMusic = output<Event>();

  readonly pageSize = 24;
  /** 正在试听的，同时只有一段。 */
  readonly heard = signal<{ jobId: string; url: string } | null>(null);
  readonly problem = signal('');
  readonly pages = computed(() => Math.max(1, Math.ceil((this.works()?.length ?? 0) / this.pageSize)));
  readonly page = computed(() => Math.min(this.turned(), this.pages()));
  readonly shown = computed(() => {
    const works = this.works() ?? [];
    const sorted = [...works.filter(work => work.music), ...works.filter(work => !work.music)];
    return sorted.slice((this.page() - 1) * this.pageSize, this.page() * this.pageSize);
  });
  readonly describe = facts;

  constructor() {
    // 试听按钮会换成播放器
    keepFocus(
      () => this.heard(),
      () => this.player()?.nativeElement
    );
  }

  ngAfterViewInit(): void {
    this.heading().nativeElement.focus();
  }

  ngOnDestroy(): void {
    this.hush();
  }

  turn(page: number): void {
    this.hush();
    this.turned.set(page);
  }

  async listen(jobId: string): Promise<void> {
    this.hush();
    const turn = this.turns;
    this.problem.set('');
    const store = this.store();
    try {
      const url = await store.previewAsset('audio', jobId);
      if (turn === this.turns) this.heard.set({ jobId, url });
      else store.release(url);
    } catch {
      if (turn === this.turns) this.problem.set('这段音频读不出来，请选别的。');
    }
  }

  private hush(): void {
    this.turns++;
    const heard = this.heard();
    if (heard) this.store().release(heard.url);
    this.heard.set(null);
  }
}
