import type { CreditAccount } from '@aiao-media/api-contracts';
import { ChangeDetectionStrategy, Component, computed, input, output, viewChild } from '@angular/core';
import { FormsModule } from '@angular/forms';
import type { PromptTemplate } from '../prompts/prompt-catalog';
import { PromptInput } from '../prompts/prompt-input';
import type { PromptState } from '../prompts/prompt-state';
import type { StudioDraftStatus } from '../prompts/studio-draft-session';
import { FormPanel } from './form-panel';
import { formatImageSize, modelTags, type ImageOptions } from './image-options';

/** 创作表单：只显示和收集输入，登录、扣积分、提交和存草稿都由外壳做。样式在全局的 image-mvp.css。 */
@Component({
  selector: 'app-composer',
  imports: [FormPanel, FormsModule, PromptInput],
  templateUrl: './composer.html',
  // 表单直接参与外壳的两栏布局，多出来的这一层不占位置
  styles: ':host { display: contents; }',
  changeDetection: ChangeDetectionStrategy.OnPush
})
export class Composer {
  readonly options = input.required<ImageOptions>();
  readonly promptState = input.required<PromptState>();
  readonly promptDisabled = input(false);
  /** 套用着的模板。 */
  readonly template = input<PromptTemplate | null>(null);
  readonly templateImageBroken = input(false);
  readonly draftStatus = input.required<StudioDraftStatus | 'inactive'>();
  readonly draftMessage = input('');
  /** 本机数据正在变动，模型、参数和参考图先不能改。有任务在跑不算，改的是下一次的。 */
  readonly locked = input(false);
  readonly sending = input(false);
  /** 正在读模型目录。 */
  readonly refreshing = input(false);
  readonly modelMessage = input('');
  readonly referenceMessage = input('');
  readonly signedIn = input(false);
  readonly credits = input<CreditAccount | null>(null);
  readonly creditBusy = input(false);
  readonly creditMessage = input('');
  /** 这次提交出的错，或者任务还不能继续的原因。 */
  readonly notice = input('');
  /** 现在不能提交的原因。 */
  readonly submitReason = input('');
  readonly canGenerate = input(false);
  readonly generateLabel = input.required<string>();

  readonly promptChanged = output<PromptState>();
  readonly promptReadiness = output<boolean>();
  readonly templateChange = output<void>();
  readonly templateImageFailed = output<string>();
  readonly draftReload = output<void>();
  readonly draftOverwrite = output<void>();
  readonly modelChosen = output<string>();
  readonly modelsRefresh = output<void>();
  readonly creditsRefresh = output<void>();
  readonly referencePicked = output<Event>();
  readonly generate = output<void>();
  /** 在提示词里按了 Ctrl/⌘ + 回车。能不能提交由外壳判断，这里的状态可能还没更新。 */
  readonly promptSubmitted = output<number>();

  /** 外壳要用它放焦点，换工作区以前还要让它把选到一半的字交出来。 */
  readonly promptInput = viewChild(PromptInput);
  /** 还差多少积分，够用或者还不知道余额时是 0。 */
  readonly shortage = computed(() => {
    const balance = this.credits();
    if (!this.signedIn() || !balance || !this.options().selectedModel()) return 0;
    return Math.max(0, this.options().totalCredits() - balance.available);
  });
  readonly formatImageSize = formatImageSize;
  readonly modelTags = modelTags;

  aspectShape(value: string): string {
    const [width, height] = value.split(':').map(Number);
    return (
      width === height ? 'shape'
      : width > height ? 'shape wide'
      : 'shape tall'
    );
  }
}
