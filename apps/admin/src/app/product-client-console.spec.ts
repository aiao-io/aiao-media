import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ProductClient, type ProductAuthorization } from './product-client';

const actor = '10000000-0000-4000-8000-000000000001';
const target = '10000000-0000-4000-8000-000000000002';
const requestId = '10000000-0000-4000-8000-000000000003';
const access = {
  config: { url: 'https://account.example', anonKey: 'fixture-public-key' },
  userId: actor,
  session: { access_token: 'fixture-session' }
} as ProductAuthorization;
const user = {
  id: target,
  email: 'member@example.test',
  displayName: null,
  createdAt: '2026-12-01T00:00:00Z',
  lastSignInAt: null,
  bannedUntil: null,
  disabled: false,
  revision: 3,
  authState: 'unchanged',
  admin: false,
  balance: 100,
  reserved: 10,
  available: 90
};
const entry = {
  id: 9,
  user_id: target,
  actor_id: actor,
  delta: 20,
  balance_after: 120,
  reason: '活动补发',
  source: 'admin',
  request_id: requestId,
  created_at: '2026-12-02T00:00:00Z'
};
const credits = {
  account: { balance: 100, reserved: 10, available: 90 },
  entries: [entry],
  page: 1,
  perPage: 50,
  total: 1,
  people: { [actor]: { email: 'owner@example.test', displayName: '站长' } }
};
const respond = (value: unknown, status = 200) =>
  vi.mocked(fetch).mockResolvedValue(new Response(JSON.stringify(value), { status }));
const sent = () => {
  const [url, init] = vi.mocked(fetch).mock.lastCall!;
  return { url: String(url).replace('https://account.example/rest/v1/rpc/', ''), body: JSON.parse(String(init?.body)) };
};
const page = { page: 2, limit: 25 };
const taskQuery = { from: null, to: null, operation: '', model: '', state: '', search: '' } as const;

beforeEach(() => vi.stubGlobal('fetch', vi.fn()));
afterEach(() => vi.unstubAllGlobals());

