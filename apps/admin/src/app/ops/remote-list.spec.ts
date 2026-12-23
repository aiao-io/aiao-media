import { Component, inject } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ProductRequestError } from '../product-client';
import { CONSOLE_ACCESS } from './console-access';
import { OpsSession } from './ops-session';
import { injectRemoteList } from './remote-list';
import { deferred, fakeAccess } from './testing';

interface Page {
  rows: string[];
  total: number;
}
const load = vi.fn<(query: string, page: { page: number; limit: number; signal: AbortSignal }) => Promise<Page>>();

@Component({ template: '', providers: [OpsSession] })
class Host {
  readonly session = inject(OpsSession);
  readonly list = injectRemoteList<string, Page>({ limit: 2, query: '', load, total: data => data.total });
}

function mount(access = fakeAccess()) {
  TestBed.configureTestingModule({ providers: [{ provide: CONSOLE_ACCESS, useValue: access }] });
  const fixture = TestBed.createComponent(Host);
  fixture.detectChanges();
  const stable = async () => {
    await fixture.whenStable();
    fixture.detectChanges();
    await fixture.whenStable();
  };
  return { access, fixture, stable, ...fixture.componentInstance };
}

beforeEach(() => {
  load.mockReset().mockImplementation(async (query, { page }) => ({ rows: [`${query}${page}`], total: 5 }));
});

describe('远程列表', () => {
  it('进入页面读第一页，翻页和换条件由服务端分页', async () => {
    const { list, stable } = mount();
    await stable();
    expect(list.view()).toMatchObject({ page: 1, data: { rows: ['1'] } });
    expect(list.pages()).toBe(3);
    await list.go(3);
    expect(list.view()).toMatchObject({ page: 3, data: { rows: ['3'] } });
    await list.search('a');
    expect(load).toHaveBeenLastCalledWith('a', expect.objectContaining({ page: 1, limit: 2 }));
    expect(list.view()).toMatchObject({ query: 'a', page: 1 });
  });

  it('翻页失败时内容和页码都不变，重试读的是刚才要的那一页', async () => {
    const { list, stable } = mount();
    await stable();
    load.mockRejectedValueOnce(new ProductRequestError(0, '连接不上服务，请检查网络后重试。'));
    await list.go(2);
    expect(list.view()).toMatchObject({ page: 1, data: { rows: ['1'] } });
    expect(list.failure()?.message).toContain('连接不上服务');
    expect(list.loading()).toBe(false);
    await list.reload();
    expect(list.view()).toMatchObject({ page: 2, data: { rows: ['2'] } });
    expect(list.failure()).toBeNull();
  });

  it.each([
    new ProductRequestError(401, '账号或权限已失效，远程操作已暂停。'),
    new ProductRequestError(403, '账号或权限已失效，远程操作已暂停。'),
    new Error('登录已失效，请刷新页面后重新登录。')
  ])('登录失效或没有权限时清空内容：$message', async error => {
    const { list, session, stable } = mount();
    await stable();
    load.mockRejectedValueOnce(error);
    await list.go(2);
    await stable();
    expect(list.view()).toBeNull();
    expect(session.owner()).toBeNull();
    expect(session.refused()).toBeTruthy();
    session.recheck();
    await stable();
    expect(list.view()).toMatchObject({ page: 2 });
  });

  it('后发的请求作准，先发后到的结果丢掉并且被取消', async () => {
    const { list, stable } = mount();
    await stable();
    const slow = deferred<Page>();
    load.mockReturnValueOnce(slow.promise);
    const first = list.search('慢');
    const { signal } = load.mock.lastCall![1];
    await list.search('快');
    expect(signal.aborted).toBe(true);
    slow.resolve({ rows: ['旧结果'], total: 1 });
    await first;
    expect(list.view()).toMatchObject({ query: '快', data: { rows: ['快1'] } });
  });

  it('换账号时清空内容，上一个账号的迟到结果不会显示出来', async () => {
    const { list, access, stable } = mount();
    await stable();
    const slow = deferred<Page>();
    load.mockReturnValueOnce(slow.promise);
    const pending = list.go(2);
    const next = deferred<Page>();
    load.mockReturnValueOnce(next.promise);
    access.identity.set({ id: 'another-account', email: 'another@example.test' });
    slow.resolve({ rows: ['上一个账号的内容'], total: 1 });
    await pending;
    expect(list.view()?.data.rows).not.toContain('上一个账号的内容');
    await stable().catch(() => undefined);
    expect(list.view()).toBeNull();
    next.resolve({ rows: ['新账号的内容'], total: 1 });
    await stable();
    expect(list.view()?.data.rows).toEqual(['新账号的内容']);
  });

  it('同一账号刷新登录信息不重新读取', async () => {
    const { access, stable } = mount();
    await stable();
    access.identity.set({ id: access.identity()!.id, email: 'renamed@example.test' });
    await stable();
    expect(load).toHaveBeenCalledTimes(1);
  });

  it.each([null, undefined, 'editor', 'viewer'] as const)('角色是 %s 时不发请求', async role => {
    const access = fakeAccess();
    access.role.set(role);
    const { list, stable } = mount(access);
    await stable();
    await list.reload();
    expect(load).not.toHaveBeenCalled();
    access.role.set('admin');
    await stable();
    expect(load).toHaveBeenCalledTimes(1);
  });

  it('离开页面时取消在途请求', async () => {
    const { fixture, list, stable } = mount();
    await stable();
    load.mockReturnValueOnce(new Promise(() => undefined));
    void list.go(2);
    const { signal } = load.mock.lastCall![1];
    fixture.destroy();
    expect(signal.aborted).toBe(true);
  });
});
