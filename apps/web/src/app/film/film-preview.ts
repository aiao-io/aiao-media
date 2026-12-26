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
  effect,
  ElementRef,
  input,
  OnDestroy,
  signal,
  untracked,
  viewChild
} from '@angular/core';
import { drawFilmFrame, filmContext } from './film-canvas';
import type { FilmImage } from './film-images';
import { filmSoundIds, type FilmSounds } from './film-sound';

const seconds = (frame: number): string => (frame / FILM_FPS).toFixed(1);

/** 成片预览：画面、镜头切换、字幕和声音。和导出用同一套画法和混音，这里只是缩小显示。 */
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
      } @else if (preparing()) {
        <p class="film-loading" role="status">正在准备声音…</p>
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
    @if (soundProblem()) {
      <p class="film-sound-problem" role="status">{{ soundProblem() }}</p>
    }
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
    .film-sound-problem {
      margin: 8px 0 0;
      color: var(--danger);
      font-size: 13px;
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
  /** 第几次准备声音，只有最后一次算数。 */
  private turn = 0;
  /** 这次放得出声音，画面跟着声音走。没有声音，或者浏览器放不出来时，跟着屏幕的时间走。 */
  private readonly sounding = signal(false);
  private readonly refused = signal(false);
  /** 听得到的内容。改了别的不用重新安排声音。 */
  private readonly score = computed(() => {
    const { shots, durationMs } = this.timeline();
    return JSON.stringify([shots.map(shot => shot.voice), durationMs, this.project().music]);
  });

  readonly project = input.required<FilmProject>();
  readonly images = input.required<ReadonlyMap<string, FilmImage>>();
  readonly sounds = input<FilmSounds | null>(null);

  readonly playing = signal(false);
  readonly preparing = signal(false);
  readonly timeline = computed(() => filmTimeline(this.project()));
  /** 上次播放时发现的问题。只说现在还要用的声音，换掉、不用了就不提。 */
  readonly soundProblem = computed(() => {
    const jobIds = filmSoundIds(this.project(), this.timeline());
    if (!jobIds.length) return '';
    if (this.refused()) return '这个浏览器现在放不出声音，预览只有画面。';
    const missing = this.sounds()?.missing();
    const lost = jobIds.filter(jobId => missing?.has(jobId)).length;
    return lost ? `有 ${lost} 段声音读不出来，预览里没有。` : '';
  });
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
    effect(() => {
      this.score();
      untracked(() => {
        if (this.playing()) void this.prepare();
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
    this.silence();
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
    void this.prepare();
    this.next();
  }

  /** 停下声音，还没准备好的也不要了。 */
  private silence(): void {
    this.turn++;
    this.sounds()?.stop();
    this.sounding.set(false);
    this.preparing.set(false);
  }

  /** 准备好要放的声音。没好之前画面停着等。 */
  private async prepare(): Promise<void> {
    this.silence();
    const { turn } = this;
    const sounds = this.sounds();
    const jobIds = filmSoundIds(this.project(), this.timeline());
    this.refused.set(false);
    if (!sounds || !jobIds.length) return;
    this.preparing.set(true);
    const allowed = await sounds.prepare(jobIds);
    if (turn !== this.turn) return;
    this.sounding.set(allowed);
    this.refused.set(!allowed);
    this.preparing.set(false);
  }

  private next(): void {
    this.request = requestAnimationFrame(now => this.advance(now));
  }

  private advance(now: number): void {
    const here = (this.frame() * 1000) / FILM_FPS;
    // 图片或声音没读好就停在这一帧等，等的时间不算
    if (this.origin === null || this.loading() || this.preparing()) this.origin = now - here;
    const elapsed = this.sounding() ? this.listen(here) : now - this.origin;
    const frame = Math.floor((elapsed * FILM_FPS) / 1000 + 1e-6);
    this.position.set(Math.min(frame, this.timeline().frameCount - 1));
    if (frame < this.timeline().frameCount) this.next();
    else this.pause();
  }

  /** 现在听到第几毫秒。等图片时声音也停，好了从 `here` 接着放。 */
  private listen(here: number): number {
    const sounds = this.sounds();
    if (!sounds || this.loading()) {
      sounds?.stop();
      return here;
    }
    if (!sounds.playing) sounds.play(this.project(), this.timeline(), here);
    return Math.max(here, sounds.position());
  }
}
