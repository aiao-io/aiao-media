import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import { ProductRequestError } from '../product-client';
import type { ConsoleTask, ConsoleUsage } from '../product-client-console';
import TasksPage from './tasks-page';
import { fakeAccess, member, mountPage } from './testing';

const task = (change: Partial<ConsoleTask> = {}): ConsoleTask => ({
  id: '20000000-0000-4000-8000-000000000001',
  userId: member,
  email: 'member@example.test',
  operation: 'text-to-image',
  modelId: 'image-01',
  modelLabel: '海螺图片',
  state: 'charged',
  credits: 12,
  createdAt: '2026-12-02T00:00:00Z',
  endedAt: '2026-12-02T00:01:00Z',
  ...change
});
const old = task({
  id: '20000000-0000-4000-8000-000000000002',
  operation: null,
  modelId: null,
  modelLabel: null,
  state: 'released',
  credits: 5,
  endedAt: null
});
const counts = { tasks: 3, charged: 1, released: 1, reserved: 1, credits: 12, reservedCredits: 7 };
const usage: ConsoleUsage = {
  rows: [{ day: '2026-12-02', operation: 'text-to-image', modelId: 'image-01', modelLabel: '海螺图片', ...counts }],
  totals: counts
};

let access: ReturnType<typeof fakeAccess>;
let tasks: Mock<typeof access.client.consoleTasks>;
let totals: Mock<typeof access.client.consoleUsage>;

beforeEach(() => {
  access = fakeAccess();
  tasks = vi.spyOn(access.client, 'consoleTasks').mockResolvedValue({ rows: [task(), old], total: 2 });
  totals = vi.spyOn(access.client, 'consoleUsage').mockResolvedValue(usage);
});
afterEach(() => {
  document.body.replaceChildren();
  vi.restoreAllMocks();
});
const mount = () => mountPage(TasksPage, access);
const section = '[aria-labelledby="usage-title"]';

describe('任务与用量', () => {
  it('默认读最近 30 个本地自然日，列表和用量用同一组条件', async () => {
    await mount();
    const now = new Date();
    const day = (offset: number) => new Date(now.getFullYear(), now.getMonth(), now.getDate() + offset).toISOString();
    expect(tasks.mock.lastCall![0]).toEqual({
      from: day(-29),
      to: day(1),
      operation: '',
      model: '',
      state: '',
      search: ''
    });
    expect(totals.mock.lastCall![0]).toEqual(tasks.mock.lastCall![0]);
    expect(totals.mock.lastCall![1]).toBe(Intl.DateTimeFormat().resolvedOptions().timeZone);
  });

  it('旧任务显示未记录，退回的写成未扣费；没有通道筛选，也没有客户端上报的请求次数', async () => {
    const page = await mount();
    expect(page.rows()[0]).toContain('member@example.test 文字生成图片 已扣费 12 海螺图片（image-01）');
    expect(page.rows()[1]).toContain('未记录 未扣费 0（原定 5） 未记录');
    expect(page.rows()[1]).toMatch(/未记录 查看$/);
    expect(page.text()).not.toMatch(/通道|请求次数|已退回/);
  });

  it('用量按天、能力类型和模型列出，冻结积分单列，不加进已扣积分', async () => {
    const page = await mount();
    expect(page.text(`${section} dl`)).toBe('任务 3 已扣费 1 未扣费 1 冻结中 1 已扣积分 12 冻结积分（不算消费） 7');
    expect(page.text(`${section} tbody`)).toBe('2026-12-02 文字生成图片 海螺图片（image-01） 3 1 1 1 12 7');
    expect(page.text(section)).not.toContain('19');
  });

  it('详情用文字写出全部字段，标识可以复制，关闭后焦点回到列表', async () => {
    const page = await mount();
    await page.view(0);
    expect(page.focused()).toBe('任务详情');
    const detail = page.text('[aria-labelledby="task-title"]');
    for (const value of [
      task().id,
      member,
      'member@example.test',
      '文字生成图片',
      '海螺图片（image-01）',
      '已扣费',
      '12'
    ])
      expect(detail).toContain(value);
    expect(page.button('复制任务标识')).toBeTruthy();
    await page.click('关闭详情');
    expect(page.focused()).toBe('任务列表');
  });

  it('按能力、模型、状态和账号筛选', async () => {
    const page = await mount();
    await page.fill('能力类型', 'text-to-video');
    await page.fill('模型标识', ' video-01 ');
    await page.fill('状态', 'reserved');
    await page.fill('账号或任务', 'member');
    await page.click('查找');
    expect(tasks.mock.lastCall![0]).toMatchObject({
      operation: 'text-to-video',
      model: 'video-01',
      state: 'reserved',
      search: 'member'
    });
    expect(tasks.mock.lastCall![1]).toMatchObject({ page: 1, limit: 50 });
    expect(page.root.querySelector('datalist option')?.getAttribute('value')).toBe('image-01');
  });

  it('范围超过 93 天或没有选全时说明用量不可用，任务列表照常读取', async () => {
    const page = await mount();
    await page.fill('起始时间', '2026-01-01T00:00');
    await page.fill('结束时间', '2026-04-04T00:00');
    await page.click('查找');
    expect(totals).toHaveBeenCalledTimes(2);
    await page.fill('结束时间', '2026-04-04T00:01');
    await page.click('查找');
    expect(page.text(section)).toContain('最多汇总 93 天');
    expect(totals).toHaveBeenCalledTimes(2);
    expect(tasks).toHaveBeenCalledTimes(3);
    await page.fill('起始时间', '');
    await page.click('查找');
    expect(page.text(section)).toContain('用量要先选好起始和结束时间');
    expect(tasks.mock.lastCall![0].from).toBeNull();
  });

  it('时间颠倒时不发请求', async () => {
    const page = await mount();
    await page.fill('起始时间', '2026-12-03T00:00');
    await page.fill('结束时间', '2026-12-02T00:00');
    await page.click('查找');
    expect(page.text('[role="alert"]')).toBe('起始时间必须早于结束时间。');
    expect(tasks).toHaveBeenCalledTimes(1);
  });

  it('用量读不到时任务列表不受影响，各自重试', async () => {
    totals.mockRejectedValueOnce(new ProductRequestError(500, '产品服务暂不可用，原数据保留。'));
    const page = await mount();
    expect(page.rows()).toHaveLength(2);
    expect(page.text(section)).toContain('产品服务暂不可用');
    await page.click('重试');
    expect(page.text(section)).toContain('2026-12-02');
    expect(tasks).toHaveBeenCalledTimes(1);
  });

  it('联合部署说明暂不提供，不显示筛选和错误', async () => {
    vi.restoreAllMocks();
    access = fakeAccess('platform-sso');
    vi.stubGlobal('fetch', vi.fn());
    const page = await mount();
    expect(page.text()).toContain('联合部署暂不提供');
    expect(page.root.querySelector('form')).toBeNull();
    expect(page.root.querySelector('[role="alert"]')).toBeNull();
    expect(fetch).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  });
});
