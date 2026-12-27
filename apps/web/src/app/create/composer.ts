import type { CreditAccount } from '@aiao-media/api-contracts';
import { ChangeDetectionStrategy, Component, input, output, viewChild } from '@angular/core';
import { FormsModule } from '@angular/forms';
import type { PromptTemplate } from '../prompts/prompt-catalog';
import { PromptInput } from '../prompts/prompt-input';
import type { PromptState } from '../prompts/prompt-state';
import type { StudioDraftStatus } from '../prompts/studio-draft-session';
import { formatImageSize, type ImageOptions } from './image-options';

/** 创作表单：只显示和收集输入，登录、扣积分、提交和存草稿都由外壳做。样式在全局的 image-mvp.css。 */
@Component({
  selector: 'app-composer',
  imports: [FormsModule, PromptInput],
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
  /** 有图片任务在跑，参数先不能改。 */
  readonly locked = input(false);
  readonly sending = input(false);
  readonly settingsBusy = input(false);
  readonly storeReady = input(false);
  readonly modelMessage = input('');
  readonly signedIn = input(false);
  readonly credits = input<CreditAccount | null>(null);
  readonly creditBusy = input(false);
  readonly creditMessage = input('');
  /** 这次提交出的错，或者任务还不能继续的原因。 */
  readonly notice = input('');
  readonly switchReason = input('');
  readonly canGenerate = input(false);
  readonly generateLabel = input.required<string>();
  readonly nativeMode = input(false);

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

  /** 外壳要用它放焦点，换工作区以前还要让它把选到一半的字交出来。 */
  readonly promptInput = viewChild(PromptInput);
  readonly formatImageSize = formatImageSize;

  aspectShape(value: string): string {
    const [width, height] = value.split(':').map(Number);
    return (
      width === height ? 'shape'
      : width > height ? 'shape wide'
      : 'shape tall'
    );
  }
}
