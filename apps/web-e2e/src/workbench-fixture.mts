/** 工作台浏览器验收的公共部分：站点设置、每个角色的登录、备数据用的编辑台，以及页面上反复要做的动作。 */
import { test as base, expect, type Browser, type BrowserContext, type Locator, type Page } from '@playwright/test';
import { createClient } from '@supabase/supabase-js';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { TEMPLATE_FIELD_LABELS, type TemplateField } from '../../../packages/domain/src/workbench/template-fields.ts';
import type { Fields } from '../../workbench/src/editor-client.ts';
import { openDesk, type Desk } from '../../workbench/test/stack/desk.ts';

export { expect };

export interface Account {
  readonly id: string;
  readonly email: string;
  readonly password: string;
}
export type Role = 'admin' | 'merger' | 'editor' | 'reviewer' | 'viewer' | 'visitor';
interface Site {
  readonly origin: string;
  readonly freshOrigin: string;
  readonly bootstrapSecret: string;
  readonly controls: string;
  readonly supabaseUrl: string;
  readonly anonKey: string;
  readonly serviceRoleKey: string;
  readonly databaseUrl: string;
  readonly teamId: string;
  readonly accounts: Readonly<Record<Role, Account>>;
}
/** 没有环境变量时读 `workbench-acceptance.mjs --serve` 留下的设置，方便反复跑单条用例。 */
export const site = JSON.parse(
  process.env['AIAO_WORKBENCH'] ?? readFileSync(resolve(import.meta.dirname, '../../../tmp/workbench-e2e.json'), 'utf8')
) as Site;

/** 第一次在一个浏览器里进工作台：建库、取回主干。 */
export const firstEntry = { timeout: 60_000 };
/** 一条命令往返，加上本机跟上结果。 */
export const landing = { timeout: 30_000 };

type Control =
  | `service/${'start' | 'stop'}`
  | `postgrest/${'cut' | 'restore'}`
  | 'catalog/drift'
  | `workbench/${'enable' | 'upgrade'}`
  | `capabilities/${'enable' | 'disable'}`;
/** 停掉或启动命令服务、断开它的 PostgREST、把公开目录改得和主干不一致、重新安装工作台、装一个新版本、启用或停用能力发布。 */
export async function control(action: Control): Promise<void> {
  const response = await fetch(`${site.controls}/${action}`, { method: 'POST' });
  if (!response.ok) throw new Error(`${action}：${await response.text()}`);
}

const session = { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false };
/** 服务角色只用来建账号和核对结果，页面拿不到。 */
export const backstage = createClient(site.supabaseUrl, site.serviceRoleKey, { auth: session });
export async function client(account: Account) {
  const signedIn = createClient(site.supabaseUrl, site.anonKey, { auth: session });
  const { data, error } = await signedIn.auth.signInWithPassword(account);
  if (error) throw error;
  return { client: signedIn, token: data.session.access_token };
}
/** 现建一个已验证邮箱的普通账号，给要改账号状态的用例用。 */
export async function newAccount(name: string): Promise<Account> {
  const account = { email: `${name}-${randomUUID().slice(0, 8)}@example.test`, password: randomUUID() };
  const { data, error } = await backstage.auth.admin.createUser({ ...account, email_confirm: true });
  if (error) throw error;
  return { ...account, id: data.user.id };
}
/** 给账号起一个名称。 */
export async function nameAccount(account: Pick<Account, 'id'>, name: string): Promise<void> {
  await backstage
    .from('media_profiles')
    .upsert({ user_id: account.id, display_name: name, revision: 1, updated_at: new Date().toISOString() })
    .throwOnError();
}
/** 绕过界面备数据：命令和浏览器走同一个入口、同一套权限。 */
export async function desk(role: Role): Promise<Desk> {
  const account = site.accounts[role];
  const { token } = await client(account);
  return openDesk({
    commands: `${site.origin}/collaboration-api`,
    supabaseUrl: site.supabaseUrl,
    supabaseKey: site.anonKey,
    teamId: site.teamId,
    userId: account.id,
    token
  });
}
/** 一条合格的公开模板。标识每次不同，用例之间互不影响。 */
export function publicTemplate(fields: Fields = {}): Fields & { readonly key: string; readonly name: string } {
  const key = `case-${randomUUID().slice(0, 8)}`;
  return {
    name: `模板 ${key}`,
    prompt: '清晨窗边的一只陶杯',
    image: '/prompt-art/ceramic-still.svg',
    alt: '窗边的陶杯',
    author: 'Aiao',
    source: 'Aiao 原创',
    rights: 'aiao-original-text-and-svg',
    needsReference: 0,
    visibility: 'public',
    ...fields,
    key
  };
}
/** 访客此刻看到的模板：标识到内容。 */
export async function catalog(): Promise<Record<string, { readonly title: string; readonly prompt: string }>> {
  const response = await fetch(`${site.origin}/api/templates`);
  expect(response.status).toBe(200);
  const { templates } = (await response.json()) as {
    templates: { template: { id: string; title: string; prompt: string } }[];
  };
  return Object.fromEntries(templates.map(({ template }) => [template.id, template]));
}

