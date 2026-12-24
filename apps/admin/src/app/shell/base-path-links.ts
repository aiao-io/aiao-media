import { afterNextRender, DestroyRef, Directive, ElementRef, inject } from '@angular/core';
import { siteHref } from '@rx-admin-template/collaboration/auth';
import './package-setup';

/**
 * 外壳布局的临时桥：`@aiao/rx-admin-angular` 的菜单、页签和面包屑把路由地址原样写进 `href`，在 `/admin/` 下用新标签页打开就跑到
 * 用户端去了。这里把它们改成带子路径的地址；点击走路由，不受影响。平台支持子路径之后整个文件删除。
 *
 * 页面内容里的链接由页面自己写对，不改；外壳上要离开后台的链接标 `data-leaves-admin`。
 */
@Directive({ selector: 'rx-admin-layout[appBasePathLinks]' })
export class BasePathLinks {
  constructor() {
    const layout = inject<ElementRef<HTMLElement>>(ElementRef).nativeElement;
    const observer = new MutationObserver(records => {
      for (const { target, addedNodes } of records)
        for (const node of [target, ...addedNodes]) if (node instanceof Element) rewrite(node);
    });
    afterNextRender(() => {
      rewrite(layout);
      observer.observe(layout, { subtree: true, childList: true, attributes: true, attributeFilter: ['href'] });
    });
    inject(DestroyRef).onDestroy(() => observer.disconnect());
  }
}

const base = siteHref('/');
const unprefixed = `a[href^="/"]:not([href^="//"], [href^="${base}"], [data-leaves-admin])`;

function rewrite(root: Element): void {
  if (root.matches(unprefixed)) prefix(root);
  root.querySelectorAll(unprefixed).forEach(prefix);
}

function prefix(link: Element): void {
  if (link.closest('#layout-content')) return;
  link.setAttribute('href', siteHref(link.getAttribute('href') as string));
}
