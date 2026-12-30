/** MEDIA-US-309 在用户端看得到的部分：灵感页的内容全部来自工作台发布的目录；以及用户端和管理端同时开着时互不影响。 */
import type { BrowserContext, Locator, Page } from '@playwright/test';
import { pngFixture } from './local-first.helpers.ts';
import { platformAccount, setupPlatform, taskFixture } from './platform-fixture.ts';
import { templateCatalogStorageKey, templatesPath } from './template-catalog.fixture.mts';
import {
  approve,
  backstage,
  catalog,
  client,
  desk,
  expect,
  field,
  fillTemplate,
  firstEntry,
  landing,
  merge,
  newAccount,
  newBranch,
  openTemplate,
  position,
  publicTemplate,
  push,
  restoring,
  saveTemplate,
  signIn,
  site,
  submit,
  syncButton,
  templateRow,
  test,
  workbenchReady,
  type Account
} from './workbench-fixture.mts';

const card = (page: Page, title: string): Locator => page.getByRole('button', { name: `查看${title}`, exact: true });
const cards = (page: Page): Locator => page.getByRole('button', { name: /^查看(?!全部)/ });
const total = (page: Page, count: number) => page.getByText(`共 ${count} 个灵感`);
const lastSeen = (page: Page): Locator =>
  page.getByText('在线灵感暂时读不到，显示的是上次加载的内容。', { exact: true });
const composer = (page: Page): Locator => page.getByRole('textbox', { name: '创意描述' });

/** 离线外壳装好并接管了页面，之后断网也打得开。 */
async function offlineReady(page: Page): Promise<void> {
  await page.evaluate(async () => {
    await navigator.serviceWorker.ready;
  });
  await expect
    .poll(async () => {
      if (await page.evaluate(() => Boolean(navigator.serviceWorker.controller))) return true;
      await page.reload();
      return false;
    }, landing)
    .toBe(true);
}
async function signInUser(page: Page, account: Account): Promise<void> {
  await page.getByRole('button', { name: '登录账号', exact: true }).click();
  await page.getByLabel('邮箱', { exact: true }).fill(account.email);
  await page.getByLabel('密码', { exact: true }).fill(account.password);
  await page.getByRole('button', { name: '登录', exact: true }).click();
  await expect(page.getByRole('heading', { name: '已登录', exact: true })).toBeVisible();
}
const synchronized = (page: Page): Locator => page.getByLabel('工作区同步').getByText('同步已确认', { exact: false });
/** 服务端收到的草稿正文。 */
async function uploadedDraft(account: Account): Promise<string> {
  const { data: workspace } = await backstage
    .from('media_workspaces')
    .select('id')
    .eq('owner_id', account.id)
    .single()
    .throwOnError();
  const { data } = await backstage
    .from('media_sync_records')
    .select('payload')
    .eq('workspaceId', workspace!.id)
    .eq('kind', 'draft')
    .single()
    .throwOnError();
  return JSON.stringify(data!.payload);
}

test('309 AC15：编辑者改模板、推送、送审，管理员批准并合并后，灵感页看到新内容', async ({
  visit,
  device,
  requireReview
}) => {
  test.setTimeout(300_000);
  const author = await desk('admin');
  const item = publicTemplate();
  await author.client.mergeBranch(await author.edit(`上架 ${item.key}`, { [item.key]: item }), `上架 ${item.key}`);
  await requireReview();
  const visitor = await (await device()).newPage();
  await visitor.goto('/');
  await expect(card(visitor, item.name)).toBeVisible();

  const editor = await visit('editor', '/admin/entities/media/PromptTemplate');
  await workbenchReady(editor);
  await newBranch(editor, `改 ${item.key}`);
  const title = `灵感 ${item.key}`;
  const form = await openTemplate(editor, item.key);
  await fillTemplate(form, { name: title });
  await saveTemplate(form);
  await push(editor);
  const url = await submit(editor, `改 ${item.key}`);
  await visitor.reload();
  await expect(card(visitor, item.name)).toBeVisible();
  await expect(card(visitor, title)).toHaveCount(0);

  const admin = await visit('admin', new URL(url).pathname);
  await workbenchReady(admin);
  await approve(admin);
  await merge(admin);
  await visitor.reload();
  await expect(card(visitor, title)).toBeVisible();
  await expect(card(visitor, item.name)).toHaveCount(0);
});

