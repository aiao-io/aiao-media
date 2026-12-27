/** MEDIA-US-209 和 MEDIA-US-009 在管理端里看得到的部分：地址、菜单、运营页、登录状态和出故障时的表现。 */
import type { Locator, Page } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import {
  backstage,
  catalog,
  client,
  control,
  desk,
  expect,
  field,
  fillTemplate,
  landing,
  nameAccount,
  newAccount,
  newBranch,
  openTemplate,
  publicTemplate,
  restoring,
  saveTemplate,
  signIn,
  site,
  syncButton,
  test,
  workbenchReady
} from './workbench-fixture.mts';

const sidebar = (page: Page): Locator => page.getByRole('complementary', { name: '主导航' });
const tabs = (page: Page): Locator => page.getByRole('navigation', { name: '页签' }).getByRole('link');
const heading = (page: Page, name: string): Locator => page.getByRole('heading', { name, exact: true }).first();
/** 查一个账号并打开它的详情。 */
async function openAccount(page: Page, email: string): Promise<Locator> {
  await page.getByLabel('邮箱或账号标识').fill(email);
  await page.getByRole('button', { name: '查找', exact: true }).click();
  await page
    .getByRole('region', { name: '用户列表' })
    .getByRole('row', { name: `：${email}` })
    .press('Enter');
  const detail = page.getByRole('region', { name: '账号详情' });
  await expect(detail.getByRole('heading', { name: email })).toBeVisible();
  return detail;
}
async function signOut(page: Page, account: { readonly email: string }): Promise<void> {
  await sidebar(page).getByText(account.email).first().click();
  await page.getByRole('button', { name: '退出账号' }).click();
  await expect(page).toHaveURL(/\/admin\/login/);
  await expect(page.getByText(account.email)).toHaveCount(0);
}
const pages = [
  ['dashboard', '概览'],
  ['my-changes', '我的修改'],
  ['my-changes/history', '我的修改'],
  ['entities/media/PromptTemplate', '提示词模板'],
  ['platforms', '媒体平台'],
  ['users', '用户与积分'],
  ['tasks', '任务与用量'],
  ['generation-settings', '生成设置'],
  ['operations', '操作记录'],
  ['pulls', '变更请求'],
  ['branches', '分支'],
  ['audit', '协作审计'],
  ['members', '成员与权限'],
  ['protection', '主干保护'],
  ['usage', '用量与配额'],
  ['search', '搜索'],
  ['add-member', '添加成员'],
  ['account', '账户资料']
] as const;

test('009 AC2：第一次打开后台要下载的内容不超过 3 MB', async ({ device }) => {
  const page = await (await device()).newPage();
  await page.goto('/admin/');
  await expect(page.getByLabel('密码', { exact: true })).toBeVisible();
  const bytes = await page.evaluate(() =>
    (performance.getEntriesByType('resource') as PerformanceResourceTiming[])
      .filter(({ name }) => new URL(name).pathname.startsWith('/admin/'))
      .reduce((sum, { decodedBodySize }) => sum + decodedBodySize, 0)
  );
  expect(bytes).toBeGreaterThan(1024 * 1024);
  expect(bytes).toBeLessThanOrEqual(3 * 1024 * 1024);
});

test('009 AC16：第二次打开后台，名字带哈希的脚本和样式都不再下载', async ({ device, visit }) => {
  // 登录状态带到一个空的浏览器里，缓存还是空的。这里只看响应头管的缓存，离线脚本不参加
  const storageState = await (await visit('admin')).context().storageState();
  const page = await (await device({ storageState, serviceWorkers: 'block' })).newPage();
  /** 打开一次工作台，返回每个带哈希的文件从网络上取了多少字节。 */
  const open = async () => {
    await page.goto('/admin/my-changes');
    await workbenchReady(page);
    return page.evaluate(() =>
      (performance.getEntriesByType('resource') as PerformanceResourceTiming[])
        .map(({ name, transferSize }) => ({ name: new URL(name).pathname, transferSize }))
        .filter(({ name }) => /^\/admin\/[^/]+-[A-Za-z0-9_-]{8}\.(js|css)$/.test(name))
    );
  };
  const first = await open();
  expect(first.length).toBeGreaterThan(5);
  expect(first.filter(({ transferSize }) => transferSize === 0)).toEqual([]);
  // 先离开再回来：在原地打开同一个地址算刷新
  await page.goto('about:blank');
  const second = await open();
  expect(second.length).toBeGreaterThan(5);
  expect(second.filter(({ transferSize }) => transferSize > 0)).toEqual([]);
});

