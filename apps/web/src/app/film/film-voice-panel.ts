import type { CreditAccount, TextToSpeechCapability } from '@aiao-media/api-contracts';
import type { FilmShot } from '@aiao-media/domain/film';
import { ChangeDetectionStrategy, Component, computed, ElementRef, input, output, viewChild } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { foreignTaskMessage } from '../relay-task-client';
import type { FilmShotVoice, FilmVoices } from './film-voices';
import { keepFocus } from './keep-focus';

const styles = `
  :host {
    display: block;
  }
  .film-voice {
    display: flex;
    flex-wrap: wrap;
    align-items: end;
    gap: 12px;
    margin-top: 12px;
  }
  label {
    flex: 1 1 120px;
    color: var(--ink-2);
    font-size: 13px;
    font-weight: 600;
  }
  label .field {
    margin-top: 6px;
  }
  p {
    flex-basis: 100%;
    margin: 0;
    color: var(--muted);
    font-size: 13px;
    line-height: 1.7;
  }
  .film-warning {
    color: var(--danger);
  }
  .film-voice-line {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 8px;
  }
  .film-voice-line p {
    flex: 1 1 180px;
  }
  button[aria-disabled='true'] {
    cursor: not-allowed;
    opacity: 0.5;
  }
`;

/** 全片用的声音，和生成配音的按钮。 */
@Component({
  selector: 'app-film-voice-panel',
  imports: [FormsModule],
  changeDetection: ChangeDetectionStrategy.OnPush,
  styles,
  template: `
    @let speaker = voices().speaker();
    <div class="film-voice" aria-label="配音" role="group">
      @if (speaker && voices().catalog()?.length) {
        @if (voices().catalog()!.length > 1) {
          <label for="film-voice-model">
            配音模型
            <select
              class="field"
              id="film-voice-model"
              [disabled]="voices().generating()"
              [ngModel]="voices().capability()"
              (ngModelChange)="voices().chooseModel($event)"
            >
              @for (item of voices().catalog(); track item) {
                <option [ngValue]="item">{{ item.label }}</option>
              }
            </select>
          </label>
        }
        @if (options(); as parameters) {
          <label for="film-voice-language">
            语言
            <select
              class="field"
              id="film-voice-language"
              [disabled]="voices().generating()"
              [ngModel]="speaker.language"
              (ngModelChange)="voices().choose({ language: $event })"
            >
              @for (item of parameters.languages; track item) {
                <option [value]="item">{{ item }}</option>
              }
            </select>
          </label>
          <label for="film-voice-id">
            声音
            <select
              class="field"
              id="film-voice-id"
              [disabled]="voices().generating()"
              [ngModel]="speaker.voiceId"
              (ngModelChange)="voices().choose({ voiceId: $event })"
            >
              @for (item of parameters.voices; track item.id) {
                <option [value]="item.id">{{ item.label }}</option>
              }
            </select>
          </label>
          <label for="film-voice-speed">
            语速
            <select
              class="field"
              id="film-voice-speed"
              [disabled]="voices().generating()"
              [ngModel]="speaker.speed"
              (ngModelChange)="voices().choose({ speed: $event })"
            >
              @for (item of parameters.speeds; track item) {
                <option [ngValue]="item">{{ item }}×</option>
              }
            </select>
          </label>
        }
      }
      <p id="film-voice-status" #status role="status" tabindex="-1">{{ statusLabel() }}</p>
      @if (!voices().busy() && voices().blocked()) {
        @if (voices().catalog()?.length && !voices().offered()) {
          <button class="secondary sm" (click)="voices().useOffered()" type="button">换成现在提供的声音</button>
        }
        @if (voices().catalogProblem()) {
          <button class="secondary sm" (click)="voices().loadCatalog()" type="button">重新读取</button>
        }
      }
      @if (generateLabel(); as label) {
        <button
          class="primary"
          id="film-voice-generate"
          #generate
          [attr.aria-disabled]="voices().generating() || null"
          (click)="voices().generate()"
          type="button"
        >
          {{ label }}
        </button>
      }
      @if (voices().stoppable()) {
        <button class="secondary" (click)="voices().stop()" type="button">先停下</button>
      }
      @if (!voices().busy() && voices().fetchable()) {
        <button class="secondary" (click)="voices().resume()" type="button">接着取回没取完的配音</button>
      }
      @if (voices().switchFirst() && voices().unfinished()) {
        <p>提交过的配音先不取回，不用换了或者换回这一份以后会接着取，不会重复扣积分。</p>
      }
      @if (credits(); as account) {
        <p>可用积分 {{ account.available }}</p>
      }
      @if (voices().problem()) {
        <p class="film-warning" role="alert">{{ voices().problem() }}</p>
      }
      @if (voices().notice()) {
        <p role="status">{{ voices().notice() }}</p>
      }
    </div>
  `
})
export class FilmVoicePanel {
  private readonly status = viewChild<ElementRef<HTMLElement>>('status');
  private readonly generate = viewChild<ElementRef<HTMLElement>>('generate');
  private readonly settledLabel = computed(() => {
    const states = [...this.voices().shots().values()];
    if (states.every(state => state === 'silent')) return '写好文案以后就能生成配音。';
    return states.some(state => state !== 'silent' && state !== 'ready') ? '还有配音没有做好，请看下面各个镜头。' : (
        '配音都做好了。'
      );
  });
  readonly voices = input.required<FilmVoices>();
  readonly credits = input<CreditAccount | null>(null);
  /** 账号还不能用的原因。 */
  readonly accountNotice = input('');
  /** 选着的模型能选什么。模型已经不提供时，先按第一个的来选。 */
  readonly options = computed<TextToSpeechCapability['parameters'] | null>(
    () => (this.voices().capability() ?? this.voices().catalog()?.[0])?.parameters ?? null
  );
  /** 现在做到哪里，或者为什么不能生成。总有内容，按钮没有了时焦点放在这里。 */
  readonly statusLabel = computed(() => {
    const voices = this.voices();
    const progress = voices.progress();
    if (progress) return `正在生成第 ${progress.at} 段，共 ${progress.total} 段。可以接着编辑。`;
    if (voices.generating()) return '正在核对本机的配音和现在的价格…';
    if (voices.checking()) return '正在核对本机的配音…';
    if (voices.stoppable()) return '正在取回以前提交的配音，不会重复扣积分。可以接着编辑。';
    if (voices.switchFirst() && !voices.closed()) return voices.switchFirst();
    if (voices.blocked()) return (voices.unfinished() && this.accountNotice()) || voices.blocked();
    if (voices.needed().length) return `还有 ${voices.needed().length} 段没有配音。`;
    if (voices.reusable()) return '以前生成过一样的配音，可以直接用。';
    return this.settledLabel();
  });
  /** 主按钮上的字，不该有按钮时是空的。生成时按钮留着，焦点就不会丢。 */
  readonly generateLabel = computed(() => {
    const voices = this.voices();
    if (voices.generating()) return '正在生成配音…';
    if (voices.checking() || voices.blocked()) return '';
    if (voices.needed().length) return `生成配音（${voices.needed().length} 段，共 ${voices.cost()} 积分）`;
    return voices.reusable() ? '用上以前生成的配音（不扣积分）' : '';
  });

