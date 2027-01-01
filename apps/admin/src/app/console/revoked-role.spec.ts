import { Component, input, output, provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { RouterTestingHarness } from '@angular/router/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CONSOLE_ACCESS, type ConsoleAccess } from '../ops/console-access';
import { OpsTableComponent } from '../ops/ops-table';
import UsersPage from '../ops/users-page';
import { ProductRequestError, type ProductClient } from '../product-client';
import { buildSpaceMenu } from '../shell/workbench-menu';
import { ConsoleAccount } from './console-account';
import { ConsoleGate } from './console-gate';
import { CONSOLE_PAGES } from './console-pages';
import { CONSOLE_SESSION } from './console-session';
import { fakeConsole } from './console.testing';

/** 表格画在画布上，jsdom 画不了；这里只看它还在不在。 */
@Component({ selector: 'app-ops-table', template: '@for (row of rows(); track $index) {<i>{{ row["account"] }}</i>}' })
class FakeTable {
  readonly list = input<unknown>();
  readonly rows = input.required<Record<string, unknown>[]>();
  readonly columns = input<unknown>();
  readonly total = input<number>();
  readonly label = input<string>();
  readonly opened = output<string>();
}

const capability = {
  providerInstanceId: '10000000-0000-4000-8000-000000000001',
  providerRevision: 1,
  kind: 'audio',
  operation: 'text-to-speech',
  label: '平台 TTS',
  modelId: 'tts-default',
  credits: 1,
  credentialsConfigured: true
};
const member = {
  id: 'bob',
  email: 'bob@example.test',
  displayName: null,
  createdAt: null,
  lastSignInAt: null,
  bannedUntil: null,
  disabled: false,
  revision: 0,
  admin: false,
  accountKind: null,
  balance: 0,
  reserved: 0,
  available: 0
};

/** 以管理员打开一个页面，再撤掉他的角色：之后的请求都被拒绝，账号函数说他没有角色了。 */
async function open(segment: string) {
  const parts = fakeConsole();
  await parts.signInAs('admin');
  let revoked = false;
  const answer = <T>(value: T) =>
    vi.fn(async (): Promise<T> => {
      if (revoked) throw new ProductRequestError(403, '账号或权限已失效，远程操作已暂停。');
      return value;
    });
  const client = {
    platformConfiguration: answer({
      revision: 3,
      models: [{ id: 'image-model', name: '图' }],
      capabilities: [capability]
    }),
    savePlatformCapability: answer({ revision: 4 }),
    savePlatformCatalog: answer({ revision: 4 }),
    consoleUsers: answer({ rows: [member], total: 1 }),
    adminProfile: answer({ userId: 'alice', displayName: '小明', revision: 1 }),
    adminAccountIdentity: answer({
      userId: 'alice',
      email: null,
      createdAt: '2026-01-01T00:00:00Z',
      lastSignInAt: null
    }),
    saveAdminProfile: answer({ userId: 'alice', displayName: '小红', revision: 2 })
  };
  const { account, gate } = parts;
  const access: ConsoleAccess = {
    client: client as unknown as ProductClient,
    identity: account.identity,
    role: account.role,
    check: () => account.check()
  };
  TestBed.configureTestingModule({
    providers: [
      provideZonelessChangeDetection(),
      provideRouter([
        {
          path: '',
          component: ConsoleGate,
          children: CONSOLE_PAGES.map(page => ({
            path: page.segment,
            loadComponent: async () => (await page.load()).default
          }))
        }
      ]),
      { provide: CONSOLE_SESSION, useValue: gate },
      { provide: ConsoleAccount, useValue: account },
      { provide: CONSOLE_ACCESS, useValue: access }
    ]
  });
  TestBed.overrideComponent(UsersPage, { remove: { imports: [OpsTableComponent] }, add: { imports: [FakeTable] } });
  const harness = await RouterTestingHarness.create();
  const element = harness.fixture.nativeElement as HTMLElement;
  const settle = async () => {
    for (let round = 0; round < 3; round++) {
      await new Promise(resolve => setTimeout(resolve));
      await harness.fixture.whenStable();
    }
  };
  const menu = () =>
    buildSpaceMenu({ status: 'unknown', permissions: [] } as never, {
      role: account.role(),
      workbench: account.workbench()
    }).flatMap(node => (node.children ?? [node]).map(item => item.id));
  await harness.navigateByUrl(`/${segment}`);
  await settle();
  return {
    element,
    menu,
    revoke(next: 'editor' | null = null) {
      revoked = true;
      parts.answerWith({ role: next, workbench: true });
    },
    async click(label: string) {
      [...element.querySelectorAll('button')].find(item => item.textContent?.trim() === label)!.click();
      await settle();
    },
    async fill(selector: string, value: string) {
      const field = element.querySelector<HTMLInputElement>(selector)!;
      field.value = value;
      field.dispatchEvent(new Event('input'));
      await settle();
    }
  };
}
type Page = Awaited<ReturnType<typeof open>>;

afterEach(() => vi.restoreAllMocks());

describe('页面开着时管理员角色被撤掉', () => {
  it.each<[string, string, string, (page: Page) => Promise<void>]>([
    ['媒体平台重新读取', 'platforms', 'tts-default', page => page.click('重新读取')],
    [
      '媒体平台删除一条能力',
      'platforms',
      'tts-default',
      async page => {
        await page.click('删除');
        await page.click('确认删除');
      }
    ],
    ['用户与积分刷新', 'users', 'bob@example.test', page => page.click('刷新')],
    ['添加成员查找账号', 'add-member', '添加成员', page => page.click('查找账号')],
    [
      '账户资料保存名称',
      'account',
      '基础资料',
      async page => {
        await page.fill('[name="displayName"]', '小红');
        await page.click('保存名称');
      }
    ]
  ])('%s被拒绝：页面收起，菜单里不再有管理员的入口', async (_name, segment, content, act) => {
    const page = await open(segment);
    const mine = CONSOLE_PAGES.map(item => item.menu.key);
    expect(page.element.textContent).toContain(content);
    expect(page.menu()).toEqual(expect.arrayContaining(mine));
    if (segment === 'add-member') await page.fill('[name="search"]', 'bob');
    page.revoke();
    await act(page);
    expect(page.element.querySelector('[data-testid="console-refused"]')).not.toBeNull();
    expect(page.element.textContent).not.toContain(segment === 'add-member' ? '查找账号' : content);
    expect(page.menu().filter(id => mine.includes(id))).toEqual([]);
  });
});
