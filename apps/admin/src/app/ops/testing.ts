import { QueryTableComponent } from '@aiao/rx-model-angular';
import { Component, input, output, signal, type Type } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { ProductClient, type ProductAuthorization } from '../product-client';
import { CONSOLE_ACCESS, type ConsoleAccess, type ConsoleRole } from './console-access';
import { OpsTableComponent } from './ops-table';

export const operator = '10000000-0000-4000-8000-000000000001';
export const member = '10000000-0000-4000-8000-000000000002';

/** 运营页面的测试外壳：账号和角色可以随时改，请求全部由测试接管。 */
export function fakeAccess(mode?: 'platform-sso') {
  const identity = signal<{ id: string; email: string } | null>({ id: operator, email: 'owner@example.test' });
  const role = signal<ConsoleRole | null | undefined>('admin');
  const client = new ProductClient(
    async () =>
      ({
        config: { url: 'https://account.example', anonKey: 'fixture-public-key', mode },
        userId: identity()?.id,
        session: { access_token: 'fixture-session' }
      }) as ProductAuthorization
  );
  return { client, identity, role, check: async () => undefined } satisfies ConsoleAccess;
}

/** 由测试决定何时返回的请求。 */
export function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((done, failed) => {
    resolve = done;
    reject = failed;
  });
  return { promise, resolve, reject };
}

/** 真正的表格画在画布上，jsdom 画不了。替身把同样的列和行写成 DOM。 */
@Component({
  selector: 'rx-query-table',
  providers: [{ provide: QueryTableComponent, useExisting: FakeQueryTable }],
  template: `
    @for (record of records(); track record['id']) {
      <div data-row>
        @for (column of columns(); track $index) {
          <span>{{ record[$any(column).field] }}</span>
        }
        <button (click)="iconClicked.emit({ name: 'view-action', record })" type="button">查看</button>
      </div>
    } @empty {
      <ng-content select="[emptyState]" />
    }
  `
})
class FakeQueryTable {
  readonly records = input.required<Record<string, unknown>[]>();
  readonly columns = input.required<unknown[]>();
  readonly loading = input(false);
  readonly rowDragEnabled = input(true);
  readonly tableOptions = input<unknown>();
  readonly iconClicked = output<{ name: string; record: Record<string, unknown> }>();
  restoreRowFocus(): void {
    // 只有键盘打开的详情才由真正的表格还焦点
  }
}

/** 可见文字，相邻元素之间隔一个空格。 */
function text(element: Element | null | undefined): string {
  if (!element) return '';
  const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
  const parts: string[] = [];
  while (walker.nextNode()) parts.push(walker.currentNode.textContent ?? '');
  return parts.join(' ').replace(/\s+/g, ' ').trim();
}

/** 挂载一个运营页面，并提供按可见文字查找和操作的方法。 */
export async function mountPage(page: Type<unknown>, access: ConsoleAccess = fakeAccess()) {
  TestBed.configureTestingModule({ providers: [{ provide: CONSOLE_ACCESS, useValue: access }] });
  TestBed.overrideComponent(OpsTableComponent, {
    remove: { imports: [QueryTableComponent] },
    add: { imports: [FakeQueryTable] }
  });
  const fixture = TestBed.createComponent(page);
  const root = fixture.nativeElement as HTMLElement;
  document.body.append(root);
  const stable = async () => {
    // 一次读取的结果可能引出下一次读取，多等几轮
    for (let round = 0; round < 4; round++) {
      fixture.detectChanges();
      await fixture.whenStable();
    }
  };
  await stable();
  const all = <T extends HTMLElement>(selector: string) => [...document.querySelectorAll<T>(selector)];
  const button = (name: string) => {
    const found = all<HTMLButtonElement>('button').find(
      item => (item.getAttribute('aria-label') ?? text(item)) === name
    );
    if (!found) throw new Error(`页面上没有「${name}」按钮`);
    return found;
  };
  const field = (label: string) => {
    const found = all<HTMLLabelElement>('label').find(item => text(item).startsWith(label));
    const control = found?.querySelector<HTMLInputElement>('input,select,textarea');
    if (!control) throw new Error(`页面上没有「${label}」输入框`);
    return control;
  };
  return {
    fixture,
    root,
    stable,
    button,
    field,
    text: (selector?: string) => text(selector ? document.querySelector(selector) : root),
    rows: () => all('[data-row]').map(text),
    /** 焦点所在元素的名称，没有名称时是它的文字 */
    focused: () => document.activeElement?.getAttribute('aria-label') ?? text(document.activeElement),
    dialog: () => document.querySelector<HTMLElement>('[role="alertdialog"]'),
    async click(name: string) {
      button(name).click();
      await stable();
    },
    async fill(label: string, value: string) {
      const control = field(label);
      control.value = value;
      control.dispatchEvent(new Event(control.tagName === 'SELECT' ? 'change' : 'input'));
      await stable();
    },
    async view(row: number) {
      all('[data-row]')[row].querySelector('button')!.click();
      await stable();
    }
  };
}
