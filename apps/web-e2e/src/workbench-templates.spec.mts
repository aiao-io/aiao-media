/** MEDIA-US-309 在管理端界面上的验收：编辑、推送、送审、批准、合并、冲突、撤下和发布失败。 */
import {
  approve,
  catalog,
  conditions,
  control,
  desk,
  expect,
  field,
  fillTemplate,
  goToTemplate,
  landing,
  merge,
  mergeBranch,
  newBranch,
  openTemplate,
  position,
  publicTemplate,
  push,
  saveTemplate,
  submit,
  templateForm,
  test,
  workbenchReady
} from './workbench-fixture.mts';

const templates = '/admin/entities/media/PromptTemplate';
/** 一条原创公开模板在表单里要填的内容，下拉框写选项名。 */
const original = {
  prompt: '傍晚的灯塔\n海面有薄雾',
  image: '原创 · 海岸线',
  alt: '傍晚的灯塔',
  author: 'Aiao',
  source: 'Aiao 原创',
  rights: 'Aiao 原创',
  visibility: '公开'
};

test('309 AC1：编辑者改、推送、送审，审核者批准，合并者合并；访客合并前看到的不变，合并后立即变', async ({
  visit,
  requireReview
}) => {
  await requireReview();
  const key = publicTemplate().key;
  const before = await catalog();
  const editor = await visit('editor', templates);
  await workbenchReady(editor);
  await newBranch(editor, `新增 ${key}`);
  await editor.getByRole('button', { name: '+ 新增' }).click();
  const form = templateForm(editor);
  await fillTemplate(form, { ...original, name: '界面里新建的模板', key });
  await saveTemplate(form);
  await push(editor);
  const pull = await submit(editor, `上架 ${key}`);
  expect(await catalog()).toEqual(before);

  const reviewer = await visit('reviewer', pull);
  await workbenchReady(reviewer);
  await reviewer.getByRole('tab', { name: '改动' }).click();
  await expect(reviewer.getByRole('row', { name: /^标题.*界面里新建的模板/ })).toBeVisible();
  await reviewer.getByRole('tab', { name: '对话' }).click();
  await approve(reviewer);
  expect(await catalog()).toEqual(before);

  const merger = await visit('merger', pull);
  await workbenchReady(merger);
  await merge(merger);
  await expect(merger.getByText('已合并', { exact: true })).toBeVisible();
  expect((await catalog())[key]).toMatchObject({ title: '界面里新建的模板', prompt: '傍晚的灯塔\n海面有薄雾' });
  // 编辑者那边不用刷新，也知道已经合并
  await expect(editor.getByText('已合并', { exact: true })).toBeVisible(landing);
});

test('309 AC2：公开模板缺必填内容时能送审，逐条列出问题，批准和合并都按不下去', async ({ visit, requireReview }) => {
  await requireReview();
  const key = publicTemplate().key;
  const editor = await visit('editor', templates);
  await workbenchReady(editor);
  await newBranch(editor, `没填完 ${key}`);
  await editor.getByRole('button', { name: '+ 新增' }).click();
  const form = templateForm(editor);
  await fillTemplate(form, { name: '没填完的公开模板', key, visibility: '公开' });
  await expect(field(form, 'prompt')).toContainText('公开前要填写提示词');
  await saveTemplate(form);
  await push(editor);
  const pull = await submit(editor, `送审 ${key}`);
  const failed = conditions(editor).filter({ hasText: /^未满足：.*检查未通过/ });
  await expect(failed).toContainText('检查不通过：没填完的公开模板 · 提示词：公开前要填写提示词');
  await expect(failed).toContainText('检查不通过：没填完的公开模板 · 封面：公开前要填写封面');

  const merger = await visit('merger', pull);
  await workbenchReady(merger);
  await expect(merger.getByRole('button', { name: '批准当前合并预览' })).toBeDisabled();
  await expect(merger.getByRole('button', { name: '合并到主干', exact: true })).toBeDisabled();
  expect(await catalog()).not.toHaveProperty(key);
});

