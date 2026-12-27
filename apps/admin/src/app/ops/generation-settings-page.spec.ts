import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import { ProductRequestError } from '../product-client';
import type { ConsoleGenerationSettings } from '../product-client-console';
import GenerationSettingsPage from './generation-settings-page';
import { fakeAccess, member, mountPage, operator } from './testing';

const FIELD = '每个账号最多同时生成几张图片';
const untouched: ConsoleGenerationSettings = {
  imageLimit: 3,
  revision: 0,
  updatedAt: null,
  updatedBy: null,
  people: {}
};
const changed = (imageLimit: number, revision: number, updatedBy = member): ConsoleGenerationSettings => ({
  imageLimit,
  revision,
  updatedAt: '2026-12-02T03:04:05Z',
  updatedBy,
  people: {
    [operator]: { email: 'owner@example.test', displayName: '站长' },
    [member]: { email: 'peer@example.test', displayName: null }
  }
});
let access: ReturnType<typeof fakeAccess>;
/** 数据库里现在的设置 */
let stored: ConsoleGenerationSettings;
let read: Mock<typeof access.client.consoleGenerationSettings>;
let write: Mock<typeof access.client.consoleSetImageLimit>;

beforeEach(() => {
  access = fakeAccess();
  stored = untouched;
  read = vi.spyOn(access.client, 'consoleGenerationSettings').mockImplementation(async () => stored);
  write = vi.spyOn(access.client, 'consoleSetImageLimit').mockImplementation(async (_actor, change) => {
    stored = changed(change.imageLimit, change.revision + 1, operator);
    return stored;
  });
});
afterEach(() => {
  document.body.replaceChildren();
  vi.restoreAllMocks();
});
const mount = () => mountPage(GenerationSettingsPage, access);

