import { afterNextRender, effect, ElementRef, inject, Injector } from '@angular/core';

/**
 * 有焦点的按钮会随状态消失时，把焦点放到 `fallback` 上，不让它掉到页面最外层。在组件的构造函数里调用。
 *
 * @param watch 读会让按钮消失的状态
 * @param fallback 按钮没有了以后，焦点放在哪里
 */
export function keepFocus(watch: () => unknown, fallback: () => HTMLElement | undefined): void {
  const host = inject<ElementRef<HTMLElement>>(ElementRef).nativeElement;
  const injector = inject(Injector);
  // 状态变了、画面还没跟着变的时候执行，这时按钮还在
  effect(() => {
    watch();
    if (!host.contains(document.activeElement)) return;
    afterNextRender(
      () => {
        if (!document.activeElement || document.activeElement === document.body) fallback()?.focus();
      },
      { injector }
    );
  });
}