test('309 AC3：没填完的内部模板能合并，访客看不到', async ({ visit }) => {
  const key = publicTemplate().key;
  const admin = await visit('admin', templates);
  await workbenchReady(admin);
  await newBranch(admin, `草稿 ${key}`);
  await admin.getByRole('button', { name: '+ 新增' }).click();
  await fillTemplate(templateForm(admin), { name: '还没想好', key });
  await saveTemplate(templateForm(admin));
  await push(admin);
  await mergeBranch(admin);
  await expect(admin.getByText('已合并到主干，本机已在这次合并上')).toBeVisible(landing);
  await goToTemplate(admin, key);
  expect(await catalog()).not.toHaveProperty(key);
});

test('309 AC4：一次合并里互换两条公开模板的标识，访客看到的内容跟着标识换', async ({ visit }) => {
  // 标识在实体上声明了 unique，浏览器的本机库逐条重放提交时会撞上唯一索引：互换推不上去，分两次推上去合并之后，
  // 别的浏览器再也打不开工作台。去掉这个声明（发布时数据库照样拒绝重复）之后删掉这一行。
  test.fixme(true, 'packages/domain 的 PromptTemplate.key 不能声明 unique');
  const [left, right] = [publicTemplate({ prompt: '左边的内容' }), publicTemplate({ prompt: '右边的内容' })];
  const editor = await desk('admin');
  await editor.client.mergeBranch(await editor.edit('两条模板', { [left.key]: left, [right.key]: right }), '两条模板');
  const admin = await visit('admin', templates);
  await workbenchReady(admin);
  await newBranch(admin, `互换 ${left.key}`);
  // 先改名到一个临时标识，再互换：本机同一时刻不会有两条相同的标识
  for (const [from, to] of [
    [left.key, `${left.key}-swap`],
    [right.key, left.key],
    [`${left.key}-swap`, right.key]
  ] as const) {
    const form = await openTemplate(admin, from);
    await fillTemplate(form, { key: to });
    await saveTemplate(form);
  }
  await push(admin, 2);
  await mergeBranch(admin);
  await expect(admin.getByText('已合并到主干，本机已在这次合并上')).toBeVisible(landing);
  const after = await catalog();
  expect([after[left.key].prompt, after[right.key].prompt]).toEqual(['右边的内容', '左边的内容']);
});

test('309 AC5：改回内部并合并就撤下，再改成公开又上架', async ({ visit }) => {
  const item = publicTemplate();
  const editor = await desk('admin');
  await editor.client.mergeBranch(await editor.edit('要撤下的', { [item.key]: item }), '要撤下的');
  const admin = await visit('admin', templates);
  await workbenchReady(admin);
  for (const [visibility, title] of [
    ['内部', '撤下'],
    ['公开', '重新上架']
  ] as const) {
    await newBranch(admin, `${title} ${item.key}`);
    const form = await openTemplate(admin, item.key);
    await fillTemplate(form, { visibility });
    await saveTemplate(form);
    await push(admin);
    await mergeBranch(admin);
    await expect(position(admin)).toHaveAccessibleName('当前位置：主干', landing);
    if (visibility === '公开') expect(await catalog()).toHaveProperty(item.key);
    else expect(await catalog()).not.toHaveProperty(item.key);
  }
});

test('309 AC6：标识和别人刚合并的模板重复时不能合并，说出是哪条模板、什么原因', async ({ visit }) => {
  const item = publicTemplate();
  const editor = await desk('admin');
  const admin = await visit('admin', templates);
  await workbenchReady(admin);
  await newBranch(admin, `重复 ${item.key}`);
  await admin.getByRole('button', { name: '+ 新增' }).click();
  const form = templateForm(admin);
  await fillTemplate(form, { ...original, name: '标识重复的模板', key: item.key });
  await saveTemplate(form);
  await push(admin);
  // 推送之后，别人先把同一个标识合并进了主干
  await editor.client.mergeBranch(await editor.edit('先占用标识', { [item.key]: item }), '先占用标识');
  const [before, trunk] = [await catalog(), (await editor.trunk()).length];
  await mergeBranch(admin);
  await expect(admin.getByText(/标识重复的模板.*标识.*(取值必须唯一|重复)/)).toBeVisible(landing);
  expect(await catalog()).toEqual(before);
  expect((await editor.trunk()).length).toBe(trunk);
});

