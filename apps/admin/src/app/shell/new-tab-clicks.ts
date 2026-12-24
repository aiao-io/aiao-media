import { DestroyRef, Directive, ElementRef, inject } from '@angular/core';

/**
 * 协作包页面里的链接（审计、我的修改、历史）自己处理点击，不看有没有按住修饰键：按住 Ctrl、⌘ 或 Shift 点，本该开新标签页，却在当前页
 * 跳走了。这里赶在点击到达链接之前停下它，由浏览器按 `href` 打开。协作包修好之后整个文件删除。
 */
@Directive({ selector: 'rx-admin-layout[appNewTabClicks]' })
export class NewTabClicks {
  constructor() {
    const layout = inject<ElementRef<HTMLElement>>(ElementRef).nativeElement;
    const leave = (event: MouseEvent) => {
      if (!event.ctrlKey && !event.metaKey && !event.shiftKey) return;
      if ((event.target as Element).closest('a[href]')) event.stopPropagation();
    };
    layout.addEventListener('click', leave, { capture: true });
    inject(DestroyRef).onDestroy(() => layout.removeEventListener('click', leave, { capture: true }));
  }
}
