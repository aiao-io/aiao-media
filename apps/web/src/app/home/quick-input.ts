import { ChangeDetectionStrategy, Component, model, output } from '@angular/core';
import { FormsModule } from '@angular/forms';

/** 首页快捷输入：只收一段文字，要不要替换草稿、怎么打开创作页由外壳决定。 */
@Component({
  selector: 'app-quick-input',
  imports: [FormsModule],
  // 单行输入框会去掉粘贴的换行，所以用多行的，只是看起来是一行
  template: `
    <textarea
      [(ngModel)]="text"
      (keydown)="onKey($event)"
      aria-label="描述你想要的图片"
      autocomplete="off"
      placeholder="描述你想要的图片"
      rows="1"
    ></textarea>
    <button class="primary sm" (click)="opened.emit()" type="button">去创作</button>
  `,
  styleUrl: './quick-input.css',
  changeDetection: ChangeDetectionStrategy.OnPush
})
export class QuickInput {
  readonly text = model.required<string>();
  /** 按了回车或者点了「去创作」。 */
  readonly opened = output<void>();

  onKey(event: KeyboardEvent) {
    // Safari 先通知选字结束，再发这一次按键，只能看 229
    if (event.key !== 'Enter' || event.shiftKey || event.isComposing || event.keyCode === 229) return;
    event.preventDefault();
    if (!event.repeat) this.opened.emit();
  }
}
