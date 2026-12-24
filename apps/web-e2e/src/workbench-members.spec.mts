/** MEDIA-US-210 在界面上的验收：安装、登录、无权限三个入口，各角色能做什么，和怎么把人加进来。 */
import type { Locator, Page } from '@playwright/test';
import {
  approve,
  client,
  conditions,
  control,
  desk,
  expect,
  landing,
  merge,
  nameAccount,
  newAccount,
  publicTemplate,
  signIn,
  site,
  test,
  workbenchReady
} from './workbench-fixture.mts';

const sidebar = (page: Page): Locator => page.getByRole('complementary', { name: '主导航' });
const card = (page: Page, name: string): Locator => page.getByRole('region', { name, exact: true });
/** 提一份变更请求，等人审核。返回它的页面地址。 */
async function pull(title: string): Promise<string> {
  const author = await desk('editor');
  const item = publicTemplate();
  const { pullId } = await author.client.submit(await author.edit(`${title} ${item.key}`, { [item.key]: item }), title);
  return `/admin/pull/${pullId}`;
}

// 一套 API 只能安装一次，所以这条在同一个环境里只能跑一遍
test('210 AC10：还没初始化时进首次安装页，装好之后到登录页', async ({ device }) => {
  const page = await (await device({ baseURL: site.freshOrigin })).newPage();
  await page.goto('/admin/users');
  await expect(page).toHaveURL(`${site.freshOrigin}/admin/install`);
  await expect(card(page, '首次初始化')).toBeVisible();
  await expect(sidebar(page)).toHaveCount(0);
  // 账号服务里已经有管理员，用原来的邮箱和密码完成
  const { email, password } = site.accounts.admin;
  await page.getByLabel('部署初始化密钥').fill(site.bootstrapSecret);
  await page.getByLabel('管理员邮箱').fill(email);
  await page.getByLabel('管理员密码').fill(password);
  await page.getByLabel('确认密码').fill(password);
  await page.getByRole('button', { name: '完成初始化' }).click();
  await expect(page.getByText('初始化完成，请使用管理员账号登录。')).toBeVisible(landing);
  await expect(card(page, '管理员登录')).toBeVisible();
  await page.goto('/admin/install');
  await expect(card(page, '管理员登录')).toBeVisible();
});

test('210 AC10：成员用邮箱密码登录后进后台；不是成员的账号看到无权限页，并且已经退出', async ({ device }) => {
  const member = await (await device()).newPage();
  await member.goto('/admin/');
  await expect(card(member, '管理员登录')).toBeVisible();
  await signIn(member, site.accounts.viewer);
  await expect(sidebar(member).getByText(site.accounts.viewer.email).first()).toBeVisible();

  const visitor = await (await device()).newPage();
  await visitor.goto('/admin/');
  await signIn(visitor, site.accounts.visitor);
  await expect(card(visitor, '没有后台权限')).toBeVisible();
  await expect(visitor.getByText(/已经退出登录/)).toBeVisible();
  await expect(sidebar(visitor)).toHaveCount(0);
  // 真的退出了：再打开后台要重新登录
  await visitor.goto('/admin/users');
  await expect(card(visitor, '管理员登录')).toBeVisible();
});

test('210 AC10：密码不对时说明原因，留在登录页', async ({ device }) => {
  const page = await (await device()).newPage();
  await page.goto('/admin/login');
  await page.getByLabel('邮箱', { exact: true }).fill(site.accounts.admin.email);
  await page.getByLabel('密码', { exact: true }).fill('不是这个密码');
  await page.getByRole('button', { name: '登录后台' }).click();
  await expect(page.getByRole('status')).toContainText(/密码/);
  await expect(card(page, '管理员登录')).toBeVisible();
});