test('009 AC2、AC13：部署好以后后台能打开和登录，主干保护是「无需审核」，没有资源被内容安全策略拦下', async ({
  visit
}) => {
  const admin = await visit('admin', '/admin');
  await workbenchReady(admin);
  await expect(heading(admin, '概览')).toBeVisible();
  await expect(admin).toHaveURL(/\/admin\/dashboard$/);
  await sidebar(admin).getByRole('button', { name: '设置' }).click();
  await sidebar(admin).getByRole('link', { name: '主干保护' }).click();
  await expect(admin.getByRole('radio', { name: '无需审核' })).toBeChecked();
});

test('209 AC1：每个后台地址刷新后还是同一页', async ({ visit }) => {
  test.setTimeout(300_000);
  const editor = await desk('editor');
  const item = publicTemplate();
  const { pullId } = await editor.client.submit(
    await editor.edit(`刷新 ${item.key}`, { [item.key]: item }),
    '刷新这一页'
  );
  const admin = await visit('admin');
  await workbenchReady(admin);
  for (const [path, name] of [...pages, [`pull/${pullId}`, '刷新这一页'] as const])
    await test.step(`/admin/${path}`, async () => {
      await admin.goto(`/admin/${path}`);
      await expect(heading(admin, name)).toBeVisible(landing);
      await admin.reload();
      await expect(heading(admin, name)).toBeVisible(landing);
      expect(new URL(admin.url()).pathname).toBe(`/admin/${path}`);
    });
});

test('209 AC1：登录页和无权限页也在 /admin/ 下，登录页刷新后还是它；无权限页说明之前已经退出，刷新后要重新登录', async ({
  device
}) => {
  const page = await (await device()).newPage();
  const at = (path: string) => expect.poll(() => new URL(page.url()).pathname).toBe(`/admin/${path}`);
  await page.goto('/admin/login');
  await expect(heading(page, '管理员登录')).toBeVisible();
  await page.reload();
  await expect(heading(page, '管理员登录')).toBeVisible();
  await at('login');

  await signIn(page, site.accounts.visitor);
  await expect(heading(page, '没有后台权限')).toBeVisible();
  await at('no-access');
  await page.reload();
  await expect(heading(page, '管理员登录')).toBeVisible();
  await at('login');
});

