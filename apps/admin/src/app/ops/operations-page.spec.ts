import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import { ProductRequestError } from '../product-client';
import type { ConsoleOperation } from '../product-client-console';
import OperationsPage from './operations-page';
import { fakeAccess, member, mountPage, operator } from './testing';

const operation = (change: Partial<ConsoleOperation>): ConsoleOperation => ({
  id: 1,
  actorId: operator,
  action: 'account-state',
  targetId: member,
  requestId: '10000000-0000-4000-8000-000000000009',
  before: { disabled: false, revision: 3 },
  after: { disabled: true, revision: 4, reason: '违规内容' },
  createdAt: '2026-12-02T00:00:00Z',
  ...change
});
const people = {
  [operator]: { email: 'owner@example.test', displayName: '站长' },
  [member]: { email: 'member@example.test', displayName: null }
};
const template = { key: 'poster', title: '海报', image: '/a.png', alt: '图', author: '甲', source: null, rights: null };

let access: ReturnType<typeof fakeAccess>;
let operations: Mock<typeof access.client.consoleOperations>;
const answer = (...rows: ConsoleOperation[]) => operations.mockResolvedValue({ rows, total: rows.length, people });

beforeEach(() => {
  access = fakeAccess();
  operations = vi.spyOn(access.client, 'consoleOperations');
  answer(operation({}));
});
afterEach(() => {
  document.body.replaceChildren();
  vi.restoreAllMocks();
});
const mount = () => mountPage(OperationsPage, access);

