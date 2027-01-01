import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import { ProductRequestError } from '../product-client';
import type { ConsoleCredits, ConsoleUser } from '../product-client-console';
import { deferred, fakeAccess, member, mountPage, operator } from './testing';
import UsersPage from './users-page';

const user = (change: Partial<ConsoleUser> = {}): ConsoleUser => ({
  id: member,
  email: 'member@example.test',
  displayName: '小明',
  createdAt: '2026-12-01T00:00:00Z',
  lastSignInAt: null,
  bannedUntil: null,
  disabled: false,
  revision: 3,
  admin: false,
  accountKind: null,
  balance: 100,
  reserved: 10,
  available: 90,
  ...change
});
const owner = user({ id: operator, email: 'owner@example.test', admin: true, displayName: null });
const otherAdmin = user({ id: '10000000-0000-4000-8000-000000000003', email: 'admin@example.test', admin: true });
const credits = (change: Partial<ConsoleCredits> = {}): ConsoleCredits => ({
  account: { balance: 100, reserved: 10, available: 90 },
  rows: [],
  total: 0,
  people: { [operator]: { email: 'owner@example.test', displayName: null } },
  ...change
});
const entry = (delta: number, requestId: string, reason = '活动补发') => ({
  id: 9,
  user_id: member,
  actor_id: operator,
  delta,
  balance_after: 100 + delta,
  reason,
  source: 'admin' as const,
  request_id: requestId,
  created_at: '2026-12-02T00:00:00Z'
});

let access: ReturnType<typeof fakeAccess>;
let users: Mock<typeof access.client.consoleUsers>;
let ledger: Mock<typeof access.client.consoleCredits>;
let adjust: Mock<typeof access.client.consoleAdjustCredits>;
let state: Mock<typeof access.client.consoleSetAccount>;

beforeEach(() => {
  access = fakeAccess();
  const everyone = [owner, user(), otherAdmin];
  users = vi.spyOn(access.client, 'consoleUsers').mockImplementation(async ({ search }) => {
    const rows = everyone.filter(row => !search || row.id === search);
    return { rows, total: search ? rows.length : 60 };
  });
  ledger = vi.spyOn(access.client, 'consoleCredits').mockResolvedValue(credits());
  adjust = vi
    .spyOn(access.client, 'consoleAdjustCredits')
    .mockImplementation(async (_actor, _target, change) => entry(change.delta, change.requestId, change.reason));
  state = vi
    .spyOn(access.client, 'consoleSetAccount')
    .mockImplementation(async (_actor, _target, change) => ({ disabled: change.disabled, revision: 4 }));
});
afterEach(() => {
  document.body.replaceChildren();
  vi.restoreAllMocks();
});

const mount = () => mountPage(UsersPage, access);
async function openCredits(action: '增加积分' | '扣减积分', amount: string, reason: string) {
  const page = await mount();
  await page.view(1);
  await page.click(action);
  await page.fill(action === '增加积分' ? '增加多少积分' : '扣减多少积分', amount);
  await page.fill('原因', reason);
  return page;
}

