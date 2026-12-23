import { Component, provideZonelessChangeDetection, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { describe, expect, it, vi } from 'vitest';
import { BasePathLinks } from './base-path-links';

/** 外壳布局的替身：选择器和内容区的标识与平台组件相同。 */
@Component({
   
  selector: 'rx-admin-layout',
  template: '<ng-content />'
})
class LayoutProbe {}

@Component({
  selector: 'app-links-host',
  imports: [BasePathLinks, LayoutProbe],
  template: `<rx-admin-layout appBasePathLinks>
    <a id="menu" [attr.href]="route()">菜单</a>
    @if (more()) {
      <nav><a id="later" href="/tasks">后来的菜单</a></nav>
    }
    <a id="external" href="https://example.test/x">站外</a>
    <a id="protocol" href="//cdn.example.test/x">站外</a>
    <a id="leaves" data-leaves-admin href="/">用户端</a>
    <main id="layout-content"><a id="content" href="/image-examples/map.jpg">页面自己的链接</a></main>
  </rx-admin-layout>`
})
class LinksHost {
  readonly route = signal('/users');
  readonly more = signal(false);
}

describe('外壳链接补上 /admin/（用新标签页打开也留在后台）', () => {
  it('改写菜单里已有的、后来加的和换了地址的链接；站外、用户端和页面内容里的不动', async () => {
    TestBed.configureTestingModule({ providers: [provideZonelessChangeDetection()] });
    const fixture = TestBed.createComponent(LinksHost);
    document.body.append(fixture.nativeElement as HTMLElement);
    await fixture.whenStable();
    const href = (id: string) => (fixture.nativeElement as HTMLElement).querySelector(`#${id}`)?.getAttribute('href');
    expect(href('menu')).toBe('/admin/users');
    expect(href('external')).toBe('https://example.test/x');
    expect(href('protocol')).toBe('//cdn.example.test/x');
    expect(href('leaves')).toBe('/');
    expect(href('content')).toBe('/image-examples/map.jpg');
    fixture.componentInstance.more.set(true);
    fixture.componentInstance.route.set('/pull/p1');
    await fixture.whenStable();
    await vi.waitFor(() => expect([href('later'), href('menu')]).toEqual(['/admin/tasks', '/admin/pull/p1']));
    fixture.destroy();
  });
});
