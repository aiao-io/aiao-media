import type { EntityListComponent } from '@aiao/rx-model-angular';
import { Component, computed, effect, inject, type Signal } from '@angular/core';
import { ConsoleAccount } from '../console/console-account';

const CATALOGUE: readonly string[] = ['media/ImageModel', 'media/MediaCapability', 'media/ProviderConnection'];

/** 图片模型、音视频能力和供应商连接的列表：要不要说明「现在合并还不影响用户端」。 */
export const isCatalogueEntity = (key: string): boolean => CATALOGUE.includes(key);

/** 能力还没改由工作台发布时的说明。还不知道有没有切换时不下结论，不显示。 */
@Component({
  selector: 'app-capability-notice',
  host: { style: 'display: contents' },
  template: `@if (inactive()) {
    <p
      class="alert alert-info alert-soft text-base-content mx-4 mt-2 text-sm"
      data-testid="capability-notice"
      role="status"
    >
      图片模型、音视频能力和供应商连接还没有改由工作台发布。可以先在这里准备好，合并到主干也不会改变用户端；用户端现在用的仍是「媒体平台」里的配置。
    </p>
  }`
})
export class CapabilityNoticeComponent {
  private readonly account = inject(ConsoleAccount);
  protected readonly inactive = computed(() => this.account.capabilities() === false);
}

/**
 * 连接还有图片模型或音视频能力在用时，数据库不让删，列表显示的是数据库的英文原文；这里换成看得懂的说明。
 *
 * @param key - 列表的实体，写成 `命名空间/实体`
 */
export function explainConnectionInUse(list: Signal<EntityListComponent | undefined>, key: Signal<string>): void {
  effect(() => {
    const error = list()?.deleteError;
    if (key() !== 'media/ProviderConnection' || !error || !/foreign key/i.test(error() ?? '')) return;
    error.set(
      '还有图片模型或音视频能力在用这个连接，不能删除。打开这个连接，「图片模型」和「音视频能力」里列着是哪些；先给它们换一个连接，或者删掉它们。'
    );
  });
}
