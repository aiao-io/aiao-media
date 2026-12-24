/** 工作台主要页面的无障碍扫描：axe，WCAG 2.1 A 和 AA。 */
import AxeBuilder from '@axe-core/playwright';
import type { Page } from '@playwright/test';
import {
  desk,
  expect,
  fillTemplate,
  landing,
  newBranch,
  openTemplate,
  publicTemplate,
  saveTemplate,
  signIn,
  site,
  templateForm,
  test,
  workbenchReady
} from './workbench-fixture.mts';

/**
 * 已经查明、不在本仓库里的问题。每条写明是哪条规则、哪个元素；协作包修好之后删掉。
 *
 * - 铃铛的名字是「通知（1 条未读）」，看得见的文字是「1」：axe 去掉全角括号后把「通知1」当成一个词，误报。
 * - 评论框输入 @ 时出候选人：协作包在普通的多行输入框上写了 `aria-expanded`，要先有 `role="combobox"`。
 * - 历史和改动详情里能左右滚动的表格：协作包没有让它能用键盘聚焦。
 */
const known: readonly (readonly [rule: string, element: RegExp])[] = [
  ['label-content-name-mismatch', /data-testid="shell-notifications"/],
  ['aria-allowed-attr', /^<textarea /],
  ['scrollable-region-focusable', /^<div class="overflow-x-auto rounded-box/]
];

/** 扫描整页。每条问题写成一行：规则、影响、元素和原因，失败时直接看得出改哪里。 */
async function scan(page: Page): Promise<void> {
  // 对比度要按最后的颜色算：等正在进行的淡入和滑出结束
  await page.evaluate(() => Promise.all(document.getAnimations().map(item => item.finished.catch(() => undefined))));
  const { violations } = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'])
    .analyze();
  const problems = violations.flatMap(({ id, impact, nodes }) =>
    nodes
      .filter(({ html }) => !known.some(([rule, element]) => rule === id && element.test(html)))
      .map(({ html, failureSummary }) => `${id}（${impact}）${html.slice(0, 160)}：${failureSummary}`)
  );
  expect.soft(problems, new URL(page.url()).pathname).toEqual([]);
}

test('登录页、无权限页没有 WCAG 2.1 AA 问题', async ({ device }) => {
  const page = await (await device()).newPage();
  await page.goto('/admin/login');
  await expect(page.getByLabel('密码', { exact: true })).toBeVisible();
  await scan(page);
  await signIn(page, site.accounts.visitor);
  await expect(page.getByRole('heading', { name: '没有后台权限' })).toBeVisible();
  await scan(page);
});

test('模板列表、编辑表单和我的修改没有 WCAG 2.1 AA 问题', async ({ visit }) => {
  const page = await visit('admin', '/admin/entities/media/PromptTemplate');
  await workbenchReady(page);
  await newBranch(page, `扫描 ${publicTemplate().key}`);
  await scan(page);
  const form = await openTemplate(page, 'vr');
  await scan(page);
  await fillTemplate(form, { name: '扫描时改的' });
  await saveTemplate(form);
  await expect(templateForm(page)).toHaveCount(0);
  await page.goto('/admin/my-changes');
  await expect(page.getByRole('region', { name: '修改详情' }).getByText('扫描时改的').first()).toBeVisible(landing);
  await scan(page);
  await page.goto('/admin/my-changes/history');
  await expect(page.getByRole('tab', { name: '历史' })).toHaveAttribute('aria-selected', 'true');
  await scan(page);
});

test('变更请求的列表和详情没有 WCAG 2.1 AA 问题', async ({ visit, requireReview }) => {
  await requireReview();
  const author = await desk('editor');
  const item = publicTemplate();
  const branch = await author.edit(`扫描 ${item.key}`, { [item.key]: item, vr: { name: `改 ${item.key}` } });
  const { pullId } = await author.client.submit(branch, '扫描这一份');
  const page = await visit('admin', '/admin/pulls');
  await workbenchReady(page);
  await expect(page.getByRole('link', { name: /^扫描这一份/ }).first()).toBeVisible();
  await scan(page);
  for (const tab of ['', '?tab=files']) {
    await page.goto(`/admin/pull/${pullId}${tab}`);
    await expect(page.getByRole('heading', { name: '扫描这一份' }).first()).toBeVisible(landing);
    await scan(page);
  }
});

test('协作设置和审计页没有 WCAG 2.1 AA 问题', async ({ visit }) => {
  const page = await visit('admin', '/admin/members');
  await workbenchReady(page);
  for (const [path, shown] of [
    ['dashboard', '记录总数'],
    ['members', '移除成员'],
    ['protection', '多级审批'],
    ['usage', '主干版本数'],
    ['branches', '分支'],
    ['audit', '变更请求与审核'],
    ['search', '范围是当前分支']
  ]) {
    await page.goto(`/admin/${path}`);
    await expect(page.getByRole('main').getByText(shown).first()).toBeVisible(landing);
    await scan(page);
  }
});

test('运营页和账户页没有 WCAG 2.1 AA 问题', async ({ visit }) => {
  const page = await visit('admin', '/admin/users');
  const list = page.getByRole('region', { name: '用户列表' });
  await list.getByRole('row').press('Enter');
  await expect(page.getByRole('region', { name: '账号详情' }).getByRole('button', { name: '增加积分' })).toBeVisible();
  await scan(page);
  for (const [path, shown] of [
    ['tasks', '任务与用量'],
    ['operations', '操作记录'],
    ['platforms', '新增能力'],
    ['add-member', '查找账号'],
    ['account', '保存名称']
  ]) {
    await page.goto(`/admin/${path}`);
    await expect(page.getByRole('main').getByText(shown).first()).toBeVisible(landing);
    await scan(page);
  }
});
