import type { I18n } from '@aiao/rx-i18n';
import { provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import type { PushableBadgeOptions } from '@rx-admin-template/collaboration/auth';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createWorkbenchI18n } from '../i18n/workbench-i18n';
import { PushableBadge } from './pushable-badge';

const mocks = vi.hoisted(() => ({
  shell: { i18n: undefined as unknown as I18n },
  dispose: vi.fn<() => void>(),
  mount: vi.fn<(host: HTMLElement, options: PushableBadgeOptions) => () => void>()
}));

vi.mock('@rx-admin-template/collaboration/auth', async importOriginal => ({
  ...(await importOriginal<typeof import('@rx-admin-template/collaboration/auth')>()),
  mountPushableBadge: mocks.mount
}));
vi.mock('./workbench-shell', () => ({ workbenchShell: mocks.shell }));

describe('侧栏菜单上的未推送条数', () => {
  beforeEach(() => {
    mocks.shell.i18n = createWorkbenchI18n();
    mocks.mount.mockReset().mockReturnValue(mocks.dispose);
    mocks.dispose.mockReset();
    TestBed.configureTestingModule({ providers: [provideZonelessChangeDetection()] });
  });
  afterEach(() => {
    TestBed.resetTestingModule();
    mocks.shell.i18n.destroy();
  });

  it('宿主把实体交给协作包的徽标，翻译委托工作台运行时；卸载时释放', async () => {
    const fixture = TestBed.createComponent(PushableBadge);
    fixture.componentRef.setInput('entity', 'media/PromptTemplate');
    await fixture.whenStable();
    expect(mocks.mount).toHaveBeenCalledOnce();
    const [host, options] = mocks.mount.mock.calls[0]!;
    expect(host.tagName).toBe('SPAN');
    expect(options.entity).toBe('media/PromptTemplate');
    expect(options.translate?.('collaboration.未推送 {v0} 条记录', { v0: '2' })).toBe('未推送 2 条记录');
    fixture.destroy();
    expect(mocks.dispose).toHaveBeenCalledOnce();
    const plain = TestBed.createComponent(PushableBadge);
    await plain.whenStable();
    expect(mocks.mount.mock.calls[1]![1].entity).toBeUndefined();
  });
});
