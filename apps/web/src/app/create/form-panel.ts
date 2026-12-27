import { ChangeDetectionStrategy, Component, ElementRef, inject, input, signal, viewChild } from '@angular/core';

/**
 * 表单里的一个按钮，点开是一块面板。按钮上写着现在选的是什么。
 * 不是模态的：面板开着也能接着写提示词。样式在全局的 image-mvp.css。
 */
@Component({
  selector: 'app-form-panel',
  template: `
    <button
      class="panel-trigger"
      #trigger
      [attr.aria-controls]="open() ? panelId() : null"
      [attr.aria-expanded]="open()"
      [attr.aria-label]="label() + '：' + summary()"
      [attr.data-value]="value()"
      [disabled]="disabled()"
      [id]="triggerId()"
      (click)="open.set(!open())"
      aria-haspopup="dialog"
      type="button"
    >
      <span>{{ summary() }}</span>
      <svg class="icon" aria-hidden="true" viewBox="0 0 20 20"><path d="m5 8 5 5 5-5" /></svg>
    </button>
    @if (open()) {
      <div class="form-panel" [attr.aria-label]="label()" [id]="panelId()" role="dialog">
        <ng-content />
      </div>
    }
  `,
  host: {
    '(document:pointerdown)': 'pressed($event)',
    '(document:keydown.escape)': 'escaped($event)',
    '(focusout)': 'left($event)'
  },
  // 按钮和面板直接参与外面的布局：面板要和整个表单一样宽
  styles: ':host { display: contents; }',
  changeDetection: ChangeDetectionStrategy.OnPush
})
export class FormPanel {
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);
  private readonly trigger = viewChild.required<ElementRef<HTMLButtonElement>>('trigger');

  readonly panelId = input.required<string>();
  readonly triggerId = input.required<string>();
  readonly label = input.required<string>();
  readonly summary = input.required<string>();
  /** 现在选中的标识，给自动化脚本读，按钮上只写名称。 */
  readonly value = input<string | null>(null);
  readonly disabled = input(false);

  readonly open = signal(false);

  /** 选好了：关上，焦点回到打开它的按钮。 */
  close(): void {
    this.open.set(false);
    this.trigger().nativeElement.focus();
  }
  /** 点了面板外面。点的是别的输入框或按钮时，焦点该去那里；按钮已经滚出画面时，不把页面拉回去。 */
  pressed(event: Event): void {
    if (!this.open() || this.contains(event.target)) return;
    this.open.set(false);
    setTimeout(() => {
      const active = document.activeElement;
      if (!active || active === document.body || !active.isConnected)
        this.trigger().nativeElement.focus({ preventScroll: true });
    });
  }
  /** 用 Tab 走出了面板。 */
  left(event: FocusEvent): void {
    if (event.relatedTarget && !this.contains(event.relatedTarget)) this.open.set(false);
  }
  /** 点过面板里的文字，或者浏览器点按钮不给焦点时，焦点在页面上，不在面板里。 */
  escaped(event: Event): void {
    if (!this.open() || (event.target !== document.body && !this.contains(event.target))) return;
    event.preventDefault();
    this.close();
  }
  private contains(target: EventTarget | null): boolean {
    return target instanceof Node && this.host.nativeElement.contains(target);
  }
}