test('309 AC6：公开的模板超过 200 条时发布失败，说出是哪条模板、什么原因，主干和访客看到的都不变', async ({
  visit
}) => {
  const editor = await desk('admin');
  const room = 200 - Object.keys(await catalog()).length;
  const filler = Object.fromEntries(Array.from({ length: room }, () => publicTemplate()).map(item => [item.key, item]));
  await editor.client.mergeBranch(await editor.edit('放满公开目录', filler), '放满公开目录');
  const [before, trunk] = [await catalog(), (await editor.trunk()).length];
  try {
    expect(Object.keys(before)).toHaveLength(200);
    const key = publicTemplate().key;
    const admin = await visit('admin', templates);
    await workbenchReady(admin);
    await newBranch(admin, `第 201 条 ${key}`);
    await admin.getByRole('button', { name: '+ 新增' }).click();
    const form = templateForm(admin);
    await fillTemplate(form, { ...original, name: '多出来的模板', key });
    await saveTemplate(form);
    await push(admin);
    await mergeBranch(admin);
    await expect(admin.getByText(`模板「多出来的模板」（${key}）不能合并：公开的模板最多 200 条`)).toBeVisible(landing);
    expect(await catalog()).toEqual(before);
    expect((await editor.trunk()).length).toBe(trunk);
  } finally {
    const removed = Object.fromEntries(Object.keys(filler).map(key => [key, null]));
    await editor.client.mergeBranch(await editor.edit('腾出公开目录', removed), '腾出公开目录');
  }
});

test('309 AC14：工作台里有原来打包的 11 条模板，没有 coffee', async ({ visit }) => {
  const viewer = await visit('viewer', templates);
  await workbenchReady(viewer);
  for (const key of ['coastline', 'vr', 'ceramic']) await goToTemplate(viewer, key);
  await expect(goToTemplate(viewer, 'coffee')).rejects.toThrow('列表里没有模板 coffee');
});

test('309 AC16、209 AC2：无需审核时，保存和推送后访客看到的不变，「我的修改」里没有合并按钮，确认合并到主干后立即变', async ({
  visit
}) => {
  const item = publicTemplate();
  const editor = await desk('admin');
  await editor.client.mergeBranch(await editor.edit('要改的', { [item.key]: item }), '要改的');
  const admin = await visit('admin', templates);
  await workbenchReady(admin);
  await newBranch(admin, `改标题 ${item.key}`);
  const form = await openTemplate(admin, item.key);
  await fillTemplate(form, { name: '只推送还看不到' });
  await saveTemplate(form);
  expect((await catalog())[item.key].title).toBe(item.name);
  await push(admin);
  expect((await catalog())[item.key].title).toBe(item.name);
  // 分支已经推送、可以合并，这一页也不给合并按钮，只能从分支菜单合并
  await admin.goto('/admin/my-changes');
  await workbenchReady(admin);
  await expect(position(admin)).toContainText(`分支：改标题 ${item.key}`);
  await expect(admin.getByTestId('my-changes-suggestions')).toBeVisible();
  await expect(admin.getByRole('main').getByRole('button', { name: /合并/ })).toHaveCount(0);
  await mergeBranch(admin);
  await expect(admin.getByText('已合并到主干，本机已在这次合并上')).toBeVisible(landing);
  expect((await catalog())[item.key].title).toBe('只推送还看不到');
});

