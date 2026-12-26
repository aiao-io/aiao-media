import {
  FILM_FPS,
  FILM_STYLES,
  filmFrameSize,
  filmScene,
  filmTimeline,
  type FilmProject
} from '@aiao-media/domain/film';
import {
  afterRenderEffect,
  ChangeDetectionStrategy,
  Component,
  computed,
  ElementRef,
  input,
  OnDestroy,
  signal,
  viewChild
} from '@angular/core';
import { drawFilmFrame, filmContext } from './film-canvas';
import type { FilmImage } from './film-images';

const seconds = (frame: number): string => (frame / FILM_FPS).toFixed(1);

/** 成片预览：画面、镜头切换和字幕。和导出用同一套画法，这里只是缩小显示。 */
@Component({
  selector: 'app-film-preview',
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <div class="film-stage">
      <canvas
        #canvas
        [attr.aria-label]="description()"
        [height]="size().height"
        [width]="size().width"
        role="img"
      ></canvas>
      @if (loading()) {
        <p class="film-loading" role="status">正在读取图片…</p>
      }
    </div>
    <div class="film-controls">
      <button class="secondary sm" [attr.aria-label]="playing() ? '暂停' : '播放'" (click)="toggle()">
        {{ playing() ? '暂停' : '播放' }}
      </button>
      <input
        [attr.aria-valuetext]="valueText()"
        [max]="timeline().frameCount - 1"
        [value]="frame()"
        (input)="seek($event)"
        aria-label="播放位置"
        min="0"
        step="1"
        type="range"
      />
      <span>{{ elapsed() }} / {{ total() }} 秒</span>
    </div>
  `,
  styles: `
    :host {
      display: block;
    }
    .film-stage {
      position: relative;
      display: grid;
      place-items: center;
      padding: 12px;
      border: 1px solid var(--line);
      border-radius: var(--radius);
      background: var(--canvas);
    }
    canvas {
      max-width: 100%;
      max-height: min(52dvh, 620px);
      border-radius: 4px;
    }
    .film-loading {
      position: absolute;
      margin: 0;
      padding: 6px 12px;
      border-radius: 8px;
      background: rgb(0 0 0 / 70%);
      color: #fff;
      font-size: 13px;
    }
    .film-controls {
      display: flex;
      align-items: center;
      gap: 12px;
      margin-top: 12px;
      color: var(--muted);
      font-size: 13px;
      font-variant-numeric: tabular-nums;
      white-space: nowrap;
    }
    input {
      flex: 1;
      min-width: 0;
      accent-color: var(--green);
    }
  `
})
export class FilmPreview implements OnDestroy {
  private readonly canvas = viewChild.required<ElementRef<HTMLCanvasElement>>('canvas');
  private readonly position = signal(0);
  private readonly shotIndex = computed(() =>
    this.timeline().shots.findIndex(shot => this.frame() < shot.startFrame + shot.frameCount)
  );
  /** 第 0 帧对应的时刻，刚开始放时还不知道。 */
  private origin: number | null = null;
  private request = 0;

  readonly project = input.required<FilmProject>();
  readonly images = input.required<ReadonlyMap<string, FilmImage>>();

  readonly playing = signal(false);
  readonly timeline = computed(() => filmTimeline(this.project()));
  readonly size = computed(() => filmFrameSize(this.project().frame));
  /** 镜头变少、变短时，位置退到片尾。 */
  readonly frame = computed(() => Math.min(this.position(), this.timeline().frameCount - 1));
  /** 这一帧要用的图片还在读。 */
  readonly loading = computed(() =>
    filmScene(this.project(), this.timeline(), this.frame()).layers.some(
      layer => this.images().get(layer.imageJobId)?.status === 'loading'
    )
  );
  readonly description = computed(() => {
    const text = this.project().shots[this.shotIndex()].text.trim();
    return `第 ${this.shotIndex() + 1} 个镜头：${text || '没有文案'}`;
  });
  readonly elapsed = computed(() => seconds(this.frame()));
  readonly total = computed(() => seconds(this.timeline().frameCount));
  readonly valueText = computed(
    () => `${this.elapsed()} 秒，第 ${this.shotIndex() + 1} 个镜头，共 ${this.project().shots.length} 个`
  );

  constructor() {
    // 画布换了尺寸会被清空，所以等页面更新完再画
    afterRenderEffect(() => {
      const context = filmContext(this.canvas().nativeElement);
      const images = this.images();
      drawFilmFrame(context, this.project(), this.timeline(), this.frame(), jobId => {
        const image = images.get(jobId);
        return image?.status === 'ready' ? image.picture : null;
      });
    });
  }

  ngOnDestroy(): void {
    this.pause();
  }

  toggle(): void {
    if (this.playing()) this.pause();
    else this.play();
  }

  pause(): void {
    cancelAnimationFrame(this.request);
    this.playing.set(false);
  }

  /** 停在某个镜头的开头。前面有叠化时，停在叠化刚结束的那一帧。 */
  show(shotId: string): void {
    const index = this.timeline().shots.findIndex(shot => shot.shotId === shotId);
    if (index < 0) return;
    this.pause();
    const fade = index ? FILM_STYLES[this.project().style].fadeFrames / 2 : 0;
    this.position.set(this.timeline().shots[index].startFrame + fade);
  }

  seek(event: Event): void {
    this.pause();
    this.position.set((event.target as HTMLInputElement).valueAsNumber);
  }

  private play(): void {
    this.position.set(this.frame() === this.timeline().frameCount - 1 ? 0 : this.frame());
    this.origin = null;
    this.playing.set(true);
    this.next();
  }

  private next(): void {
    this.request = requestAnimationFrame(now => this.advance(now));
  }

  private advance(now: number): void {
    // 图片没读好就停在这一帧等，等的时间不算
    if (this.origin === null || this.loading()) this.origin = now - (this.frame() * 1000) / FILM_FPS;
    const frame = Math.floor(((now - this.origin) * FILM_FPS) / 1000 + 1e-6);
    this.position.set(Math.min(frame, this.timeline().frameCount - 1));
    if (frame < this.timeline().frameCount) this.next();
    else this.playing.set(false);
  }
}
