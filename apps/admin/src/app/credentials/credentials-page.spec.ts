import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import { deferred, fakeAccess, mountPage, operator } from '../ops/testing';
import { ProductRequestError } from '../product-client';
import type { ConsoleConnection, ConsoleCredentials } from '../product-client-console';
import CredentialsPage from './credentials-page';

const relay: ConsoleConnection = {
  id: 'connection-1',
  key: 'relay',
  name: '中转站',
  configured: false,
  updatedAt: null,
  updatedBy: null,
  waiting: [
    { kind: 'image-model', id: 'model-1', name: '出图', key: 'draw' },
    { kind: 'media-capability', id: 'capability-1', name: '朗读', key: 'speech' }
  ]
};
const minimax: ConsoleConnection = {
  ...relay,
  id: 'connection-2',
  key: 'minimax',
  name: 'MiniMax',
  configured: true,
  updatedAt: '2026-12-24T01:00:00Z',
  updatedBy: { id: operator, email: 'owner@example.test', displayName: '站长' },
  waiting: []
};
/** 只在单测里用的假地址和假密钥 */
const address = 'https://provider.example.test/v1';
const key = 'fixture-secret-key';

let access: ReturnType<typeof fakeAccess>;
let stored: ConsoleCredentials;
let read: Mock<typeof access.client.consoleCredentials>;
let set: Mock<typeof access.client.consoleSetCredential>;
let clear: Mock<typeof access.client.consoleClearCredential>;

const change = (id: string, next: Partial<ConsoleConnection>): ConsoleConnection => {
  stored = { ...stored, connections: stored.connections.map(item => (item.id === id ? { ...item, ...next } : item)) };
  return stored.connections.find(item => item.id === id)!;
};
const saved = {
  configured: true,
  updatedAt: '2026-12-24T02:00:00Z',
  updatedBy: { id: operator, email: 'owner@example.test', displayName: '站长' },
  waiting: []
};

beforeEach(() => {
  TestBed.configureTestingModule({ providers: [provideRouter([])] });
  access = fakeAccess();
  stored = { enabled: true, connections: [minimax, relay] };
  read = vi.spyOn(access.client, 'consoleCredentials').mockImplementation(async () => stored);
  set = vi.spyOn(access.client, 'consoleSetCredential').mockImplementation(async (_actor, id) => change(id, saved));
  clear = vi
    .spyOn(access.client, 'consoleClearCredential')
    .mockImplementation(async (_actor, id) => change(id, { configured: false, updatedAt: null, updatedBy: null }));
});
afterEach(() => {
  document.body.replaceChildren();
  vi.restoreAllMocks();
});

const mount = () => mountPage(CredentialsPage, access);
type Page = Awaited<ReturnType<typeof mount>>;
const row = (page: Page, id: string) => page.root.querySelector<HTMLElement>(`[data-connection="${id}"]`)!;
const inputs = () => [...document.querySelectorAll<HTMLInputElement>('input')];
/** 页面上任何地方（文字、属性、输入框、存储）都找不到填过的地址和密钥。 */
const traces = () => {
  const values = inputs().map(item => item.value);
  const storage = [JSON.stringify(localStorage), JSON.stringify(sessionStorage)];
  return [document.body.innerHTML, ...values, ...storage].join('\n');
};
const fillIn = async (page: Page, name = '中转站') => {
  await page.click(`设置「${name}」的密钥`);
  await page.fill('供应商地址', address);
  await page.fill('密钥', key);
};