test('309 AC19：改成内部的模板从灵感页消失；全部改成内部后是空页面，刷新也不出现打包的内容', async ({ device }) => {
  const author = await desk('admin');
  const page = await (await device()).newPage();
  const before = await catalog();
  const [key, ...rest] = Object.keys(before);
  const withdraw = async (keys: readonly string[], title: string) => {
    const changes = Object.fromEntries(keys.map(item => [item, { visibility: 'internal' }]));
    await author.client.mergeBranch(await author.edit(title, changes), title);
  };
  await page.goto('/');
  await expect(total(page, rest.length + 1)).toBeVisible();
  await expect(card(page, before[key].title)).toBeVisible();
  await restoring(async () => {
    await withdraw([key], '撤下一条');
    await page.reload();
    await expect(total(page, rest.length)).toBeVisible();
    await expect(card(page, before[key].title)).toHaveCount(0);

    await withdraw(rest, '全部撤下');
    for (let visit = 0; visit < 2; visit++) {
      await page.reload();
      await expect(page.getByText('现在没有上架的灵感。', { exact: true })).toBeVisible();
      await expect(cards(page)).toHaveCount(0);
    }
  });
  await page.reload();
  await expect(total(page, rest.length + 1)).toBeVisible();
});

test('309 AC20：打开过一次之后断网，或者目录接口出错，灵感页显示上次加载的模板并说明', async ({ device }) => {
  const context = await device();
  const page = await context.newPage();
  const count = Object.keys(await catalog()).length;
  await page.goto('/');
  await expect(total(page, count)).toBeVisible();
  await offlineReady(page);
  await context.setOffline(true);
  await page.reload();
  await expect(lastSeen(page)).toBeVisible();
  await expect(total(page, count)).toBeVisible();
  await context.setOffline(false);
  await expect(lastSeen(page)).toHaveCount(0);

  await context.route(templatesPath, route => route.fulfill({ status: 503, json: { error: 'unavailable' } }));
  await page.reload();
  await expect(lastSeen(page)).toBeVisible();
  await expect(total(page, count)).toBeVisible();
});

test('309 AC21：全新浏览器第一次就读不到目录，灵感页提示联网后再试，其他页面照常，联网后自己加载', async ({
  device
}) => {
  const context = await device();
  const page = await context.newPage();
  await context.route(templatesPath, route => route.abort('internetdisconnected'));
  await page.goto('/');
  await expect(page.getByText('灵感需要联网加载，请联网后再试。', { exact: true })).toBeVisible();
  await expect(cards(page)).toHaveCount(0);
  await page.goto('/library');
  await expect(page.getByRole('heading', { name: '我的图片', exact: true })).toBeVisible();
  await page.goto('/images');
  await composer(page).fill('没有灵感也能写');
  await expect(page.getByText('输入已保存到本机', { exact: true })).toBeVisible();
  await page.goto('/');
  await expect(page.getByText('灵感需要联网加载，请联网后再试。', { exact: true })).toBeVisible();
  await context.setOffline(true);
  await context.unroute(templatesPath);
  await context.setOffline(false);
  await expect(total(page, Object.keys(await catalog()).length)).toBeVisible();
});