describe('后台运营函数的调用', () => {
  it('用户、流水和操作记录都由服务端分页，没填的筛选不传空字符串', async () => {
    const client = new ProductClient(async () => access);
    respond({ users: [user], page: 2, perPage: 25, total: 26 });
    const users = await client.consoleUsers({ search: ' member ', status: 'active' }, page);
    expect(users.total).toBe(26);
    expect(users.rows[0]).toMatchObject({ id: target, available: 90, admin: false });
    expect(sent()).toEqual({
      url: 'media_console_users',
      body: { p_query: 'member', p_page: 2, p_limit: 25, p_status: 'active' }
    });

    respond(credits);
    expect(await client.consoleCredits(target, page)).toMatchObject({
      total: 1,
      account: { balance: 100 },
      people: { [actor]: { displayName: '站长' } }
    });
    expect(sent()).toEqual({ url: 'media_console_credit_read', body: { p_target: target, p_page: 2, p_limit: 25 } });

    respond({ entries: [], page: 2, perPage: 25, total: 0, people: {} });
    await client.consoleOperations({ action: '', search: '', from: null, to: null }, page);
    expect(sent()).toEqual({
      url: 'media_console_audit',
      body: { p_page: 2, p_limit: 25, p_action: null, p_query: '', p_from: null, p_to: null }
    });
  });

  it('用户列表分清员工和普通用户；独立部署和还没升级的数据库不标，认不出的不当真', async () => {
    const client = new ProductClient(async () => access);
    const read = async (change: object) => {
      respond({ users: [{ ...user, ...change }], total: 1 });
      return (await client.consoleUsers({ search: '', status: '' }, page)).rows[0].accountKind;
    };
    expect(await read({ accountKind: 'staff' })).toBe('staff');
    expect(await read({ accountKind: 'customer' })).toBe('customer');
    expect(await read({ accountKind: null })).toBeNull();
    expect(await read({})).toBeNull();
    await expect(read({ accountKind: 'vip' })).rejects.toThrow();
  });

  it('调整积分和停用账号带上原因与请求标识', async () => {
    const client = new ProductClient(async () => access);
    respond({ entry });
    expect(
      await client.consoleAdjustCredits(actor, target, { delta: 20, reason: '活动补发', requestId })
    ).toMatchObject({
      balance_after: 120
    });
    expect(sent()).toEqual({
      url: 'media_console_credit_adjust',
      body: { p_target: target, p_delta: 20, p_reason: '活动补发', p_request_id: requestId }
    });

    respond({ account: { user_id: target, disabled: true, revision: 4, auth_state: 'unchanged' }, scope: 'media' });
    const change = { disabled: true, revision: 3, reason: '违规内容', requestId };
    expect(await client.consoleSetAccount(actor, target, change)).toEqual({ disabled: true, revision: 4 });
    expect(sent()).toEqual({
      url: 'media_console_set_account',
      body: { p_target: target, p_disabled: true, p_revision: 3, p_request_id: requestId, p_reason: '违规内容' }
    });
  });

  it('读取和修改图片上限；说明被拒绝的原因，不当成版本冲突', async () => {
    const client = new ProductClient(async () => access);
    const settings = {
      imageLimit: 5,
      revision: 1,
      updatedAt: '2026-12-02T00:00:00+00:00',
      updatedBy: actor,
      people: { [actor]: { email: 'owner@example.test', displayName: '站长' } }
    };
    respond(settings);
    expect(await client.consoleGenerationSettings()).toEqual(settings);
    expect(sent()).toEqual({ url: 'media_console_generation_settings', body: {} });

    respond({ ...settings, extra: '不认识的字段不留在页面上' });
    expect(await client.consoleSetImageLimit(actor, { imageLimit: 5, revision: 0, requestId })).toEqual(settings);
    expect(sent()).toEqual({
      url: 'media_console_set_image_limit',
      body: { p_image_limit: 5, p_revision: 0, p_request_id: requestId }
    });

    respond({ code: '22023', details: 'image_limit_invalid' }, 400);
    await expect(client.consoleSetImageLimit(actor, { imageLimit: 0, revision: 1, requestId })).rejects.toMatchObject({
      status: 400,
      message: '请填写 1 到 10 的整数。'
    });
    respond({ imageLimit: 0, revision: 0, updatedAt: null, updatedBy: null, people: {} });
    await expect(client.consoleGenerationSettings()).rejects.toMatchObject({ code: 'INVALID_RECEIPT' });
  });

  it('打开确认框之后换了账号，写入不发出去', async () => {
    const client = new ProductClient(async () => access);
    await expect(
      client.consoleAdjustCredits('another-account', target, { delta: 20, reason: '活动补发', requestId })
    ).rejects.toThrow('当前账号已切换');
    expect(fetch).not.toHaveBeenCalled();
  });

  it('只有找可以当成员的账号时才说明，用户页照旧列出全部', async () => {
    const client = new ProductClient(async () => access);
    respond({ users: [user], page: 1, perPage: 10, total: 1 });
    await client.consoleUsers({ search: 'member', status: '', candidates: true }, { page: 1, limit: 10 });
    expect(sent().body).toEqual({ p_query: 'member', p_page: 1, p_limit: 10, p_status: null, p_candidates: true });
    respond({ users: [user], page: 1, perPage: 10, total: 1 });
    await client.consoleUsers({ search: 'member', status: '' }, { page: 1, limit: 10 });
    expect(sent().body).not.toHaveProperty('p_candidates');
  });

  it('任务和用量传同一组筛选', async () => {
    const client = new ProductClient(async () => access);
    const query = {
      ...taskQuery,
      from: '2026-12-01T00:00:00Z',
      to: '2026-12-02T00:00:00Z',
      operation: 'text-to-image'
    } as const;
    respond({ tasks: [], page: 2, perPage: 25, total: 0 });
    await client.consoleTasks(query, page);
    const filters = {
      p_from: query.from,
      p_to: query.to,
      p_operation: 'text-to-image',
      p_model: null,
      p_state: null,
      p_query: ''
    };
    expect(sent()).toEqual({ url: 'media_console_tasks', body: { ...filters, p_page: 2, p_limit: 25 } });
    const zero = { tasks: 0, charged: 0, released: 0, reserved: 0, credits: 0, reservedCredits: 0 };
    respond({ rows: [], totals: zero });
    expect(await client.consoleUsage(query, 'Asia/Shanghai')).toEqual({ rows: [], totals: zero });
    expect(sent()).toEqual({ url: 'media_console_usage', body: { ...filters, p_timezone: 'Asia/Shanghai' } });
  });

  it('账号注销以后，留下的任务没有账号标识，照常读取', async () => {
    const task = {
      id: requestId,
      userId: null,
      email: null,
      operation: 'text-to-image',
      modelId: 'image-01',
      modelLabel: '海螺图片',
      state: 'charged',
      credits: 2,
      createdAt: '2026-12-02T00:00:00Z',
      endedAt: '2026-12-02T00:01:00Z'
    };
    respond({ tasks: [task], page: 1, perPage: 25, total: 1 });
    const query = { from: null, to: null, operation: '', model: '', state: '', search: '' } as const;
    expect(await new ProductClient(async () => access).consoleTasks(query, page)).toEqual({ rows: [task], total: 1 });
  });

  it.each([
    { reason: '缺总数', value: { users: [user] } },
    { reason: '列表不是数组', value: { users: null, total: 1 } },
    { reason: '余额不是整数', value: { users: [{ ...user, balance: '100' }], total: 1 } },
    { reason: '缺管理员标记', value: { users: [{ ...user, admin: undefined }], total: 1 } },
    { reason: '空回执', value: null }
  ])('回执不完整时按失败处理，不当成空列表：$reason', async ({ value }) => {
    respond(value);
    await expect(
      new ProductClient(async () => access).consoleUsers({ search: '', status: '' }, page)
    ).rejects.toMatchObject({ status: 502, code: 'INVALID_RECEIPT' });
  });

  it.each([
    ['23514', 400, 400, '不能停用管理员账号，也不能停用自己。请先撤掉对方的管理员角色。'],
    ['PT404', 404, 404, '要操作的对象不存在，可能已被删除。'],
    ['PT409', 409, 409, '数据版本已变化，请重试。'],
    ['PGRST202', 404, 404, '数据库版本低于当前后台，请先升级数据库。']
  ])('停用账号被数据库以 %s 拒绝时说明原因', async (code, http, status, message) => {
    respond({ code, message: 'private-upstream' }, http);
    const change = { disabled: true, revision: 3, reason: '违规内容', requestId };
    await expect(new ProductClient(async () => access).consoleSetAccount(actor, target, change)).rejects.toMatchObject({
      status,
      message
    });
  });

  it('连不上服务和超时给出中文说明，不把浏览器的英文报错显示出来', async () => {
    const client = new ProductClient(async () => access);
    vi.mocked(fetch).mockRejectedValueOnce(new TypeError('Failed to fetch'));
    await expect(client.consoleUsers({ search: '', status: '' }, page)).rejects.toMatchObject({
      status: 0,
      message: '连接不上服务，请检查网络后重试。'
    });
    vi.mocked(fetch).mockRejectedValueOnce(new DOMException('timed out', 'TimeoutError'));
    await expect(client.consoleUsers({ search: '', status: '' }, page)).rejects.toMatchObject({
      status: 0,
      message: '服务没有及时响应，请重试。'
    });
  });

  it('翻页时取消上一个请求，取消不当成失败', async () => {
    const client = new ProductClient(async () => access);
    const turn = new AbortController();
    vi.mocked(fetch).mockImplementation(
      (_url, init) =>
        new Promise((_resolve, reject) => init!.signal!.addEventListener('abort', () => reject(init!.signal!.reason)))
    );
    const pending = client.consoleUsers({ search: '', status: '' }, { ...page, signal: turn.signal });
    await vi.waitFor(() => expect(fetch).toHaveBeenCalled());
    turn.abort();
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('登录失效由调用方给出 401，原样交给页面', async () => {
    const expired = Object.assign(new Error('登录已失效'), { status: 401 });
    const client = new ProductClient(async () => {
      throw expired;
    });
    await expect(client.consoleUsers({ search: '', status: '' }, page)).rejects.toBe(expired);
  });
});