describe('供应商密钥', () => {
  it('列出每个连接：设没设过、谁在什么时候设的、哪些公开的条目在等它', async () => {
    const page = await mount();
    expect(row(page, 'connection-2').textContent).toContain('已设置');
    expect(row(page, 'connection-2').textContent).toContain('owner@example.test（站长）');
    expect(row(page, 'connection-2').textContent).toContain('2026');
    const waiting = row(page, 'connection-1').textContent;
    expect(waiting).toContain('还没设置');
    expect(waiting).toContain('图片模型「出图」');
    expect(waiting).toContain('音视频能力「朗读」');
    expect(inputs()).toEqual([]);
  });

  it('主干上还没有连接：说明先新建并合并，给出去处', async () => {
    stored = { enabled: true, connections: [] };
    const page = await mount();
    expect(page.text('[data-testid="credentials-empty"]')).toContain('先新建供应商连接，合并到主干');
    expect(page.root.querySelector('[data-testid="credentials-empty"] a')?.getAttribute('href')).toBe(
      '/entities/media/ProviderConnection'
    );
  });

  it('能力还没改由工作台发布：说明现在设置不影响用户端，确认时也这样说', async () => {
    stored = { ...stored, enabled: false };
    const page = await mount();
    expect(page.text('[data-testid="credentials-inactive"]')).toContain('还不影响用户端');
    await fillIn(page);
    await page.click('保存');
    expect(page.dialog()?.textContent).toContain('还不影响用户端');
  });

  it('设置：填好、确认之后才发出去，成功后重新读取，焦点回到这个连接', async () => {
    const page = await mount();
    await page.click('设置「中转站」的密钥');
    expect(inputs().map(item => item.value)).toEqual(['', '']);
    expect(page.field('密钥').type).toBe('password');
    expect(inputs().every(item => /off|new-password/.test(item.autocomplete))).toBe(true);
    expect(document.activeElement).toBe(page.field('供应商地址'));
    await page.fill('供应商地址', address);
    await page.fill('密钥', key);
    await page.click('保存');
    expect(set).not.toHaveBeenCalled();
    expect(page.dialog()?.textContent).toContain('中转站');
    expect(page.dialog()?.textContent).toContain(address);
    expect(page.dialog()?.textContent).not.toContain(key);
    await page.click('保存并生效');
    expect(set).toHaveBeenCalledExactlyOnceWith(operator, 'connection-1', {
      baseUrl: address,
      apiKey: key,
      requestId: expect.any(String)
    });
    expect(row(page, 'connection-1').textContent).toContain('已设置');
    expect(page.text('[data-testid="credentials-notice"]')).toContain('「中转站」的地址和密钥已保存');
    expect(read).toHaveBeenCalledTimes(2);
    expect(page.focused()).toBe('更换「中转站」的密钥');
    expect(traces()).not.toContain(key);
    expect(traces()).not.toContain(address);
  });

  it('更换：不预填，说明读不回来、两样都要重新填', async () => {
    const page = await mount();
    await page.click('更换「MiniMax」的密钥');
    expect(inputs().map(item => item.value)).toEqual(['', '']);
    expect(row(page, 'connection-2').textContent).toContain('存过的读不回来');
  });

  it('填错时在对应的框旁边说明，不打开确认，也不重复填过的内容', async () => {
    const page = await mount();
    await page.click('设置「中转站」的密钥');
    await page.click('保存');
    expect(page.field('供应商地址').getAttribute('aria-invalid')).toBe('true');
    await page.fill('供应商地址', 'http://plain.example.test');
    await page.fill('密钥', 'has space');
    await page.click('保存');
    expect(page.dialog()).toBeNull();
    const text = row(page, 'connection-1').textContent;
    expect(text).toContain('地址要以 https:// 开头');
    expect(text).toContain('密钥只能是看得见的英文字符');
    expect(text).not.toContain('plain.example.test');
    expect(text).not.toContain('has space');
    expect(document.activeElement).toBe(page.field('供应商地址'));
    await page.fill('供应商地址', 'https://203.0.113.7/v1');
    await page.click('保存');
    expect(page.field('供应商地址').getAttribute('aria-invalid')).toBe('true');
    for (const label of ['供应商地址', '密钥']) {
      const field = page.field(label);
      const message = document.getElementById(field.getAttribute('aria-describedby') ?? '');
      expect(message?.textContent?.trim(), label).toBeTruthy();
    }
    expect(set).not.toHaveBeenCalled();
  });

  it('确认时取消：不发出去，填好的留着可以改', async () => {
    const page = await mount();
    await fillIn(page);
    await page.click('保存');
    page.dialog()!.querySelector<HTMLButtonElement>('[data-confirm-cancel]')!.click();
    await page.stable();
    expect(set).not.toHaveBeenCalled();
    expect(page.field('密钥').value).toBe(key);
  });

  it('发出去之后输入框马上清空，不等服务端答复', async () => {
    const answer = deferred<ConsoleConnection>();
    set.mockReturnValue(answer.promise);
    const page = await mount();
    await fillIn(page);
    await page.click('保存');
    await page.click('保存并生效');
    expect(traces()).not.toContain(key);
    expect(page.button('更换「MiniMax」的密钥').getAttribute('aria-disabled')).toBe('true');
    answer.resolve(change('connection-1', saved));
    await page.stable();
    expect(page.button('更换「MiniMax」的密钥').getAttribute('aria-disabled')).toBeNull();
  });

  it('关掉表单或换到另一个连接，填过的不留下', async () => {
    const page = await mount();
    await fillIn(page);
    await page.click('取消');
    expect(traces()).not.toContain(key);
    expect(page.focused()).toBe('设置「中转站」的密钥');
    await fillIn(page);
    await page.click('更换「MiniMax」的密钥');
    expect(inputs().map(item => item.value)).toEqual(['', '']);
  });

  it('正在填的连接从主干上删掉了：说明原因，填过的清空，连接再回来也不出现', async () => {
    const page = await mount();
    await fillIn(page);
    const before = stored;
    stored = { ...stored, connections: [minimax] };
    await page.click('刷新');
    expect(page.text('[data-testid="credentials-notice"]')).toContain('已经不在主干上');
    stored = before;
    await page.click('刷新');
    expect(row(page, 'connection-1')).not.toBeNull();
    expect(inputs()).toEqual([]);
    expect(traces()).not.toContain(key);
  });

  it('换了账号：表单关掉、填过的清空，重新读取', async () => {
    const page = await mount();
    await fillIn(page);
    access.identity.set({ id: 'another', email: 'another@example.test' });
    await page.stable();
    expect(inputs()).toEqual([]);
    expect(traces()).not.toContain(key);
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('确认框开着时换了账号：不发出去', async () => {
    const page = await mount();
    await fillIn(page);
    await page.click('保存');
    access.identity.set({ id: 'another', email: 'another@example.test' });
    await page.stable();
    expect(page.dialog()).toBeNull();
    expect(set).not.toHaveBeenCalled();
    expect(traces()).not.toContain(key);
  });

  it('清除：确认框写明后果，确认后才清', async () => {
    const page = await mount();
    await page.click('清除「MiniMax」的密钥');
    expect(page.dialog()?.textContent).toContain('会从用户端消失');
    expect(clear).not.toHaveBeenCalled();
    await page.click('清除密钥');
    expect(clear).toHaveBeenCalledExactlyOnceWith(operator, 'connection-2', expect.any(String));
    expect(row(page, 'connection-2').textContent).toContain('还没设置');
    expect(page.text('[data-testid="credentials-notice"]')).toContain('已清除');
    expect(page.focused()).toBe('设置「MiniMax」的密钥');
  });

  it('没设过的连接没有清除', async () => {
    const page = await mount();
    expect(() => page.button('清除「中转站」的密钥')).toThrow();
  });

  it('被拒绝：说明原因，提示重新填写，不带出填过的内容', async () => {
    set.mockRejectedValue(new ProductRequestError(404, '主干上没有这个连接了，可能刚被删掉。', 'PT404'));
    const page = await mount();
    await fillIn(page);
    await page.click('保存');
    await page.click('保存并生效');
    expect(page.text('[role="alert"]')).toContain('主干上没有这个连接了');
    expect(read).toHaveBeenCalledTimes(2);
    expect(traces()).not.toContain(key);
  });

  it.each([
    ['已经生效', true, '刚才那次已经生效'],
    ['没看到生效', false, '还没有看到这次操作生效']
  ])('没收到答复：重新读取核对，%s', async (_name, applied, message) => {
    set.mockImplementation(async (_actor, id) => {
      if (applied) change(id, saved);
      throw new ProductRequestError(0, '服务没有及时响应，请重试。');
    });
    const page = await mount();
    await fillIn(page);
    await page.click('保存');
    await page.click('保存并生效');
    expect(page.text('[data-testid="credentials-notice"]')).toContain(message);
    expect(traces()).not.toContain(key);
  });

  it('没收到答复，期间别的管理员换了密钥：不当成自己那次生效', async () => {
    set.mockImplementation(async (_actor, id) => {
      change(id, { ...saved, updatedBy: { id: 'another', email: 'another@example.test', displayName: null } });
      throw new ProductRequestError(0, '服务没有及时响应，请重试。');
    });
    const page = await mount();
    await page.click('更换「MiniMax」的密钥');
    await page.fill('供应商地址', address);
    await page.fill('密钥', key);
    await page.click('保存');
    await page.click('保存并生效');
    expect(page.text('[data-testid="credentials-notice"]')).toContain('还没有看到这次操作生效');
  });

  it('没收到答复，核对期间点刷新：不打断核对，照样看出已经生效', async () => {
    const page = await mount();
    set.mockImplementation(async (_actor, id) => {
      change(id, saved);
      throw new ProductRequestError(0, '服务没有及时响应，请重试。');
    });
    const checking = deferred<ConsoleCredentials>();
    read.mockImplementationOnce(signal => {
      signal?.addEventListener('abort', () => checking.reject(new DOMException('aborted', 'AbortError')));
      return checking.promise;
    });
    await fillIn(page);
    await page.click('保存');
    await page.click('保存并生效');
    expect(page.button('刷新').getAttribute('aria-disabled')).toBe('true');
    await page.click('刷新');
    checking.resolve(stored);
    await page.stable();
    expect(read).toHaveBeenCalledTimes(2);
    expect(page.text('[data-testid="credentials-notice"]')).toContain('刚才那次已经生效');
  });

  it('没收到答复，重新读取也失败：不下结论', async () => {
    const page = await mount();
    set.mockRejectedValue(new ProductRequestError(0, '服务没有及时响应，请重试。'));
    read.mockRejectedValue(new ProductRequestError(0, '连接不上服务，请检查网络后重试。'));
    await fillIn(page);
    await page.click('保存');
    await page.click('保存并生效');
    expect(page.text('[data-testid="credentials-notice"]')).toContain('可能已经生效');
    expect(row(page, 'connection-1').textContent).toContain('还没设置');
  });

  it('权限被撤：整页清空', async () => {
    const page = await mount();
    set.mockRejectedValue(new ProductRequestError(403, '账号或权限已失效，远程操作已暂停。'));
    await fillIn(page);
    await page.click('保存');
    await page.click('保存并生效');
    expect(row(page, 'connection-1')).toBeNull();
    expect(page.text()).toContain('账号或权限已失效');
  });

  it('不是管理员：没有内容，也不发请求', async () => {
    access.role.set('editor');
    const page = await mount();
    expect(page.text()).toContain('只对管理员开放');
    expect(read).not.toHaveBeenCalled();
  });

  it('读取失败：说明原因，可以重试', async () => {
    read.mockRejectedValueOnce(new ProductRequestError(404, '数据库版本低于当前后台，请先升级数据库。'));
    const page = await mount();
    expect(page.text('[role="alert"]')).toContain('请先升级数据库');
    await page.click('重试');
    expect(row(page, 'connection-1')).not.toBeNull();
  });
});