test('309 AC22：用 coffee 建的旧草稿，模板撤下之后仍能打开和生成，本机存储只多出目录这一项', async ({ device }) => {
  const author = await desk('admin');
  const coffee = publicTemplate({ name: '咖啡馆的早晨', prompt: '木桌上的一杯拿铁' });
  await author.client.mergeBranch(
    await author.edit('旧版本的模板', { coffee: { ...coffee, key: 'coffee' } }),
    '旧版本的模板'
  );
  // 生图接口和账号是替身：真的会产生费用。目录仍从真的站点读
  const context = await device({ serviceWorkers: 'block' });
  await setupPlatform(context);
  await context.route(templatesPath, route => route.continue());
  const page = await context.newPage();
  const png = await pngFixture();
  const prompts: string[] = [];
  await taskFixture(page, request => {
    prompts.push((request.postDataJSON() as { prompt: string }).prompt);
    return { json: { data: [{ b64_json: png.toString('base64') }] } };
  });
  await platformAccount(page);
  await page.goto('/');
  await card(page, '咖啡馆的早晨').click();
  await page.getByRole('button', { name: '用这个灵感创作', exact: true }).click();
  await expect(composer(page)).toContainText('木桌上的一杯拿铁');
  await composer(page).fill('木桌上的一杯桂花拿铁');
  await expect(page.getByText('输入已保存到本机', { exact: true })).toBeVisible();

  await author.client.mergeBranch(await author.edit('撤下 coffee', { coffee: null }), '撤下 coffee');
  expect(await catalog()).not.toHaveProperty('coffee');
  // 从旧版本升级上来的浏览器没有目录的缓存
  await page.evaluate(key => localStorage.removeItem(key), templateCatalogStorageKey);
  const storage = () => page.evaluate(() => Object.fromEntries(Object.entries(localStorage)));
  const before = await storage();
  await page.reload();
  await expect(composer(page)).toContainText('木桌上的一杯桂花拿铁');
  await expect
    .poll(async () => Object.keys(await storage()).filter(key => !(key in before)))
    .toEqual([templateCatalogStorageKey]);
  expect(await storage()).toMatchObject(before);
  await page.getByRole('button', { name: '✧ 生成图片' }).click();
  await expect(page.getByText('已保存到本机', { exact: true })).toBeVisible();
  expect(prompts).toEqual([expect.stringContaining('木桌上的一杯桂花拿铁')]);
});

/** 在用户端写一份草稿，登录并第一次启用云同步。 */
async function startSync(page: Page, account: Account, text: string): Promise<void> {
  await page.goto('/images');
  await composer(page).fill(text);
  await expect(page.getByText('输入已保存到本机', { exact: true })).toBeVisible();
  await signInUser(page, account);
  await page.getByRole('button', { name: '启用同步', exact: true }).click();
  await page.getByRole('button', { name: '确认并启用同步' }).click();
  await expect(synchronized(page)).toBeVisible(landing);
}

test('009 AC6：装了工作台之后，不是成员的普通账号读不到工作台，自己的云同步照常', async ({ device }) => {
  const account = await newAccount('ordinary');
  const { client: caller } = await client(account);
  for (const table of ['admin_workspaces', 'media_prompt_templates']) {
    const { data } = await caller.from(table).select().limit(1);
    expect(data ?? []).toEqual([]);
  }
  const members = await caller.rpc('rx_team_members', { p_team_id: site.teamId });
  expect(members.data ?? []).toEqual([]);

  const first = await (await device()).newPage();
  await startSync(first, account, '第一台设备上写的');
  expect(await uploadedDraft(account)).toContain('第一台设备上写的');
  const second = await (await device()).newPage();
  await second.goto('/images');
  await signInUser(second, account);
  await second.getByRole('button', { name: '启用同步', exact: true }).click();
  await second.getByRole('button', { name: '确认并启用同步' }).click();
  await expect(synchronized(second)).toBeVisible(landing);
  await second.getByRole('button', { name: '关闭账号窗口' }).click();
  await expect(composer(second)).toContainText('第一台设备上写的');
});

/** 这个浏览器里启用了的 Service Worker：范围和脚本。在一张图片上问，页面不会自己跳走；已登录时登录页会。 */
const workers = async (context: BrowserContext): Promise<string[]> => {
  const page = await context.newPage();
  await page.goto('/favicon.ico');
  const found = await page.evaluate(async () =>
    (await navigator.serviceWorker.getRegistrations())
      .flatMap(({ active, scope }) =>
        active ? [`${new URL(scope).pathname} ${new URL(active.scriptURL).pathname}`] : []
      )
      .sort()
  );
  await page.close();
  return found;
};