test('309 AC18：在历史页恢复到主干的某个版本，推送后访客看到的不变，合并后和那个版本一致', async ({ visit }) => {
  const [kept, removed, added] = [publicTemplate(), publicTemplate(), publicTemplate()];
  const author = await desk('admin');
  const title = `要恢复的 ${kept.key}`;
  await author.client.mergeBranch(await author.edit(title, { [kept.key]: kept, [removed.key]: removed }), title);
  const chosen = await catalog();
  // 之后的版本改一条、删一条、加一条
  const changes = { [kept.key]: { name: '改乱了' }, [removed.key]: null, [added.key]: added };
  await author.client.mergeBranch(await author.edit(`改乱了 ${kept.key}`, changes), `改乱了 ${kept.key}`);
  const latest = await catalog();
  expect(latest).not.toEqual(chosen);

  const admin = await visit('admin', '/admin/my-changes/history');
  await workbenchReady(admin);
  await admin
    .getByRole('main')
    .getByRole('button', { name: `合并：${title}` })
    .click();
  await admin.getByRole('button', { name: '恢复到此版本', exact: true }).click();
  const dialog = admin.getByRole('dialog', { name: '恢复到此版本' });
  await expect(dialog).toContainText('会撤销这个版本之后 1 个版本带来的改动');
  await dialog.getByRole('button', { name: '恢复', exact: true }).click();
  await expect(position(admin)).toContainText(`分支：恢复到 合并：${title}`, landing);
  await push(admin, 3);
  expect(await catalog()).toEqual(latest);

  await mergeBranch(admin);
  await expect(admin.getByText('已合并到主干，本机已在这次合并上')).toBeVisible(landing);
  // 更新日期跟着这次发布走，其余和那个版本一样
  const content = (shown: typeof chosen) =>
    Object.entries(shown).map(([key, item]) => [key, { ...item, updatedAt: null }]);
  expect(content(await catalog())).toEqual(content(chosen));
});

test('309 AC17：两个人改同一条的同一个字段，后合并的要选留哪一边', async ({ visit }) => {
  const item = publicTemplate();
  const [admin, colleague] = [await desk('admin'), await desk('editor')];
  await admin.client.mergeBranch(await admin.edit('共同起点', { [item.key]: item }), '共同起点');
  const mine = await colleague.edit('编辑者的标题', { [item.key]: { name: '编辑者的标题' } });
  const { pullId } = await colleague.client.submit(mine, `改标题 ${item.key}`);
  await admin.client.mergeBranch(await admin.edit('先进主干', { [item.key]: { name: '先进主干的标题' } }), '先进主干');

  const page = await visit('admin', `/admin/pull/${pullId}`);
  await workbenchReady(page);
  await page.getByRole('tab', { name: '改动' }).click();
  await page.getByRole('button', { name: /冲突/ }).first().click();
  const dialog = page.getByRole('dialog', { name: /冲突/ });
  await expect(dialog).toContainText('先进主干的标题');
  await expect(dialog).toContainText('编辑者的标题');
  await dialog
    .getByRole('radio', { name: /编辑者的标题|分支/ })
    .first()
    .check();
  await dialog.getByRole('button', { name: /重新生成|确认/ }).click();
  await expect(dialog).toHaveCount(0);
  await page.getByRole('tab', { name: '对话' }).click();
  await merge(page);
  expect((await catalog())[item.key].title).toBe('编辑者的标题');
});

test('209 AC12：别人写进模板和变更请求里的脚本只当文字显示', async ({ visit, requireReview }) => {
  await requireReview();
  const script = '<img src=x onerror="document.title=\'inside\'"><script>document.title="inside"</script>';
  const item = publicTemplate({ name: `<b>${script}</b>`, prompt: script });
  const editor = await desk('editor');
  const { pullId } = await editor.client.submit(
    await editor.edit(`脚本 ${item.key}`, { [item.key]: item }),
    `脚本 ${script}`,
    `${script}\n[点这里](javascript:document.title='inside')`
  );
  const admin = await visit('admin', `/admin/pull/${pullId}`);
  await workbenchReady(admin);
  await expect(admin.getByRole('heading', { name: `脚本 ${script}`, exact: true })).toBeVisible();
  await expect(admin.getByRole('main').getByRole('link', { name: '点这里' })).toHaveCount(0);
  await admin.getByRole('tab', { name: '改动' }).click();
  await expect(admin.getByRole('row', { name: /^提示词.*onerror/ })).toContainText(script);
  await expect(admin.locator('main img[src="x"]')).toHaveCount(0);
  await expect(admin).toHaveTitle('变更请求 · Aiao Media');
});

test('309 AC10：公开目录和主干不一致时，重新安装就对齐', async () => {
  const before = await catalog();
  await control('catalog/drift');
  const drifted = await catalog();
  expect([drifted['vr'], drifted['ceramic'].title]).toEqual([undefined, '被改过']);
  await control('workbench/enable');
  // 更新日期跟着这次重新发布走，其余和之前一样
  const content = (templates: typeof before) =>
    Object.entries(templates).map(([key, template]) => [key, { ...template, updatedAt: null }]);
  expect(content(await catalog())).toEqual(content(before));
});
