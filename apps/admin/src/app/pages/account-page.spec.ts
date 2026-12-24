import { provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { expect, it, vi } from 'vitest';
import type { AdminProfile } from '../admin-profile';
import { ConsoleAccount } from '../console/console-account';
import { fakeConsole } from '../console/console.testing';
import { CONSOLE_ACCESS } from '../ops/console-access';
import AccountPage from './account-page';

const profile = (displayName: string, revision: number): AdminProfile => ({
  userId: 'alice',
  displayName,
  revision,
  updatedAt: null,
  adminEnabled: true,
  accessDisabled: false
});

it('MEDIA-US-207 AC6：读到和保存的名称马上交给账号菜单，离开这一页以后还在', async () => {
  const parts = fakeConsole();
  await parts.signInAs('admin');
  const client = {
    adminProfile: async () => profile('小明', 1),
    saveAdminProfile: async (name: string) => profile(name, 2),
    adminAccountIdentity: async () => ({
      userId: 'alice',
      email: null,
      createdAt: '2026-01-01T00:00:00Z',
      lastSignInAt: null
    })
  };
  TestBed.configureTestingModule({
    providers: [
      provideZonelessChangeDetection(),
      { provide: ConsoleAccount, useValue: parts.account },
      { provide: CONSOLE_ACCESS, useValue: { client, identity: parts.account.identity, check: vi.fn() } }
    ]
  });
  const fixture = TestBed.createComponent(AccountPage);
  await vi.waitFor(() => expect(parts.account.displayName()).toBe('小明'));
  fixture.componentInstance.state.draft.set('小红');
  await fixture.componentInstance.state.save();
  await fixture.whenStable();
  expect(parts.account.displayName()).toBe('小红');
  fixture.destroy();
  expect(parts.account.displayName()).toBe('小红');
});