test('209 AC11：管理端开着时，用户端断网能冷启动，联网后云同步照常，管理端不占站点根的离线外壳', async ({ device }) => {
  const context = await device();
  const page = await context.newPage();
  const account = await newAccount('both');
  await startSync(page, account, '断网之前写的');
  await page.getByRole('button', { name: '关闭账号窗口' }).click();
  await offlineReady(page);

  const admin = await context.newPage();
  await admin.goto('/admin/entities/media/PromptTemplate');
  await signIn(admin, site.accounts.admin);
  await workbenchReady(admin);
  // 站点根只归用户端；管理端自己的那一个只管 /admin/，登记得对不对在 admin-offline.spec.ts 里核对
  expect((await workers(context)).filter(worker => !worker.startsWith('/admin/ '))).toEqual(['/ /offline-worker.js']);

  await page.close();
  await context.setOffline(true);
  const cold = await context.newPage();
  await cold.goto('/images');
  await expect(composer(cold)).toContainText('断网之前写的');
  await composer(cold).fill('断网的时候写的');
  await expect(cold.getByText('输入已保存到本机', { exact: true })).toBeVisible();

  await context.setOffline(false);
  await cold.getByRole('button', { name: '我的账号', exact: true }).click();
  await cold.getByRole('button', { name: '立即同步', exact: true }).click();
  await expect.poll(() => uploadedDraft(account), landing).toContain('断网的时候写的');
  await expect(synchronized(cold)).toBeVisible();
  await expect(templateRow(admin)).toBeVisible();
});

test('209 AC17：管理端联网打开过一次，断网冷启动仍能看和改工作台里的内容，联网后推送；用户端也能冷启动', async ({
  device
}) => {
  const author = await desk('admin');
  const item = publicTemplate({ prompt: '断网时也要看得到的一句' });
  await author.client.mergeBranch(await author.edit(`上架 ${item.key}`, { [item.key]: item }), `上架 ${item.key}`);
  const context = await device();
  const user = await context.newPage();
  await user.goto('/images');
  await offlineReady(user);
  const page = await context.newPage();
  await page.goto('/admin/entities/media/PromptTemplate');
  await signIn(page, site.accounts.admin);
  await workbenchReady(page);
  await expect(templateRow(page)).toBeVisible();
  await newBranch(page, `断网改 ${item.key}`);
  // 协作包确认这一版的文件都在本机之后才写上
  await expect(page.locator('[data-offline-ready="true"]')).toBeAttached(landing);
  await expect(page.getByTestId('offline-status')).toBeHidden();

  for (const opened of context.pages()) await opened.close();
  await context.setOffline(true);
  const cold = await context.newPage();
  await cold.goto('/admin/entities/media/PromptTemplate');
  // 断网时推拉按钮不能用，等不了 workbenchReady。回到断网前的分支时列表会重画，先等位置定下来，按键才不会丢
  await expect(position(cold)).toContainText(`分支：断网改 ${item.key}`, firstEntry);
  const form = await openTemplate(cold, item.key);
  await expect(field(form, 'prompt').getByRole('textbox')).toHaveValue('断网时也要看得到的一句');
  await fillTemplate(form, { name: `断网改的 ${item.key}` });
  await saveTemplate(form);
  await expect(syncButton(cold, /待推送 1 条记录/)).toBeVisible();
  await cold.goto('/admin/users');
  await expect(cold.getByRole('heading', { name: '「用户与积分」要联网才能打开' })).toBeVisible();
  const offlineUser = await context.newPage();
  await offlineUser.goto('/images');
  await expect(composer(offlineUser)).toBeVisible();

  await context.setOffline(false);
  await expect(cold.getByRole('heading', { name: '用户与积分', exact: true }).first()).toBeVisible(landing);
  await cold.goto('/admin/entities/media/PromptTemplate');
  await workbenchReady(cold);
  await push(cold);
});