describe('用户与积分', () => {
  it('列表显示余额、角色和媒体访问，翻页和筛选交给服务端', async () => {
    const page = await mount();
    expect(page.rows()[1]).toContain('member@example.test（小明） 90 正常 普通用户');
    expect(page.rows()[0]).toContain('管理员');
    expect(page.text('app-ops-pager')).toContain('第 1 页 / 共 3 页，共 60 条');
    await page.click('下一页');
    expect(users.mock.lastCall![1]).toMatchObject({ page: 2, limit: 25 });
    await page.fill('邮箱或账号标识', 'mem');
    await page.fill('媒体访问', 'disabled');
    await page.click('查找');
    expect(users.mock.lastCall![0]).toEqual({ search: 'mem', status: 'disabled' });
    expect(users.mock.lastCall![1]).toMatchObject({ page: 1 });
  });

  it('联合部署标明是员工还是普通用户，停用和调整积分的详情里也写着', async () => {
    const rows = [
      user({ id: operator, admin: true, accountKind: 'staff' }),
      user({ accountKind: 'staff' }),
      user({ id: otherAdmin.id, email: 'customer@example.test', displayName: null, accountKind: 'customer' })
    ];
    users.mockResolvedValue({ rows, total: rows.length });
    const page = await mount();
    expect(page.rows().map(row => ['管理员', '员工', '普通用户'].filter(label => row.includes(label)))).toEqual([
      ['管理员'],
      ['员工'],
      ['普通用户']
    ]);
    await page.view(1);
    expect(page.text('app-ops-account-detail')).toContain('角色 员工');
    await page.view(2);
    expect(page.text('app-ops-account-detail')).toContain('角色 普通用户');
    expect(page.button('增加积分').disabled).toBe(false);
  });

  it('翻页失败时保留原来那一页，重试读刚才要的那一页', async () => {
    const page = await mount();
    users.mockRejectedValueOnce(new ProductRequestError(0, '连接不上服务，请检查网络后重试。'));
    await page.click('下一页');
    expect(page.rows()).toHaveLength(3);
    expect(page.text('app-ops-pager')).toContain('第 1 页');
    expect(page.text('app-ops-failure')).toContain('连接不上服务，请检查网络后重试。下面仍是上次读到的内容。');
    await page.click('重试');
    expect(page.text('app-ops-pager')).toContain('第 2 页');
    expect(page.root.querySelector('[role="alert"]')).toBeNull();
  });

  it('打开详情后焦点到标题，关闭后回到列表', async () => {
    const page = await mount();
    await page.view(1);
    expect(page.focused()).toBe('member@example.test');
    expect(page.text('app-ops-account-detail')).toContain(member);
    expect(page.text('app-ops-account-detail')).toContain('还没有积分流水');
    await page.click('关闭详情');
    expect(page.root.querySelector('app-ops-account-detail')).toBeNull();
    expect(page.focused()).toBe('用户列表');
  });

  it('扣减前预览余额并二次确认，取消不发请求，确认后显示服务端的余额', async () => {
    const page = await openCredits('扣减积分', '20', '重复发放');
    expect(page.text('#account-credits-preview')).toBe('余额 100 → 80，可用 90 → 70');
    await page.click('核对并扣减');
    expect(page.dialog()!.textContent).toContain('member@example.test');
    expect(page.dialog()!.textContent).toContain('100 → 80');
    expect(page.dialog()!.textContent).toContain('重复发放');
    await page.click('取消');
    expect(adjust).not.toHaveBeenCalled();
    expect(page.field('扣减多少积分').value).toBe('20');

    adjust.mockImplementationOnce(async (_actor, _target, change) => ({
      ...entry(-20, change.requestId),
      balance_after: 75
    }));
    await page.click('核对并扣减');
    await page.click('扣减 20 积分');
    expect(adjust).toHaveBeenCalledExactlyOnceWith(operator, member, {
      delta: -20,
      reason: '重复发放',
      requestId: expect.any(String)
    });
    expect(page.text('app-ops-account-detail .alert')).toBe('已扣减 20 积分，余额 75。');
    expect(document.activeElement).toBe(document.querySelector('app-ops-account-detail .alert'));
    expect(users).toHaveBeenCalledTimes(3);
    expect(ledger).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['扣减积分', '91', '最多可以扣减 90 积分'],
    ['扣减积分', '0', '大于 0 的整数'],
    ['增加积分', '1.5', '大于 0 的整数'],
    ['增加积分', '-3', '大于 0 的整数'],
    ['增加积分', '2147483600', '不能超过 2,147,483,647']
  ] as const)('%s填 %s 时说明原因，提交没有反应', async (action, amount, message) => {
    const page = await openCredits(action, amount, '原因');
    expect(page.text('#account-credits-preview')).toContain(message);
    await page.click(action === '增加积分' ? '核对并增加' : '核对并扣减');
    expect(page.dialog()).toBeNull();
  });

  it('没填原因不能提交', async () => {
    const page = await openCredits('增加积分', '5', '   ');
    await page.click('核对并增加');
    expect(page.dialog()).toBeNull();
    expect(page.button('核对并增加').getAttribute('aria-disabled')).toBe('true');
  });

  it('没收到答复时保留表单，重试沿用同一个请求标识；内容变了才换', async () => {
    const page = await openCredits('增加积分', '20', '活动补发');
    adjust.mockRejectedValueOnce(new ProductRequestError(0, '服务没有及时响应，请重试。'));
    await page.click('核对并增加');
    await page.click('增加 20 积分');
    const detail = 'app-ops-account-detail .alert';
    expect(page.text(detail)).toContain('这次操作可能已经生效');
    expect(page.field('增加多少积分').value).toBe('20');
    // 说明在面板顶部，提交按钮在下面，焦点不跟过去就看不到
    expect(document.activeElement).toBe(document.querySelector(detail));

    adjust.mockRejectedValueOnce(new ProductRequestError(503, '产品服务暂不可用，原数据保留。'));
    await page.click('重试');
    await page.click('核对并增加');
    await page.click('增加 20 积分');
    const ids = () => adjust.mock.calls.map(call => call[2].requestId);
    expect(ids()).toHaveLength(3);
    expect(new Set(ids()).size).toBe(1);
    expect(page.text(detail)).toContain('已增加 20 积分');

    await page.click('增加积分');
    await page.fill('增加多少积分', '20');
    await page.fill('原因', '活动补发');
    await page.click('核对并增加');
    await page.click('增加 20 积分');
    expect(new Set(ids()).size).toBe(2);
  });

  it('没收到答复但流水里已经有这次调整，重新读取后按成功处理', async () => {
    const page = await openCredits('增加积分', '20', '活动补发');
    adjust.mockRejectedValueOnce(new ProductRequestError(0, '服务没有及时响应，请重试。'));
    await page.click('核对并增加');
    await page.click('增加 20 积分');
    await page.click('重新读取');
    expect(page.text('app-ops-account-detail .alert')).toContain('还没有看到这次操作生效');
    const { requestId } = adjust.mock.calls[0][2];
    ledger.mockResolvedValue(credits({ rows: [entry(20, requestId)], total: 1 }));
    await page.click('重新读取');
    expect(page.text('app-ops-account-detail .alert')).toBe('已增加 20 积分，余额 120。');
    expect(page.root.querySelector('form [name="amount"]')).toBeNull();
    expect(adjust).toHaveBeenCalledTimes(1);
  });

  it.each(['还没读到', '读取失败'])(
    '从一个账号直接打开另一个，流水%s时不显示、也不按上一个账号的余额核对',
    async outcome => {
      const other = '10000000-0000-4000-8000-000000000004';
      users.mockResolvedValue({
        rows: [user(), user({ id: other, email: 'other@example.test', balance: 5, reserved: 0, available: 5 })],
        total: 2
      });
      const answer = deferred<ConsoleCredits>();
      ledger.mockImplementation(async target =>
        target === other ? answer.promise : credits({ rows: [entry(20, 'first', '上一个账号的流水')], total: 1 })
      );
      const page = await mount();
      await page.view(0);
      const detail = 'app-ops-account-detail';
      expect(page.text(detail)).toContain('上一个账号的流水');
      await page.view(1);
      if (outcome === '读取失败') answer.reject(new ProductRequestError(0, '连接不上服务，请检查网络后重试。'));
      await page.stable();
      expect(page.text(detail)).toContain('other@example.test');
      expect(page.text(detail)).toContain('余额 5 冻结中 0 可用 5');
      expect(page.text(detail)).not.toContain('上一个账号的流水');
      expect(page.text(detail)).not.toContain('下面仍是上次读到的内容');
      await page.click('扣减积分');
      await page.fill('扣减多少积分', '50');
      await page.fill('原因', '重复发放');
      expect(page.text('#account-credits-preview')).toBe('最多可以扣减 5 积分，冻结中的不能扣。');
      await page.click('核对并扣减');
      expect(page.dialog()).toBeNull();
    }
  );

  describe('没收到答复、其实已经入账的那一次', () => {
    /** 按请求标识去重的账本，和数据库函数一样；第一次入账之后答复丢了。 */
    async function lostAnswer(total = 1) {
      const booked: ReturnType<typeof entry>[] = [];
      const account = () => {
        const balance = booked.at(-1)?.balance_after ?? 100;
        return { balance, reserved: 0, available: balance };
      };
      users.mockImplementation(async () => ({ rows: [user(account())], total: 1 }));
      ledger.mockImplementation(async () => credits({ account: account(), rows: booked.toReversed(), total }));
      adjust.mockImplementation(async (_actor, _target, { delta, requestId, reason }) => {
        const known = booked.find(row => row.request_id === requestId);
        if (known) return known;
        const added = {
          ...entry(delta, requestId, reason),
          id: booked.length + 1,
          balance_after: account().balance + delta
        };
        booked.push(added);
        if (booked.length === 1) throw new ProductRequestError(0, '服务没有及时响应，请重试。');
        return added;
      });
      const page = await mount();
      const give = async () => {
        await page.click('增加积分');
        await page.fill('增加多少积分', '20');
        await page.fill('原因', '活动补发');
        await page.click('核对并增加');
        await page.click('增加 20 积分');
      };
      await page.view(0);
      await give();
      return { page, give, booked };
    }
    const alert = 'app-ops-account-detail .alert';

    it('重新打开后流水里已经看得到它，再给一次同样的是新的一笔', async () => {
      const { page, give, booked } = await lostAnswer();
      await page.click('关闭详情');
      await page.view(0);
      expect(page.text('app-ops-account-detail')).toContain('余额 120');
      await give();
      expect(page.text(alert)).toBe('已增加 20 积分，余额 140。');
      expect(new Set(booked.map(row => row.request_id)).size).toBe(2);
    });

    it('流水翻页时读到了它，还亮着的重试沿用原来的标识，不会再入一次账', async () => {
      const { page, booked } = await lostAnswer(21);
      page.root.querySelector<HTMLButtonElement>('[aria-label="积分流水翻页"] button:last-child')!.click();
      await page.stable();
      expect(page.text('app-ops-account-detail ul')).toContain('活动补发');
      await page.click('重试');
      expect(page.text(alert)).toBe('已增加 20 积分，余额 120。');
      expect(booked).toHaveLength(1);
    });

    it('流水读不到、看不出上次有没有入账时，再填同样的内容仍是同一次操作', async () => {
      const { page, give, booked } = await lostAnswer();
      ledger.mockRejectedValueOnce(new ProductRequestError(0, '连接不上服务，请检查网络后重试。'));
      await page.click('关闭详情');
      await page.view(0);
      await give();
      expect(page.text(alert)).toBe('已增加 20 积分，余额 120。');
      expect(booked).toHaveLength(1);
    });
  });

  it('自己和其他管理员不能停用，原因写在按钮旁边', async () => {
    const page = await mount();
    await page.view(0);
    expect(page.button('停用媒体访问').disabled).toBe(true);
    expect(page.text('#account-suspend-blocked')).toBe('这是你自己的账号，不能停用。');
    expect(page.button('停用媒体访问').getAttribute('aria-describedby')).toBe('account-suspend-blocked');
    await page.view(2);
    expect(page.button('停用媒体访问').disabled).toBe(true);
    expect(page.text('#account-suspend-blocked')).toContain('请先撤掉对方的管理员角色');
  });

  it('停用要填原因并确认，成功后说明账号仍可登录', async () => {
    const page = await mount();
    await page.view(1);
    await page.click('停用媒体访问');
    expect(document.activeElement?.tagName).toBe('TEXTAREA');
    for (const blank of ['', '   ']) {
      await page.fill('原因', blank);
      expect(page.button('核对并停用').getAttribute('aria-disabled')).toBe('true');
      await page.click('核对并停用');
      expect(page.dialog()).toBeNull();
    }
    await page.fill('原因', '违规内容');
    await page.click('核对并停用');
    expect(page.dialog()).not.toBeNull();
    await page.click('取消');
    expect(state).not.toHaveBeenCalled();
    users.mockImplementation(async () => ({ rows: [user({ disabled: true, revision: 4 })], total: 1 }));
    await page.click('核对并停用');
    page.dialog()!.querySelector<HTMLButtonElement>('.btn-error')!.click();
    await page.stable();
    expect(state).toHaveBeenCalledExactlyOnceWith(operator, member, {
      disabled: true,
      revision: 3,
      reason: '违规内容',
      requestId: expect.any(String)
    });
    expect(page.text('app-ops-account-detail .alert')).toBe('媒体访问已停用，此账号仍可登录。');
    expect(page.button('恢复媒体访问')).toBeTruthy();
  });

  it('版本冲突时重新读取账号，请操作者核对后再提交', async () => {
    const page = await mount();
    await page.view(1);
    await page.click('停用媒体访问');
    await page.fill('原因', '违规内容');
    state.mockRejectedValueOnce(new ProductRequestError(409, '数据版本已变化，请重试。', 'PT409'));
    users.mockImplementation(async () => ({ rows: [user({ revision: 8 })], total: 1 }));
    await page.click('核对并停用');
    page.dialog()!.querySelector<HTMLButtonElement>('.btn-error')!.click();
    await page.stable();
    expect(page.text('app-ops-account-detail .alert')).toContain('数据刚被改过');
    await page.click('核对并停用');
    page.dialog()!.querySelector<HTMLButtonElement>('.btn-error')!.click();
    await page.stable();
    expect(state.mock.lastCall![2]).toMatchObject({ revision: 8 });
    expect(state.mock.calls[0][2].requestId).not.toBe(state.mock.calls[1][2].requestId);
  });

  it('旧版后台留下的登录限制在恢复后说明要去哪里解除', async () => {
    users.mockImplementation(async () => ({
      rows: [user({ disabled: true, bannedUntil: '2999-01-01T00:00:00Z' })],
      total: 1
    }));
    const page = await mount();
    await page.view(0);
    expect(page.text('app-ops-account-detail')).toContain('账号服务限制此账号登录到');
    await page.click('恢复媒体访问');
    await page.fill('原因', '申诉通过');
    await page.click('核对并恢复');
    page.dialog()!.querySelector<HTMLButtonElement>('.btn-primary')!.click();
    await page.stable();
    expect(page.text('app-ops-account-detail .alert')).toContain('要在 Supabase 的账号管理里解除');
  });

  it.each([401, 403])('写入得到 %i 时整页清空，可以重新检查', async status => {
    const check = vi.spyOn(access, 'check');
    const page = await openCredits('增加积分', '20', '活动补发');
    adjust.mockRejectedValueOnce(new ProductRequestError(status, '账号或权限已失效，远程操作已暂停。'));
    await page.click('核对并增加');
    await page.click('增加 20 积分');
    expect(page.text()).not.toContain('member@example.test');
    expect(page.text('[role="alert"]')).toContain('页面上的内容已经清空');
    // 角色也要重新核对，不然菜单和别的页面还当他是管理员
    expect(check).toHaveBeenCalledOnce();
    await page.click('重新检查');
    expect(page.rows()).toHaveLength(3);
    expect(page.root.querySelector('app-ops-account-detail')).toBeNull();
  });

  it('提交途中换了账号，上一个账号的结果不显示，新账号可以马上操作', async () => {
    const page = await openCredits('增加积分', '20', '活动补发');
    const slow = deferred<Awaited<ReturnType<typeof adjust>>>();
    adjust.mockReturnValueOnce(slow.promise);
    await page.click('核对并增加');
    await page.click('增加 20 积分');
    expect(page.text('app-ops-account-detail')).toContain('正在提交');
    await page.click('关闭详情');
    expect(page.root.querySelector('app-ops-account-detail')).not.toBeNull();
    access.identity.set({ id: otherAdmin.id, email: 'admin@example.test' });
    await page.stable();
    expect(page.root.querySelector('app-ops-account-detail')).toBeNull();
    await page.view(1);
    slow.resolve(entry(20, 'late'));
    await page.stable();
    expect(page.root.querySelector('app-ops-account-detail .alert')).toBeNull();
  });

  it.each([
    [null, '没有权限'],
    ['editor', '没有权限'],
    [undefined, '正在核对权限']
  ] as const)('角色是 %s 时只显示说明，不读取用户', async (role, message) => {
    access.role.set(role);
    const page = await mount();
    expect(page.text()).toContain(message);
    expect(users).not.toHaveBeenCalled();
    expect(page.root.querySelector('form')).toBeNull();
  });
});