  constructor() {
    const voices = this.voices;
    keepFocus(
      () => [this.generateLabel(), this.statusLabel(), voices().stoppable(), voices().busy(), voices().fetchable()],
      () => (this.generate() ?? this.status())?.nativeElement
    );
  }
}

const labels: Record<FilmShotVoice, string> = {
  silent: '',
  ready: '已有配音',
  missing: '还没有配音',
  reworded: '配音以后改过文案，现在念的还是原来那句。请重新配音，或改回。',
  recast: '全片换了声音，这里还是原来的。请重新配音，或在上面换回来。',
  lost: '这段配音已经不在本机，请重新配音。',
  queued: '等着生成',
  working: '正在生成配音…',
  waiting: '配音已经提交，结果还没有取回来，不会重复提交。',
  review: '没能确认这段配音有没有生成，不会自动重做，请先核对。',
  reviewed:
    '上次没能确认结果，已经核对过。为了不重复扣积分，同样的文案不会再提交；改一下文案就能重新配音，加个标点也可以。'
};

/** 一个镜头的配音现在怎么样，和能做什么。 */
@Component({
  selector: 'app-film-shot-voice',
  changeDetection: ChangeDetectionStrategy.OnPush,
  styles,
  template: `
    @if (label()) {
      <div class="film-voice-line">
        <p #status [class.film-warning]="warned()" tabindex="-1">{{ label() }}</p>
        @if (redo()) {
          <button
            class="secondary sm"
            [attr.aria-disabled]="voices().generating() || null"
            [attr.aria-label]="redo() + '，第 ' + (index() + 1) + ' 个镜头'"
            (click)="voices().generate(shot().id)"
            type="button"
          >
            {{ redo() }}
          </button>
        }
        @if (state() === 'reworded') {
          <button
            class="secondary sm"
            [attr.aria-label]="'改回第 ' + (index() + 1) + ' 个镜头的文案'"
            (click)="restore.emit(shot().voice!.text)"
            type="button"
          >
            改回
          </button>
        }
        @if (state() === 'review') {
          @if (reviewNotice()) {
            <p>{{ reviewNotice() }}</p>
          } @else {
            <button
              class="secondary sm"
              [attr.aria-disabled]="voices().generating() || null"
              [attr.aria-label]="'记录已核查第 ' + (index() + 1) + ' 个镜头的配音'"
              (click)="voices().acknowledge(shot().text)"
              type="button"
            >
              记录已核查
            </button>
          }
        }
      </div>
    }
  `
})
export class FilmShotVoicePanel {
  private readonly status = viewChild<ElementRef<HTMLElement>>('status');
  private readonly redoable = computed(() => ['missing', 'reworded', 'recast', 'lost'].includes(this.state()));

  readonly voices = input.required<FilmVoices>();
  readonly shot = input.required<FilmShot>();
  readonly index = input.required<number>();
  /** 改回配音时的文案。 */
  readonly restore = output<string>();

  readonly state = computed<FilmShotVoice>(() => this.voices().shots().get(this.shot().id) ?? 'silent');
  readonly refusal = computed(() => this.voices().refusals().get(this.shot().text.trim()) ?? '');
  readonly label = computed(() => {
    if (this.redoable() && this.refusal()) return `没有生成：${this.refusal()}`;
    return this.state() === 'waiting' && this.voices().foreign(this.shot().text) ?
        foreignTaskMessage
      : labels[this.state()];
  });
  readonly warned = computed(
    () =>
      ['reworded', 'recast', 'lost', 'review', 'reviewed'].includes(this.state()) ||
      (this.redoable() && !!this.refusal())
  );
  readonly reviewNotice = computed(() => this.voices().reviewNotice(this.shot().text));
  /** 只给这一个镜头做的按钮，现在不能做时是空的。 */
  readonly redo = computed(() => {
    if (!this.redoable() || this.voices().blocked()) return '';
    if (this.refusal()) return '再试一次';
    return this.state() === 'missing' ? '只配这一段' : '重新配音';
  });

  constructor() {
    keepFocus(
      () => [this.state(), this.redo(), this.reviewNotice()],
      () => this.status()?.nativeElement
    );
  }
}