describe('生成设置', () => {
  it('从来没有改过时显示默认值，写明还没有人改过，也写明自建服务器另有总数', async () => {
    const page = await mount();
    expect(page.field(FIELD).value).toBe('3');
    expect(page.text()).toContain('现在是 3 张，这是默认值，还没有人改过。');
    expect(page.text()).toContain('自建服务器另有同时接单的总数');
    expect(page.text()).toContain('先到的那个生效');
  });

  it('改过以后显示是谁在什么时候改的；运维命令改的也说得清', async () => {
    stored = changed(5, 2);
    const page = await mount();
    expect(page.text()).toMatch(/现在是 5 张，上次由 peer@example\.test 于 2026\/12\/02 \d\d:04:05 修改。/);
    stored = changed(2, 3, '00000000-0000-0000-0000-000000000000');
    await page.click('刷新');
    expect(page.text()).toContain('现在是 2 张，上次由 运维命令 于');
    expect(page.field(FIELD).value).toBe('2');
  });

  it('确认后才保存，保存后显示新的上限和操作者', async () => {
    const page = await mount();
    await page.fill(FIELD, '5');
    await page.click('保存');
    expect(page.dialog()!.textContent).toContain('3 张 → 5 张');
    await page.click('取消');
    expect(write).not.toHaveBeenCalled();
    expect(page.field(FIELD).value).toBe('5');

    await page.click('保存');
    await page.click('改成 5 张');
    expect(write.mock.calls).toEqual([[operator, { imageLimit: 5, revision: 0, requestId: expect.any(String) }]]);
    expect(page.text('[role="status"].alert')).toContain('已改成 5 张');
    expect(page.text()).toContain('现在是 5 张，上次由 owner@example.test（站长） 于');
  });

  it.each(['0', '11', '1.5', '', '-2'])('填「%s」不保存，说明可以填 1 到 10，焦点回到输入框', async value => {
    const page = await mount();
    await page.fill(FIELD, value);
    await page.click('保存');
    expect(page.text('[role="alert"]')).toBe('请填写 1 到 10 的整数。');
    expect(document.activeElement).toBe(page.field(FIELD));
    expect(page.field(FIELD).getAttribute('aria-invalid')).toBe('true');
    expect(page.dialog()).toBeNull();
    await page.fill(FIELD, '4');
    expect(page.root.querySelector('[role="alert"]')).toBeNull();
    expect(write).not.toHaveBeenCalled();
  });

  it('填的和现在一样时先重新读一次：真的一样才说没有改动，已经被改过就说清楚', async () => {
    const page = await mount();
    await page.click('保存');
    expect(page.text('[role="status"].alert')).toBe('现在就是 3 张，没有改动。');

    stored = changed(8, 1);
    await page.click('保存');
    expect(page.text('[role="alert"]')).toContain('设置已经被改过，现在是 8 张');
    expect(page.field(FIELD).value).toBe('8');
    expect(write).not.toHaveBeenCalled();
  });

  it('后保存的人看到已经被改过，不盖掉前一个人的修改', async () => {
    const page = await mount();
    await page.fill(FIELD, '5');
    await page.click('保存');
    stored = changed(2, 1);
    write.mockRejectedValueOnce(new ProductRequestError(409, '数据版本已变化，请重试。', 'PT409', 'revision_conflict'));
    await page.click('改成 5 张');
    expect(page.text('[role="alert"]')).toMatch(
      /设置已经被改过，现在是 2 张，由 peer@example\.test 于 .+ 修改。请核对后再保存。/
    );
    expect(page.field(FIELD).value).toBe('2');
    await page.fill(FIELD, '5');
    await page.click('保存');
    await page.click('改成 5 张');
    expect(write.mock.lastCall![1]).toMatchObject({ imageLimit: 5, revision: 1 });
  });

  it('没收到答复时可以重试，沿用同一个请求标识；换一个数就是另一次操作', async () => {
    const page = await mount();
    write.mockRejectedValue(new ProductRequestError(0, '服务没有及时响应，请重试。'));
    await page.fill(FIELD, '5');
    await page.click('保存');
    await page.click('改成 5 张');
    expect(page.text('[role="alert"]')).toContain('可能已经生效');
    expect(page.field(FIELD).value).toBe('5');
    await page.click('重试');
    await page.click('保存');
    await page.click('改成 5 张');
    const [first, retried, again] = write.mock.calls.map(call => call[1].requestId);
    expect([retried, again]).toEqual([first, first]);
    await page.fill(FIELD, '6');
    await page.click('保存');
    await page.click('改成 6 张');
    expect(write.mock.lastCall![1].requestId).not.toBe(first);
  });

  it('重试的那次早就生效、这中间别人又改过：说清楚现在是多少，不说已改成自己填的', async () => {
    const page = await mount();
    write.mockRejectedValueOnce(new ProductRequestError(0, '服务没有及时响应，请重试。'));
    await page.fill(FIELD, '5');
    await page.click('保存');
    await page.click('改成 5 张');
    stored = changed(2, 2);
    write.mockResolvedValueOnce(stored);
    await page.click('重试');
    expect(page.text('[role="alert"]')).toContain('设置已经被改过，现在是 2 张，由 peer@example.test 于');
    expect(page.text()).not.toContain('已改成 5 张');
  });

  it('被别人抢先改过、重新读取又失败：仍然说明这次没有保存', async () => {
    const page = await mount();
    await page.fill(FIELD, '5');
    await page.click('保存');
    write.mockRejectedValueOnce(new ProductRequestError(409, '数据版本已变化，请重试。', 'PT409', 'revision_conflict'));
    read.mockRejectedValueOnce(new ProductRequestError(0, '服务没有及时响应，请重试。'));
    await page.click('改成 5 张');
    expect(page.text()).toContain('设置已经被改过，这次修改没有保存。');
  });

  it('保存没有得到答复、其实已经生效：重新读取后看得到新的上限', async () => {
    const page = await mount();
    write.mockImplementationOnce(async (_actor, change) => {
      stored = changed(change.imageLimit, change.revision + 1, operator);
      throw new ProductRequestError(0, '服务没有及时响应，请重试。');
    });
    await page.fill(FIELD, '5');
    await page.click('保存');
    await page.click('改成 5 张');
    await page.click('刷新');
    expect(page.text()).toContain('现在是 5 张，上次由 owner@example.test（站长） 于');
    expect(page.root.querySelector('[role="alert"]')).toBeNull();
  });

  it('读取失败可以重试，读到之前不能保存', async () => {
    read.mockRejectedValueOnce(new ProductRequestError(404, '数据库版本低于当前后台，请先升级数据库。'));
    const page = await mount();
    expect(page.text('[role="alert"]')).toContain('请先升级数据库');
    expect(page.root.querySelector('form')).toBeNull();
    await page.click('重试');
    expect(page.field(FIELD).value).toBe('3');
  });

  it.each([401, 403])('保存得到 %i 时清空整页', async status => {
    const page = await mount();
    write.mockRejectedValueOnce(new ProductRequestError(status, '账号或权限已失效，远程操作已暂停。'));
    await page.fill(FIELD, '5');
    await page.click('保存');
    await page.click('改成 5 张');
    expect(page.root.querySelector('form')).toBeNull();
  });

  it('不是管理员时不读取，也不显示表单', async () => {
    access.role.set('merger');
    const page = await mount();
    expect(page.text()).toContain('没有权限');
    expect(page.root.querySelector('form')).toBeNull();
    expect(read).not.toHaveBeenCalled();
  });
});