test('210 AC11：没登录也能打开登录、安装、登录回调和 /preview，都不带后台外壳', async ({ device }) => {
  const page = await (await device()).newPage();
  const asked: string[] = [];
  page.on('request', request => {
    const { pathname } = new URL(request.url());
    if (pathname.startsWith('/collaboration-api/') || pathname.startsWith('/rest/')) asked.push(pathname);
  });
  // 已经装好的站点上，安装页和 /preview 会接着走到登录页；回调没有带授权码，也回到登录页说明原因
  for (const path of ['login', 'install', 'auth/callback', 'preview'])
    await test.step(`/admin/${path}`, async () => {
      await page.goto(`/admin/${path}`);
      await expect(card(page, '管理员登录')).toBeVisible();
      await expect(sidebar(page)).toHaveCount(0);
      await expect(page).toHaveTitle('管理员登录 · Aiao Media');
    });
  expect(asked).toEqual([]);
});

test('210 AC12：命令服务停着时照样能登录，登录要用的配置从 /api/installation 读', async ({ device }) => {
  await control('service/stop');
  try {
    const page = await (await device()).newPage();
    const asked: string[] = [];
    page.on('request', request => {
      const { pathname } = new URL(request.url());
      if (pathname.startsWith('/collaboration-api/') || pathname === '/api/installation') asked.push(pathname);
    });
    await page.goto('/admin/users');
    await expect(card(page, '管理员登录')).toBeVisible();
    expect(new Set(asked)).toEqual(new Set(['/api/installation']));
    await signIn(page, site.accounts.admin);
    await expect(page.getByRole('region', { name: '用户列表' }).getByRole('row')).toBeVisible();
  } finally {
    await control('service/start');
  }
});

/** 每个角色都要打不开的管理员页面。 */
async function settingsRefused(page: Page): Promise<void> {
  for (const path of ['members', 'protection', 'usage', 'add-member'])
    await test.step(`打不开 /admin/${path}`, async () => {
      await page.goto(`/admin/${path}`);
      await expect(page.getByRole('main')).toContainText(/没有权限|需要管理员|只有管理员/);
      await expect(page.getByRole('main').getByRole('combobox')).toHaveCount(0);
      await expect(page.getByRole('main').getByRole('radio')).toHaveCount(0);
      await expect(page.getByRole('main').getByRole('searchbox')).toHaveCount(0);
    });
}

test('210 AC13：合并者能编辑、批准和合并，打不开管理员的设置页', async ({ visit, requireReview }) => {
  await requireReview();
  const page = await visit('merger', await pull('请合并者处理'));
  await workbenchReady(page);
  await approve(page);
  await merge(page);
  await page.goto('/admin/entities/media/PromptTemplate');
  await expect(page.getByRole('button', { name: '+ 新增' })).toBeEnabled();
  await settingsRefused(page);
});

test('210 AC13：审核者能批准和评论，不能编辑和合并，打不开管理员的设置页', async ({ visit, requireReview }) => {
  await requireReview();
  const page = await visit('reviewer', await pull('请审核者处理'));
  await workbenchReady(page);
  await page.getByLabel('新评论').fill('标题再短一点');
  await page.getByRole('button', { name: '发表评论', exact: true }).click();
  await expect(page.getByRole('main').getByText('标题再短一点', { exact: true })).toBeVisible(landing);
  await approve(page);
  await expect(page.getByRole('main').getByRole('button', { name: '合并到主干', exact: true })).toHaveCount(0);
  await page.goto('/admin/entities/media/PromptTemplate');
  await expect(page.getByRole('grid', { name: '记录列表' }).getByRole('row')).toBeVisible();
  await expect(page.getByRole('button', { name: '+ 新增' })).toHaveCount(0);
  await settingsRefused(page);
});

test('210 AC13：只读成员能看内容和协作记录，不能编辑、评论、审核和合并，打不开管理员的设置页', async ({
  visit,
  requireReview
}) => {
  await requireReview();
  const page = await visit('viewer', await pull('只读成员看得到'));
  await workbenchReady(page);
  await expect(page.getByRole('heading', { name: '只读成员看得到' })).toBeVisible();
  await expect(conditions(page).first()).toBeVisible();
  for (const name of ['批准当前合并预览', '退回修改', '合并到主干'])
    await expect(page.getByRole('main').getByRole('button', { name, exact: true })).toHaveCount(0);
  await expect(page.getByLabel('新评论')).toHaveCount(0);
  await page.goto('/admin/entities/media/PromptTemplate');
  await expect(page.getByRole('grid', { name: '记录列表' }).getByRole('row')).toBeVisible();
  await expect(page.getByRole('button', { name: '+ 新增' })).toHaveCount(0);
  await settingsRefused(page);
});

