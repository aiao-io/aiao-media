import { afterNextRender, effect, inject, Injector, untracked, type ElementRef, type Signal } from '@angular/core';

/** 打开一条详情时把焦点移到它的标题，键盘和读屏从那里往下读。同一条刷新数据时不抢焦点。 */
export function focusOnOpen(id: Signal<string | null>, title: Signal<ElementRef<HTMLElement> | undefined>): void {
  const injector = inject(Injector);
  effect(() => {
    if (id() === null) return;
    untracked(() => afterNextRender(() => title()?.nativeElement.focus(), { injector }));
  });
}