/** 页面出的错：被内容安全策略拦下的资源、没有处理的异常。 */
export interface Trouble {
  readonly policy: string[];
  readonly errors: string[];
}
async function watched(context: BrowserContext): Promise<Trouble> {
  const trouble: Trouble = { policy: [], errors: [] };
  await context.exposeBinding('__violation', (_source, text: string) => trouble.policy.push(text));
  await context.addInitScript(() => {
    document.addEventListener('securitypolicyviolation', event => {
      const report = Reflect.get(window, '__violation') as (text: string) => void;
      report(`${event.effectiveDirective} ${event.blockedURI} @ ${location.pathname}`);
    });
  });
  context.on('weberror', error => {
    // 新开的空白页上只有用例自己的初始化脚本在跑
    if (error.page()?.url() !== 'about:blank') trouble.errors.push(error.error().message);
  });
  return trouble;
}

/** 填好登录页并进到后台。登录成功是整页载入，等地址离开登录页。 */
export async function signIn(page: Page, account: Account): Promise<void> {
  await page.getByLabel('邮箱', { exact: true }).fill(account.email);
  await page.getByLabel('密码', { exact: true }).fill(account.password);
  await page.getByRole('button', { name: '登录后台' }).click();
  await expect(page).not.toHaveURL(/\/login/);
}

interface Visits {
  /** 一个新浏览器。用例结束时关掉，并核对没有资源被内容安全策略拦下、没有未处理的异常。 */
  device(options?: Parameters<Browser['newContext']>[0]): Promise<BrowserContext>;
  /** 在一个新浏览器里登录后台，停在 `path`。 */
  visit(who: Role | Account, path?: string): Promise<Page>;
  /** 把主干保护改成「需要审核」，用例结束后改回「无需审核」。 */
  requireReview(): Promise<void>;
}
export const test = base.extend<Visits>({
  device: async ({ browser }, use) => {
    const devices: [BrowserContext, Trouble][] = [];
    await use(async options => {
      const context = await browser.newContext({ baseURL: site.origin, ...options });
      devices.push([context, await watched(context)]);
      return context;
    });
    for (const [context] of devices) await context.close();
    expect(devices.map(([, trouble]) => trouble)).toEqual(devices.map(() => ({ policy: [], errors: [] })));
  },
  visit: async ({ device }, use) => {
    await use(async (who, path = '/admin/') => {
      const page = await (await device()).newPage();
      await page.goto(path);
      await signIn(page, typeof who === 'string' ? site.accounts[who] : who);
      return page;
    });
  },
  // Playwright 要求第一个参数写成解构
  // eslint-disable-next-line no-empty-pattern
  requireReview: async ({}, use) => {
    const { client: admin } = await desk('admin');
    let changed = false;
    await use(async () => {
      changed = true;
      await admin.setPolicy('review');
    });
    if (changed) await admin.setPolicy('none');
  }
});

/** 顶栏的推拉按钮。名字以「推送」「拉取」「检查更新」开头，后面写着待推送和待拉取的条数。 */
export const syncButton = (page: Page, name: RegExp): Locator =>
  page.getByRole('group', { name: '推送与拉取' }).getByRole('button', { name });
/** 状态栏里的当前位置：主干，或者哪条分支、推送没有。 */
export const position = (page: Page): Locator =>
  page.getByRole('region', { name: '状态栏' }).getByRole('button', { name: /^(当前位置：主干|分支：)/ });
/** 等工作台在本机准备好：位置定下来，推拉按钮能用。 */
export async function workbenchReady(page: Page): Promise<void> {
  await expect(position(page)).toBeVisible(firstEntry);
  await expect(syncButton(page, /./)).toBeEnabled(firstEntry);
}
/** 打开当前位置的菜单并点一项。 */
export async function positionMenu(page: Page, item: string): Promise<void> {
  await position(page).click();
  await page.getByRole('menu').getByRole('menuitem', { name: item, exact: true }).click();
}
export async function newBranch(page: Page, name: string): Promise<void> {
  await positionMenu(page, '新建分支…');
  const dialog = page.getByRole('dialog', { name: '新建分支' });
  await dialog.getByLabel('分支名称', { exact: true }).fill(name);
  await dialog.getByRole('button', { name: '新建分支', exact: true }).click();
  await expect(position(page)).toContainText(`分支：${name}`, landing);
}

/** 改动打包模板或全部模板的用例用它包起来：结束时把主干恢复到开始时的内容，后面的用例照常。 */
export async function restoring(run: () => Promise<void>): Promise<void> {
  const admin = await desk('admin');
  const { commitId } = await admin.latest();
  try {
    await run();
  } finally {
    const branch = await admin.client.restore(await admin.trunk(), commitId);
    await admin.client.mergeBranch(branch, branch.name);
  }
}