test('210 AC14：需要审核时，管理员批准不了自己的变更请求，换一个审核者可以', async ({ visit, requireReview }) => {
  await requireReview();
  const author = await desk('admin');
  const item = publicTemplate();
  const { pullId } = await author.client.submit(
    await author.edit(`自己的 ${item.key}`, { [item.key]: item }),
    '自己提交的'
  );
  const admin = await visit('admin', `/admin/pull/${pullId}`);
  await workbenchReady(admin);
  await expect(
    conditions(admin)
      .filter({ hasText: /^未满足：/ })
      .first()
  ).toBeVisible();
  await expect(admin.getByRole('button', { name: '批准当前合并预览' })).toHaveCount(0);
  const reviewer = await visit('reviewer', `/admin/pull/${pullId}`);
  await workbenchReady(reviewer);
  await approve(reviewer);
});

test('210 AC15：只有一名管理员时，从主干保护页走到「添加成员」并加上，菜单和提示里没有邀请', async ({ visit }) => {
  const { client: caller } = await client(site.accounts.admin);
  const others = (['merger', 'editor', 'reviewer', 'viewer'] as const).map(role => site.accounts[role]);
  const { data: members } = await caller.rpc('rx_team_members', { p_team_id: site.teamId }).throwOnError();
  const held = members as { user_id: string; permissions: string[]; generation: number }[];
  const alone = held.filter(member => member.user_id !== site.accounts.admin.id);
  for (const member of alone)
    await caller
      .rpc('rx_team_set_permissions', {
        p_team_id: site.teamId,
        p_user_id: member.user_id,
        p_permissions: [],
        p_expected_generation: member.generation
      })
      .throwOnError();
  try {
    const account = await newAccount('newcomer');
    await nameAccount(account, '新来的');
    const page = await visit('admin', '/admin/protection');
    await workbenchReady(page);
    // 「需要审核」只选上，不保存：能批准的只剩自己，这一档下面会提示，模板里那条提示带着邀请的入口
    await page.getByRole('radio', { name: /^需要审核/ }).check();
    const hint = page.getByTestId('protection-reviewer-hint');
    await expect(hint).toContainText(`能批准变更请求的只有 ${site.accounts.admin.email} 1 人`);
    await expect(hint.getByRole('button')).not.toHaveCount(0);
    await expect(page.getByText(/邀请/)).toHaveCount(0);
    await page.getByRole('main').getByRole('link', { name: '添加成员' }).click();
    await page.getByLabel('邮箱或账号标识').fill(account.email);
    await page.getByRole('button', { name: '查找账号' }).click();
    await page
      .getByRole('group', { name: '选择账号' })
      .getByRole('radio', { name: new RegExp(account.email) })
      .check();
    await expect(page.getByText('新来的')).toBeVisible();
    await page
      .getByRole('group', { name: '选择角色' })
      .getByRole('radio', { name: /^审核者/ })
      .check();
    await page.getByRole('button', { name: '添加成员', exact: true }).click();
    await expect(page.getByRole('main').getByText(`已把 ${account.email} 加为审核者。`)).toBeVisible();

    await page.getByRole('main').getByRole('link', { name: '成员与权限' }).click();
    const row = page.getByRole('row', { name: new RegExp(`^${account.email}`) });
    await expect(row.getByRole('combobox')).toContainText('审核者');
    await expect(page.getByText(/邀请/)).toHaveCount(0);
    const newcomer = await visit(account);
    await workbenchReady(newcomer);
    // 第一次加进来，审计不能写成重新启用
    await page.goto('/admin/audit');
    const added = page
      .getByRole('main')
      .getByText(/加为成员，角色为/)
      .filter({ hasText: account.email });
    await expect(added.first()).toContainText('审核者', landing);
  } finally {
    for (const member of alone.filter(item => others.some(({ id }) => id === item.user_id)))
      await caller
        .rpc('media_console_add_member', { p_target: member.user_id, p_permissions: member.permissions })
        .throwOnError();
  }
});