describe('操作记录', () => {
  it('列表写明操作人、对象和摘要，没登记的操作显示代码', async () => {
    answer(
      operation({}),
      operation({ id: 2, action: 'credits-adjust', after: { delta: 20, reason: '活动补发' } }),
      operation({ id: 3, action: 'future-action', actorId: '00000000-0000-0000-0000-000000000000', after: null })
    );
    const page = await mount();
    const [suspend, credits, future] = page.rows();
    expect(suspend).toContain('停用媒体访问 owner@example.test（站长） member@example.test 违规内容');
    expect(credits).toContain('增加积分');
    expect(credits).toContain('+20 积分，活动补发');
    expect(future).toContain('future-action 运维命令');
  });

  it('账号注销以后，他的停用和积分记录照常显示，对象写成已注销账号', async () => {
    answer(
      operation({ targetId: '已注销账号', after: { disabled: true, revision: 4 } }),
      operation({ id: 2, action: 'credits-adjust', targetId: '已注销账号', before: null, after: { delta: 20 } })
    );
    const page = await mount();
    const [suspend, credits] = page.rows();
    expect(suspend).toContain('停用媒体访问 owner@example.test（站长） 已注销账号 —');
    expect(credits).toContain('增加积分 owner@example.test（站长） 已注销账号 +20 积分');
    await page.view(1);
    expect(page.text('[aria-labelledby="operation-title"]')).toContain('已注销账号');
  });

  it('翻到第二页时按页码再读一次，显示那一页的记录，打开着的详情关掉', async () => {
    operations.mockImplementation(async (_query, { page }) => ({
      rows:
        page === 2 ?
          [operation({ id: 51, after: { disabled: false, revision: 5, reason: '申诉通过' } })]
        : [operation({})],
      total: 51,
      people
    }));
    const page = await mount();
    await page.view(0);
    expect(page.text('app-ops-pager')).toContain('第 1 页 / 共 2 页，共 51 条');
    await page.click('下一页');
    expect(operations.mock.lastCall![1]).toMatchObject({ page: 2, limit: 50 });
    expect(page.text('app-ops-pager')).toContain('第 2 页');
    expect(page.rows()).toHaveLength(1);
    expect(page.rows()[0]).toContain('恢复媒体访问');
    expect(page.rows()[0]).toContain('申诉通过');
    expect(page.root.querySelector('[aria-labelledby="operation-title"]')).toBeNull();
    expect(page.button('下一页').getAttribute('aria-disabled')).toBe('true');
  });

  it('详情列出可复制的标识、原因和写入前后的字段', async () => {
    const page = await mount();
    await page.view(0);
    expect(page.focused()).toBe('停用媒体访问');
    const detail = page.text('[aria-labelledby="operation-title"]');
    expect(detail).toContain(operator);
    expect(detail).toContain(member);
    expect(detail).toContain('10000000-0000-4000-8000-000000000009');
    expect(detail).toContain('已停用 否 是');
    expect(detail).toContain('原因 — 违规内容');
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } });
    await page.click('复制对象标识');
    expect(writeText).toHaveBeenCalledWith(member);
    expect(page.text('[aria-labelledby="operation-title"]')).toContain('已复制');
    vi.unstubAllGlobals();
    await page.click('关闭详情');
    expect(page.focused()).toBe('操作记录列表');
  });

  it('写入的内容当文字显示，不当 HTML', async () => {
    answer(operation({ after: { reason: '<img src=x onerror=alert(1)>' }, before: null }));
    const page = await mount();
    await page.view(0);
    expect(page.root.querySelector('img')).toBeNull();
    expect(page.text('[aria-labelledby="operation-title"]')).toContain('<img src=x onerror=alert(1)>');
  });

  it('模板发布按模板比较公开内容，旧记录说明没有保存明细', async () => {
    answer(
      operation({
        action: 'template-commit-release',
        after: {
          actorName: '发布人',
          message: '调整海报',
          templates: [
            { key: 'poster', before: template, after: { ...template, title: '新海报', rights: 'community-reference' } },
            { key: 'same', before: template, after: template },
            { key: 'new', before: null, after: template },
            { key: 'gone', before: template, after: null }
          ]
        }
      }),
      operation({ id: 2, action: 'template-commit-release', after: null, before: null })
    );
    const page = await mount();
    await page.view(0);
    const detail = () => page.text('[aria-labelledby="operation-title"]');
    expect(detail()).toContain('提交说明 调整海报');
    expect(detail()).toContain('更新 · poster');
    expect(detail()).toContain('标题 海报 新海报');
    expect(detail()).toContain('使用依据 — 社区参考');
    expect(detail()).toContain('公开标识、标题、封面和署名均无变化。');
    expect(detail()).toContain('新增 · new');
    expect(detail()).toContain('撤下 · gone');
    await page.view(1);
    expect(detail()).toContain('此记录未保存发布明细。');
  });

  it('按操作、人员和本地时间范围筛选，时间颠倒时不发请求', async () => {
    const page = await mount();
    await page.fill('操作人或对象', 'member');
    const action = page.root.querySelector<HTMLSelectElement>('select[name="action"]')!;
    action.value = 'credits-adjust';
    action.dispatchEvent(new Event('change'));
    await page.fill('起始时间', '2026-12-02T00:00');
    await page.fill('结束时间', '2026-12-01T00:00');
    await page.click('查找');
    expect(page.text('[role="alert"]')).toBe('起始时间必须早于结束时间。');
    expect(operations).toHaveBeenCalledTimes(1);
    await page.fill('结束时间', '2026-12-03T00:00');
    await page.click('查找');
    expect(operations.mock.lastCall![0]).toEqual({
      action: 'credits-adjust',
      search: 'member',
      from: new Date(2026, 11, 2).toISOString(),
      to: new Date(2026, 11, 3).toISOString()
    });
  });

  it('刷新失败保留内容，403 清空', async () => {
    const page = await mount();
    operations.mockRejectedValueOnce(new ProductRequestError(500, '产品服务暂不可用，原数据保留。'));
    await page.click('刷新');
    expect(page.rows()).toHaveLength(1);
    operations.mockRejectedValueOnce(new ProductRequestError(403, '账号或权限已失效，远程操作已暂停。'));
    await page.click('重试');
    expect(page.rows()).toHaveLength(0);
    expect(page.text()).not.toContain('member@example.test');
  });
});