test('209 AC1：审计、变更请求和我的修改里的链接，新标签页打开和复制出来的都在 /admin/ 下', async ({ visit }) => {
  const author = await desk('admin');
  const item = publicTemplate();
  await author.client.mergeBranch(await author.edit(`留痕 ${item.key}`, { [item.key]: item }), `留痕 ${item.key}`);
  const admin = await visit('admin', '/admin/audit');
  await workbenchReady(admin);
  /** 在新标签页打开一个链接，核对地址和打开之后看到的内容。 */
  const follow = async (link: Locator, path: RegExp, shown: string) => {
    const opened = admin.context().waitForEvent('page');
    await link.click({ modifiers: ['ControlOrMeta'] });
    const page = await opened;
    await expect(page.getByRole('heading', { name: shown }).first()).toBeVisible(landing);
    expect(new URL(page.url()).pathname).toMatch(path);
    await page.close();
  };
  await admin
    .getByRole('listitem')
    .filter({ hasText: `一键把分支 留痕 ${item.key}` })
    .getByText('合并追溯')
    .click();
  await follow(admin.getByRole('link', { name: '打开变更请求' }).first(), /^\/admin\/pull\//, `留痕 ${item.key}`);
  await follow(
    admin.getByRole('link', { name: '在历史里查看这个主干版本' }).first(),
    /^\/admin\/my-changes\/history$/,
    `合并：留痕 ${item.key}`
  );

  await admin.goto('/admin/pulls?state=closed');
  const pull = admin.getByRole('link', { name: `留痕 ${item.key} · 已合并` });
  await follow(pull, /^\/admin\/pull\//, `留痕 ${item.key}`);
  await pull.click();
  await admin.context().grantPermissions(['clipboard-read', 'clipboard-write']);
  await admin.getByRole('button', { name: '复制链接' }).click();
  await expect.poll(() => admin.evaluate(() => navigator.clipboard.readText())).toBe(admin.url());
  expect(new URL(admin.url()).pathname).toMatch(/^\/admin\/pull\//);

  await admin.goto('/admin/entities/media/PromptTemplate');
  await workbenchReady(admin);
  await newBranch(admin, `链接 ${item.key}`);
  const form = await openTemplate(admin, item.key);
  await fillTemplate(form, { name: '改了标题' });
  await saveTemplate(form);
  await sidebar(admin)
    .getByRole('link', { name: /^我的修改/ })
    .click();
  await follow(
    admin.getByRole('region', { name: '修改详情' }).getByRole('link', { name: '改了标题' }),
    /^\/admin\/entities\/media\/PromptTemplate$/,
    '提示词模板'
  );
});

test('209 AC2：菜单按内容、能力、运营、协作、设置分组，没有订单和邀请；主题有七套，选了立即生效，刷新后还在', async ({
  visit
}) => {
  const admin = await visit('admin', '/admin/my-changes');
  await workbenchReady(admin);
  const menu = sidebar(admin);
  for (const [group, items] of [
    ['内容', ['提示词模板']],
    ['能力', ['图片模型', '音视频能力', '供应商连接', '媒体平台', '供应商密钥']],
    ['运营', ['用户与积分', '任务与用量', '生成设置', '操作记录']],
    ['协作', ['变更请求', '分支', '协作审计']]
  ] as const)
    await expect(menu.getByRole('group').filter({ hasText: group }).getByRole('link')).toHaveText([...items]);
  await expect(menu.getByText('开发', { exact: true })).toHaveCount(0);
  await menu.getByRole('button', { name: '设置' }).click();
  await expect(menu.getByRole('list').getByRole('link')).toHaveText([
    '成员与权限',
    '主干保护',
    '用量与配额',
    '添加成员',
    '账户资料'
  ]);
  await admin.getByRole('button', { name: '偏好设置' }).click();
  const themes = admin.getByRole('group', { name: '主题', exact: true }).getByRole('button');
  await expect(themes).toHaveText(['跟随系统', '浅色', '深色', 'Corporate', 'Business', 'Dracula', 'Nord', 'Emerald']);
  const html = admin.locator('html');
  await expect(html).not.toHaveAttribute('data-theme', 'dracula');
  await themes.filter({ hasText: 'Dracula' }).click();
  await expect(html).toHaveAttribute('data-theme', 'dracula');
  await admin.reload();
  await workbenchReady(admin);
  await expect(html).toHaveAttribute('data-theme', 'dracula');
});

test('209 AC3：用户和操作记录在服务端分页、筛选，时间按本地时区，写明邮箱和名称，标识能复制', async ({ visit }) => {
  const mark = randomUUID().slice(0, 8);
  const crowd = await Promise.all(
    Array.from({ length: 27 }, (_, i) =>
      backstage.auth.admin.createUser({
        email: `crowd-${mark}-${String(i).padStart(2, '0')}@example.test`,
        email_confirm: true
      })
    )
  );
  const first = crowd[0].data.user!;
  await nameAccount(first, '第一位');
  const admin = await visit('admin', '/admin/users');
  const list = admin.getByRole('region', { name: '用户列表' });
  await expect(admin.getByText('时间按 Asia/Shanghai（GMT+8） 显示')).toBeVisible();
  await admin.getByLabel('邮箱或账号标识').fill(`crowd-${mark}`);
  await admin.getByRole('button', { name: '查找', exact: true }).click();
  await expect(list.getByRole('status').last()).toHaveText('第 1 页 / 共 2 页，共 27 条');
  await list.getByRole('button', { name: '下一页' }).click();
  await expect(list.getByRole('status').last()).toHaveText('第 2 页 / 共 2 页，共 27 条');
  await expect(list.getByRole('row')).toHaveAccessibleName(/^第 1 行，共 2 行/);

  const detail = await openAccount(admin, first.email!);
  await expect(list.getByRole('row')).toHaveAccessibleName(new RegExp(`${first.email}（第一位）`));
  await admin.context().grantPermissions(['clipboard-read', 'clipboard-write']);
  await detail.getByRole('button', { name: '复制账号标识' }).click();
  await expect(detail.getByText('已复制')).toBeVisible();
  expect(await admin.evaluate(() => navigator.clipboard.readText())).toBe(first.id);
  await detail.getByRole('button', { name: '增加积分' }).click();
  await detail.getByLabel('增加多少积分').fill('5');
  await detail.getByLabel('原因（必填）').fill(`核对 ${mark}`);
  await detail.getByRole('button', { name: '核对并增加' }).click();
  await admin.getByRole('alertdialog').getByRole('button', { name: '增加 5 积分' }).click();
  await expect(detail.getByText(`后台调整 · 核对 ${mark}`)).toBeVisible();

  await sidebar(admin).getByRole('link', { name: '操作记录' }).click();
  await admin.getByLabel('操作人或对象').fill(first.email!);
  await admin.getByRole('button', { name: '查找', exact: true }).click();
  const records = admin.getByRole('region', { name: '操作记录列表' });
  await expect(records.getByRole('row')).toHaveAccessibleName(/^第 1 行，共 1 行/);
  await records.getByRole('row').press('Enter');
  const entry = admin.getByRole('region', { name: /积分/ });
  await expect(entry).toContainText(site.accounts.admin.email);
  await expect(entry).toContainText(first.email!);
  await expect(entry).toContainText(`核对 ${mark}`);
  await expect(entry.getByRole('button', { name: '复制操作人标识' })).toBeVisible();
});

test('209 AC4：增加和扣减分开，先看到调整后的余额，填原因并再确认一次；取消不改数据', async ({ visit }) => {
  const account = await newAccount('credits');
  const admin = await visit('admin', '/admin/users');
  const detail = await openAccount(admin, account.email);
  const balance = detail.getByRole('definition').filter({ hasText: /^[\d,]+$/ });
  await detail.getByRole('button', { name: '增加积分' }).click();
  await detail.getByLabel('增加多少积分').fill('30');
  await expect(detail.getByRole('status').filter({ hasText: '30' })).toBeVisible();
  // 没填原因时提交不了
  await expect(detail.getByRole('button', { name: '核对并增加' })).toBeDisabled();
  await detail.getByLabel('原因（必填）').fill('活动奖励');
  await detail.getByRole('button', { name: '核对并增加' }).click();
  const confirm = admin.getByRole('alertdialog');
  await expect(confirm).toContainText(account.email);
  await expect(confirm).toContainText('活动奖励');
  await confirm.getByRole('button', { name: '取消' }).click();
  await expect(confirm).toHaveCount(0);
  await expect(balance.first()).toHaveText('0');
  await expect(detail.getByText('还没有积分流水。')).toBeVisible();

  await detail.getByRole('button', { name: '核对并增加' }).click();
  await confirm.getByRole('button', { name: '增加 30 积分' }).click();
  await expect(balance.first()).toHaveText('30');
  await detail.getByRole('button', { name: '扣减积分' }).click();
  await detail.getByLabel('扣减多少积分').fill('12');
  await detail.getByLabel('原因（必填）').fill('发错了');
  await detail.getByRole('button', { name: '核对并扣减' }).click();
  await confirm.getByRole('button', { name: '扣减 12 积分' }).click();
  await expect(balance.first()).toHaveText('18');
});

test('209 AC5：不能停用自己和别的管理员，撤掉角色以后才能停用', async ({ visit }) => {
  const other = await newAccount('second-admin');
  const { client: caller } = await client(site.accounts.admin);
  const added = await caller.rpc('media_console_add_member', {
    p_target: other.id,
    p_permissions: ['read', 'edit', 'comment', 'review', 'merge', 'manage']
  });
  expect(added.error).toBeNull();
  const admin = await visit('admin', '/admin/users');
  const suspend = (detail: Locator) => detail.getByRole('button', { name: '停用媒体访问' });
  let detail = await openAccount(admin, site.accounts.admin.email);
  await expect(suspend(detail)).toBeDisabled();
  await expect(detail).toContainText('这是你自己的账号，不能停用。');
  detail = await openAccount(admin, other.email);
  await expect(suspend(detail)).toBeDisabled();
  await expect(detail).toContainText('管理员账号不能停用，请先撤掉对方的管理员角色。');

  await admin.goto('/admin/members');
  await workbenchReady(admin);
  const row = admin.getByRole('row', { name: new RegExp(`^${other.email}`) });
  await row.getByRole('button', { name: '移除成员' }).click();
  await admin.getByRole('dialog').getByRole('button', { name: /移除/ }).click();
  await expect(row).toHaveCount(0, landing);
  await admin.goto('/admin/users');
  detail = await openAccount(admin, other.email);
  await suspend(detail).click();
  await detail.getByLabel('原因（必填）').fill('离职');
  await detail.getByRole('button', { name: '核对并停用' }).click();
  await admin.getByRole('alertdialog').getByRole('button', { name: '停用媒体访问' }).click();
  await expect(detail.getByRole('button', { name: '恢复媒体访问' })).toBeVisible();
});

test('209 AC6：后端断开时已经读到的内容还在，可以重试', async ({ visit }) => {
  const admin = await visit('admin', '/admin/users');
  const detail = await openAccount(admin, site.accounts.visitor.email);
  await admin.route('**/rest/v1/**', route => route.fulfill({ status: 503, json: { message: '暂时不可用' } }));
  await admin.getByRole('button', { name: '刷新', exact: true }).click();
  const list = admin.getByRole('region', { name: '用户列表' });
  await expect(list.getByRole('alert')).toBeVisible();
  await expect(list.getByRole('row')).toHaveAccessibleName(new RegExp(site.accounts.visitor.email));
  await expect(detail).toBeVisible();
  await admin.unroute('**/rest/v1/**');
  await list.getByRole('button', { name: '重试' }).click();
  await expect(list.getByRole('alert')).toHaveCount(0);
});

test('209 AC7：命令服务停着时，用户页照样打开，能停用和恢复账号；没进过工作台的浏览器也能从工作台页面走到运营页', async ({
  visit
}) => {
  const account = await newAccount('suspend');
  const admin = await visit('admin', '/admin/users');
  await control('service/stop');
  try {
    await admin.reload();
    const detail = await openAccount(admin, account.email);
    for (const [open, confirm, action, after] of [
      ['停用媒体访问', '核对并停用', '停用媒体访问', '恢复媒体访问'],
      ['恢复媒体访问', '核对并恢复', '恢复媒体访问', '停用媒体访问']
    ] as const) {
      await detail.getByRole('button', { name: open }).click();
      await detail.getByLabel('原因（必填）').fill('命令服务停着');
      await detail.getByRole('button', { name: confirm }).click();
      await admin.getByRole('alertdialog').getByRole('button', { name: action }).click();
      await expect(detail.getByRole('button', { name: after })).toBeVisible();
    }
    // 从来没进过工作台的浏览器
    const other = await visit('admin', '/admin/pulls');
    await expect(sidebar(other).getByRole('link', { name: '用户与积分' })).toBeVisible();
    await sidebar(other).getByRole('link', { name: '用户与积分' }).click();
    await expect(other.getByRole('region', { name: '用户列表' }).getByRole('row')).toBeVisible();
    await sidebar(other).getByRole('link', { name: '操作记录' }).click();
    await expect(other.getByRole('region', { name: '操作记录列表' }).getByRole('row')).toBeVisible();
    await sidebar(other).getByRole('link', { name: '生成设置' }).click();
    await expect(other.getByRole('region', { name: '图片上限' })).toContainText('现在是 3 张');
  } finally {
    await control('service/start');
  }
});

test('209 AC8：退出后换一个账号登录，上一个账号的运营页签不留着', async ({ visit }) => {
  const admin = await visit('admin', '/admin/users');
  await sidebar(admin).getByRole('link', { name: '操作记录' }).click();
  await sidebar(admin).getByRole('button', { name: '设置' }).click();
  await sidebar(admin).getByRole('link', { name: '账户资料' }).click();
  await expect(tabs(admin)).toHaveText(['用户与积分', '操作记录', '账户资料']);
  await signOut(admin, site.accounts.admin);
  await signIn(admin, site.accounts.editor);
  await workbenchReady(admin);
  await expect(heading(admin, '概览')).toBeVisible();
  await expect(tabs(admin).filter({ hasText: /用户与积分|操作记录|账户资料/ })).toHaveCount(0);
  await expect(admin.getByText(site.accounts.admin.email)).toHaveCount(0);
});

test('209 AC9：编辑者看不到运营菜单，直接打开地址也看不到数据', async ({ visit }) => {
  const editor = await visit('editor');
  await workbenchReady(editor);
  const menu = sidebar(editor);
  await expect(menu.getByText('运营', { exact: true })).toHaveCount(0);
  await expect(menu.getByRole('group').filter({ hasText: '能力' }).getByRole('link')).toHaveText([
    '图片模型',
    '音视频能力',
    '供应商连接'
  ]);
  for (const [path, name] of [
    ['users', '用户与积分'],
    ['tasks', '任务与用量'],
    ['generation-settings', '生成设置'],
    ['operations', '操作记录'],
    ['platforms', '媒体平台'],
    ['account', '账户资料'],
    ['add-member', '添加成员']
  ]) {
    await editor.goto(`/admin/${path}`);
    await expect(heading(editor, `没有权限打开「${name}」`)).toBeVisible();
    await expect(editor.getByRole('grid')).toHaveCount(0);
  }
});

test('209 AC10：任务页、媒体平台页和账户页能用，正式构建里没有测试账本', async ({ visit }) => {
  const admin = await visit('admin', '/admin/tasks');
  await expect(admin.getByRole('region', { name: '任务列表' })).toBeVisible();
  await expect(admin.getByText('这段时间没有符合条件的任务。')).toBeVisible();
  await admin.goto('/admin/platforms');
  await expect(admin.getByRole('button', { name: '新增能力' })).toBeVisible();
  await admin.goto('/admin/account');
  await admin.getByRole('textbox', { name: /^名称/ }).fill('值班管理员');
  await admin.getByRole('button', { name: '保存名称' }).click();
  await admin.reload();
  await expect(admin.getByRole('textbox', { name: /^名称/ })).toHaveValue('值班管理员');
  await admin.goto('/admin/dev-ledger');
  await expect(heading(admin, '概览')).toBeVisible();
  await expect(admin.getByText('测试账本')).toHaveCount(0);
});

test('009 AC7：登录状态失效（401）按未登录处理，回到登录页，重新登录后回到原来的页面', async ({ visit }) => {
  const admin = await visit('admin', '/admin/users');
  await expect(admin.getByRole('region', { name: '用户列表' }).getByRole('row')).toBeVisible();
  // 令牌的签名对不上：账号服务和 PostgREST 都不认
  await admin.evaluate(() => {
    const name = Object.keys(localStorage).find(key => key.startsWith('aiao-media-admin-supabase-session'))!;
    const saved = JSON.parse(localStorage.getItem(name)!) as { access_token: string };
    localStorage.setItem(
      name,
      JSON.stringify({ ...saved, access_token: `${saved.access_token.slice(0, -8)}AAAAAAAA` })
    );
  });
  await admin.reload();
  await expect(heading(admin, '管理员登录')).toBeVisible();
  await signIn(admin, site.accounts.admin);
  await expect(admin).toHaveURL(/\/admin\/users$/);
});

test('009 AC7：命令服务读不到后端（503）时说明可以重试，不退出登录，恢复后接着推送', async ({ visit }) => {
  const item = publicTemplate();
  const author = await desk('admin');
  await author.client.mergeBranch(await author.edit('后端断开前', { [item.key]: item }), '后端断开前');
  const editor = await visit('editor', '/admin/entities/media/PromptTemplate');
  await workbenchReady(editor);
  await newBranch(editor, `断开 ${item.key}`);
  const form = await openTemplate(editor, item.key);
  await fillTemplate(form, { name: '后端断开时改的' });
  await saveTemplate(form);
  await control('postgrest/cut');
  try {
    await syncButton(editor, /^推送：待推送 1 条记录/).click();
    const dialog = editor.getByRole('dialog', { name: /^推送到分支/ });
    await expect(dialog.getByRole('treeitem', { level: 2 })).toHaveCount(1);
    await dialog.getByRole('button', { name: /^推送到 / }).click();
    await expect(editor.getByText(/推送结果未确认：.*请稍后重试。修改都在此设备/)).toBeVisible(landing);
    await expect(sidebar(editor).getByText(site.accounts.editor.email).first()).toBeVisible();
  } finally {
    await control('postgrest/restore');
  }
  await sidebar(editor)
    .getByRole('link', { name: /^我的修改/ })
    .click();
  // 没传完的那一版单独列着，重试的是同一次推送，不会推出两份
  await editor.getByRole('tabpanel', { name: '修改' }).getByRole('button', { name: '重试' }).click();
  await expect(syncButton(editor, /待推送 0 条记录/)).toBeVisible(landing);
});

test('009 AC7：没有后台权限的账号说明原因，不当成登录失效', async ({ device }) => {
  const page = await (await device()).newPage();
  await page.goto('/admin/users');
  await signIn(page, site.accounts.visitor);
  await expect(heading(page, '没有后台权限')).toBeVisible();
  await expect(page.getByRole('alert')).toContainText('后台');
  await expect(page.getByText('已经退出登录')).toBeVisible();
});

test('009 AC14：再装一次新版本，工作台里改过的模板还在，不会重新导入', async ({ visit }) => {
  test.setTimeout(240_000);
  await restoring(async () => {
    const author = await desk('admin');
    await author.client.mergeBranch(await author.edit('升级之前', { vr: { name: '升级之前改的' } }), '升级之前');
    const versions = (await author.trunk()).length;
    await control('workbench/upgrade');
    expect((await author.trunk()).length).toBe(versions);
    expect((await catalog())['vr'].title).toBe('升级之前改的');
    const admin = await visit('admin', '/admin/entities/media/PromptTemplate');
    await workbenchReady(admin);
    const form = await openTemplate(admin, 'vr');
    await expect(field(form, 'name').getByRole('textbox')).toHaveValue('升级之前改的');
  });
});
