import { provideZonelessChangeDetection, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { addMember, findCandidates } from '../console/add-member';
import { CONSOLE_SESSION } from '../console/console-session';
import { fakeConsole, JOINT } from '../console/console.testing';
import type { Installation } from '../console/installation';
import { CONSOLE_ACCESS } from '../ops/console-access';
import { ProductRequestError } from '../product-client';
import type { ConsoleUser } from '../product-client-console';
import AddMemberPage from './add-member-page';

vi.mock('../console/add-member', () => ({ addMember: vi.fn(), findCandidates: vi.fn() }));

const bob: ConsoleUser = {
  id: 'bob',
  email: 'bob@example.test',
  displayName: '小波',
  createdAt: '2026-12-01T00:00:00Z',
  lastSignInAt: null,
  bannedUntil: null,
  disabled: false,
  revision: 0,
  admin: false,
  accountKind: 'staff',
  balance: 0,
  reserved: 0,
  available: 0
};
const eve: ConsoleUser = { ...bob, id: 'eve', email: 'eve@example.test', displayName: null, disabled: true };

const check = vi.fn(async () => undefined);

async function setup(installation?: Installation) {
  const { gate } = fakeConsole(installation);
  await gate.load();
  Object.assign(gate, { authorization: async () => ({ userId: 'alice' }) });
  TestBed.configureTestingModule({
    providers: [
      provideZonelessChangeDetection(),
      provideRouter([]),
      { provide: CONSOLE_SESSION, useValue: gate },
      { provide: CONSOLE_ACCESS, useValue: { client: {}, identity: signal(null), role: signal('admin'), check } }
    ]
  });
  const fixture = TestBed.createComponent(AddMemberPage);
  const element = fixture.nativeElement as HTMLElement;
  const settle = async () => {
    await new Promise(resolve => setTimeout(resolve));
    await fixture.whenStable();
  };
  await settle();
  const search = async () => {
    const input = element.querySelector<HTMLInputElement>('[name="search"]')!;
    input.value = 'bob';
    input.dispatchEvent(new Event('input'));
    await settle();
    element.querySelector('form')!.dispatchEvent(new Event('submit'));
    await settle();
  };
  const radio = (text: string) =>
    [...element.querySelectorAll('label')].find(label => label.textContent?.includes(text))!.querySelector('input')!;
  const submit = async () => {
    [...element.querySelectorAll('form')].at(-1)!.dispatchEvent(new Event('submit'));
    await settle();
  };
  return { element, settle, search, radio, submit };
}

describe('添加成员页', () => {
  beforeEach(() => {
    vi.mocked(findCandidates).mockReset().mockResolvedValue([bob, eve]);
    vi.mocked(addMember).mockReset().mockResolvedValue(undefined);
    check.mockClear();
  });

  it('找到账号，选角色，加入；默认是编辑者，页面不提邀请', async () => {
    const { element, search, radio, submit } = await setup();
    await search();
    expect(radio('编辑者').checked).toBe(true);
    radio('bob@example.test').click();
    radio('审核者').click();
    await submit();
    expect(addMember).toHaveBeenCalledExactlyOnceWith({ userId: 'alice' }, 'bob', 'reviewer');
    expect(element.querySelector('[role="status"]')?.textContent).toContain('已把 bob@example.test 加为审核者');
    expect(element.textContent).not.toContain('邀请');
  });

  it('已停用的账号选不了；没选账号时不提交', async () => {
    const { search, radio, submit } = await setup();
    await search();
    expect(radio('eve@example.test').disabled).toBe(true);
    await submit();
    expect(addMember).not.toHaveBeenCalled();
  });

  it('没找到账号时说明要先注册', async () => {
    vi.mocked(findCandidates).mockResolvedValue([]);
    const { element, search } = await setup();
    await search();
    expect(element.textContent).toContain('没有找到账号');
  });

  it('联合部署里没找到时说明只列出有管理权限的，不叫人去注册', async () => {
    vi.mocked(findCandidates).mockResolvedValue([]);
    const { element, search } = await setup(JOINT);
    await search();
    expect(element.textContent).toContain('没有找到。只列出本组织里有媒体管理权限的账号。');
    expect(element.textContent).not.toContain('注册并验证邮箱');
  });

  it('被拒绝时显示原因，选择保留', async () => {
    vi.mocked(addMember).mockRejectedValue(new Error('这个账号已经是成员，到「成员与权限」调整角色。'));
    const { element, search, radio, submit } = await setup();
    await search();
    radio('bob@example.test').click();
    await submit();
    expect(element.querySelector('[role="alert"]')?.textContent).toContain('已经是成员');
    expect(radio('bob@example.test').checked).toBe(true);
    expect(check).not.toHaveBeenCalled();
  });

  it('因为没有权限被拒绝时，让外壳重新核对角色', async () => {
    vi.mocked(addMember).mockRejectedValue(new ProductRequestError(403, '没有权限添加成员，只有管理员可以。'));
    const { element, search, radio, submit } = await setup();
    await search();
    radio('bob@example.test').click();
    await submit();
    expect(element.querySelector('[role="alert"]')?.textContent).toContain('没有权限添加成员');
    expect(check).toHaveBeenCalledOnce();
  });
});