/** 模板列表。表格画在画布上，给键盘和读屏用的是当前那一行。 */
export const templateRow = (page: Page): Locator => page.getByRole('grid', { name: '记录列表' }).getByRole('row');
export async function openTemplates(page: Page): Promise<void> {
  await page
    .getByRole('navigation', { name: '页签' })
    .or(page.getByRole('complementary', { name: '主导航' }))
    .getByRole('link', { name: /^提示词模板/ })
    .first()
    .click();
  await expect(templateRow(page)).toBeVisible();
}
/** 用方向键走到标识是 `key` 的那一行。列表会随本机数据重排，走到头没找到就从头再来。 */
export async function goToTemplate(page: Page, key: string): Promise<void> {
  const row = templateRow(page);
  const name = async () => (await row.getAttribute('aria-label')) ?? (await row.innerText());
  await expect(async () => {
    await row.focus();
    await page.keyboard.press('Home');
    for (;;) {
      const current = await name();
      if (current.includes(`；标识：${key}；`)) return;
      const [, at, total] = /^第 (\d+) 行，共 (\d+) 行/.exec(current) ?? [];
      if (!at || at === total) throw new Error(`列表里没有模板 ${key}：${current}`);
      await page.keyboard.press('ArrowDown');
      await expect.poll(name, { timeout: 2000 }).not.toBe(current);
    }
  }).toPass(landing);
}
export const templateForm = (page: Page): Locator => page.getByRole('dialog', { name: /提示词模板$/ });
/** 表单里的一个字段：分组名就是字段显示名，必填的后面带星号。 */
export const field = (form: Locator, name: TemplateField): Locator =>
  form.getByRole('group', { name: new RegExp(`^${TEMPLATE_FIELD_LABELS[name].replace(/[（）]/g, '.')}( \\*)?$`) });
/** 按显示的文字填表：下拉框按选项名选，其余按输入框填。 */
export async function fillTemplate(
  form: Locator,
  values: Readonly<Partial<Record<TemplateField, string>>>
): Promise<void> {
  for (const [name, value] of Object.entries(values) as [TemplateField, string][]) {
    const group = field(form, name);
    if (['image', 'rights', 'visibility'].includes(name)) {
      await group.getByRole('combobox').click();
      await form.page().getByRole('option', { name: value, exact: true }).click();
      await expect(group.getByRole('combobox')).toContainText(value);
    } else {
      await group.getByRole('textbox').fill(value);
      await group.getByRole('textbox').blur();
    }
  }
}
export async function openTemplate(page: Page, key: string): Promise<Locator> {
  await goToTemplate(page, key);
  await page.keyboard.press('Enter');
  const form = templateForm(page);
  // 记录是打开之后才读进表单的：先看到原来的标识，再改
  await expect(field(form, 'key').getByRole('textbox')).toHaveValue(key);
  return form;
}
export async function saveTemplate(form: Locator): Promise<void> {
  await form.getByRole('button', { name: '保存', exact: true }).click();
  await expect(form).toHaveCount(0);
}
/** 推送这条分支上还没推送的 `count` 条记录。 */
export async function push(page: Page, count = 1): Promise<void> {
  await syncButton(page, new RegExp(`^推送：待推送 ${count} 条记录`)).click();
  const dialog = page.getByRole('dialog', { name: /^推送到分支/ });
  // 清单读出来之前，按推送不起作用
  await expect(dialog.getByRole('tree', { name: '未推送的修改' }).getByRole('treeitem', { level: 2 })).toHaveCount(
    count
  );
  await dialog.getByRole('button', { name: /^推送到 / }).click();
  await expect(syncButton(page, /待推送 0 条记录/)).toBeVisible(landing);
}
/** 需要审核时，把已经推送的分支送审，停在变更请求的页面上。返回页面地址。 */
export async function submit(page: Page, title: string): Promise<string> {
  await positionMenu(page, '送审');
  const dialog = page.getByRole('dialog', { name: /^送审分支/ });
  await dialog.getByLabel('变更请求标题').fill(title);
  await dialog.getByRole('button', { name: '送审', exact: true }).click();
  await expect(page.getByRole('heading', { name: title, exact: true })).toBeVisible(landing);
  await expect(page).toHaveURL(/\/admin\/pull\//);
  return page.url();
}
/** 变更请求页上的合并条件。 */
export const conditions = (page: Page): Locator =>
  page
    .getByRole('main')
    .getByRole('listitem')
    .filter({ hasText: /^(已|未)满足：/ });
export async function approve(page: Page): Promise<void> {
  await page.getByRole('button', { name: '批准当前合并预览' }).click();
  await expect(conditions(page).filter({ hasText: '各审批阶段都已满足' })).toBeVisible(landing);
}
export async function merge(page: Page): Promise<void> {
  await page.getByRole('button', { name: '合并到主干', exact: true }).click();
  await expect(page.getByText('已合并到主干，本机已在这次合并上')).toBeVisible(landing);
}
/** 无需审核时，把已推送的分支直接合并进主干。 */
export async function mergeBranch(page: Page): Promise<Locator> {
  await positionMenu(page, '合并到主干');
  const dialog = page.getByRole('dialog', { name: /^合并分支/ });
  await dialog.getByRole('button', { name: '合并到主干', exact: true }).click();
  return dialog;
}
