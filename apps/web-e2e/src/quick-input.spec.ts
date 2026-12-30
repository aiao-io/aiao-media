import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import { pngFixture, prompt } from './local-first.helpers';
import { platformAccount, setupPlatform, taskFixture } from './platform-fixture';
import { catalogBody, fixtureTemplates, routeTemplates } from './template-catalog.fixture.mts';

const quick = (page: Page) => page.getByRole('textbox', { name: '描述你想要的图片' });
const open = (page: Page) => page.getByRole('button', { name: '去创作', exact: true });
const editor = (page: Page) => page.getByRole('textbox', { name: '创意描述' });
const home = (page: Page) => page.getByRole('link', { name: 'Aiao Images 首页' }).click();
const saved = (page: Page) => expect(page.getByText('输入已保存到本机', { exact: true })).toBeVisible();
/** 记下每次询问，按 `accept` 回答。 */
function answers(page: Page) {
  const state = { accept: false, asked: [] as string[] };
  page.on('dialog', dialog => {
    state.asked.push(dialog.message());
    return state.accept ? dialog.accept() : dialog.dismiss();
  });
  return state;
}
/** 草稿没读出来以前只说明原因，不带过去；那一步由单元测试验，这里等读好再按。 */
const ready = (page: Page) => expect(page.locator('.workspace-status')).toContainText('创作自动保存在此设备');
const refused = (context: BrowserContext) =>
  taskFixture(context, () => {
    throw new Error('只带文字过去，不应生成');
  });
const cached = async (page: Page) => {
  await page.evaluate(async () => {
    await navigator.serviceWorker.ready;
  });
  await expect.poll(() => page.evaluate(() => Boolean(navigator.serviceWorker.controller))).toBe(true);
};

for (const [width, height] of [
  [1440, 900],
  [390, 844]
])
  for (const [state, shown] of [
    ['有模板', ''],
    ['没有模板', '现在没有上架的灵感。'],
    ['模板加载中', '正在加载灵感…'],
    ['读取失败', '灵感需要联网加载，请联网后再试。'],
    ['断网', '灵感需要联网加载，请联网后再试。']
  ])
    test(`${width}×${height}、没登录、${state}：快捷输入在第一屏，在搜索框上面，没有模型、积分和生成按钮`, async ({
      context,
      page
    }) => {
      await page.setViewportSize({ width, height });
      if (state === '有模板') await routeTemplates(context);
      if (state === '没有模板') await routeTemplates(context, route => route.fulfill({ json: catalogBody([]) }));
      if (state === '读取失败') await routeTemplates(context, route => route.fulfill({ status: 503, json: {} }));
      let release = () => undefined as void;
      if (state === '模板加载中') {
        const held = new Promise<void>(resolve => (release = resolve));
        await routeTemplates(context, async route => {
          await held;
          await route.fulfill({ json: catalogBody() });
        });
      }
      await page.goto('/');
      if (state === '断网') {
        await cached(page);
        await context.setOffline(true);
        await page.goto('/');
      }
      if (shown) await expect(page.getByText(shown, { exact: true })).toBeVisible();
      else await expect(page.locator('.feed-card')).toHaveCount(fixtureTemplates.length);
      await expect(quick(page)).toBeInViewport({ ratio: 1 });
      await expect(open(page)).toBeInViewport({ ratio: 1 });
      const main = page.locator('main');
      await expect(main.locator('app-composer, .generate-button, #selected-model, #image-parameters')).toHaveCount(0);
      await expect(main.getByText(/积分/)).toHaveCount(0);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      await page.screenshot({ path: test.info().outputPath('home.png') });
      if (state === '有模板') {
        expect(await page.locator('.feed-column').count()).toBeGreaterThanOrEqual(2);
        const input = (await page.locator('app-quick-input').boundingBox())!;
        const search = (await page.locator('.feed-toolbar').boundingBox())!;
        expect(input.y + input.height).toBeLessThanOrEqual(search.y);
        await page.mouse.wheel(0, 700);
        await expect(quick(page)).not.toBeInViewport();
      }
      // 哪种情况下都能用
      await page.evaluate(() => scrollTo(0, 0));
      await ready(page);
      await quick(page).fill('雨后的山谷');
      await quick(page).press('Enter');
      await expect(page).toHaveURL(/\/images$/);
      await expect(editor(page)).toHaveText('雨后的山谷');
      release();
    });

test('按回车、点按钮、连按两次 Ctrl/⌘ + 回车都只打开创作页；换行都在，光标在末尾，画幅不变', async ({
  context,
  page
}) => {
  await setupPlatform(context);
  const relay = await refused(context);
  const dialogs = answers(page);
  dialogs.accept = true;
  await platformAccount(page);
  await page.getByRole('link', { name: '生成图片', exact: true }).click();
  const summary = page.locator('#image-parameters');
  await summary.click();
  await page.getByRole('button', { name: '3:2', exact: true }).click();
  await page.keyboard.press('Escape');
  await expect(summary).toContainText('3:2');

  await home(page);
  await quick(page).click();
  // 和粘贴一样一次放进两段
  await page.keyboard.insertText('雨后的山谷\n雾气弥漫');
  // 按住回车不放，到了创作页还在重复
  await page.keyboard.down('Enter');
  await expect(editor(page)).toBeFocused();
  await page.keyboard.down('Enter');
  await page.keyboard.down('Enter');
  await page.keyboard.up('Enter');
  await expect(editor(page).locator('p')).toHaveText(['雨后的山谷', '雾气弥漫']);
  await page.keyboard.type('，清晨');
  await expect(editor(page).locator('p')).toHaveText(['雨后的山谷', '雾气弥漫，清晨']);
  await expect(summary).toContainText('3:2');
  await saved(page);

  await home(page);
  await expect(quick(page)).toHaveValue('');
  await quick(page).press('Enter');
  await expect(editor(page).locator('p')).toHaveText(['雨后的山谷', '雾气弥漫，清晨']);
  expect(dialogs.asked).toEqual([]);

  // 创作页清空以后不用先问。两次按键离得很近，机器忙的时候第二次很晚才处理，所以按下的时间固定住
  await editor(page).fill('');
  await saved(page);
  await home(page);
  await quick(page).fill('一只猫');
  await page.evaluate(() => {
    const at = performance.now();
    Object.defineProperty(Event.prototype, 'timeStamp', { configurable: true, get: () => at });
  });
  await page.keyboard.press('ControlOrMeta+Enter');
  await expect(editor(page)).toBeFocused();
  await expect(page.getByRole('button', { name: '✧ 生成图片' })).toBeEnabled();
  await page.keyboard.press('ControlOrMeta+Enter');
  await expect(editor(page)).toHaveText('一只猫');

  await editor(page).fill('');
  await saved(page);
  await home(page);
  await quick(page).fill('长'.repeat(2500));
  await open(page).click();
  await expect(page.getByTestId('prompt-count')).toHaveText('2500 / 2000');
  await expect(page.getByText('最终文本超过 2000 字，输入已保留')).toBeVisible();
  expect(dialogs.asked).toEqual([]);
  // 给迟到的提交留出时间
  await page.waitForTimeout(1200);
  expect(relay.calls).toBe(0);
  expect(relay.account).toMatchObject({ balance: 1000, reserved: 0 });
});

test('创作页有改过的文字先问；生成并保存过的不问，删掉作品后照常先问', async ({ context, page }) => {
  await setupPlatform(context);
  const png = await pngFixture();
  const relay = await taskFixture(context, () => ({ json: { data: [{ b64_json: png.toString('base64') }] } }));
  const dialogs = answers(page);
  await platformAccount(page);
  await prompt(page, '写到一半的草稿');
  await home(page);
  await quick(page).fill('雨后的山谷');
  await quick(page).press('Enter');
  await expect.poll(() => dialogs.asked).toEqual(['用首页写的文字替换创作页的输入？改过的内容不会保留。']);
  await expect(page).toHaveURL(/\/$/);
  await expect(quick(page)).toHaveValue('雨后的山谷');
  dialogs.accept = true;
  await quick(page).press('Enter');
  await expect(editor(page)).toHaveText('雨后的山谷');
  expect(dialogs.asked).toHaveLength(2);

  await page.getByRole('button', { name: '✧ 生成图片' }).click();
  await expect(page.getByText('已保存到本机', { exact: true })).toBeVisible();
  // 刷新以后也一样：看的是作品里还有没有
  await page.reload();
  await ready(page);
  await expect(editor(page)).toHaveText('雨后的山谷');
  await expect(page.getByAltText('本机生成作品')).toBeVisible();
  await home(page);
  await quick(page).fill('一只猫');
  await quick(page).press('Enter');
  await expect(editor(page)).toHaveText('一只猫');
  expect(dialogs.asked).toHaveLength(2);

  await editor(page).fill('雨后的山谷');
  await saved(page);
  await page.goto('/library');
  await page.getByRole('button', { name: '删除本机图片' }).click();
  await expect(page.locator('.library-card')).toHaveCount(0);
  await home(page);
  dialogs.asked.length = 0;
  dialogs.accept = false;
  await quick(page).fill('一只猫');
  await quick(page).press('Enter');
  await expect.poll(() => dialogs.asked).toHaveLength(1);
  await expect(quick(page)).toHaveValue('一只猫');
  expect(relay.calls).toBe(1);
});

test('两个标签页的草稿有冲突时先不带过去，说明原因；选好以后再按就能带过去', async ({ context, page }) => {
  await setupPlatform(context);
  const dialogs = answers(page);
  dialogs.accept = true;
  await platformAccount(page);
  await prompt(page, '初始草稿');
  const other = await context.newPage();
  await other.goto('/images');
  await expect(editor(other)).toHaveText('初始草稿');
  // 占住本机工作区，让两边都来不及存
  await page.evaluate(() => {
    const id = localStorage.getItem('aiao-local-profile-v1');
    return new Promise<void>(locked => {
      void navigator.locks.request(`aiao-media-account-${id}`, () => {
        locked();
        return new Promise<void>(resolve =>
          document.addEventListener('release-draft-lock', () => resolve(), { once: true })
        );
      });
    });
  });
  await editor(page).fill('标签一的草稿');
  await editor(other).fill('标签二的草稿');
  await page.evaluate(() => document.dispatchEvent(new Event('release-draft-lock')));
  const conflicts = async () => [
    await page.locator('.conflict-actions').count(),
    await other.locator('.conflict-actions').count()
  ];
  await expect.poll(async () => (await conflicts()).reduce((sum, count) => sum + count)).toBe(1);
  const [here] = await conflicts();
  const target = here ? page : other;
  const own = here ? '标签一的草稿' : '标签二的草稿';
  const asked = here ? dialogs : answers(target);
  asked.accept = true;
  await home(target);
  await quick(target).fill('雨后的山谷');
  await quick(target).press('Enter');
  await expect(target.getByText('另一个标签页也改了草稿，请先到创作页选择保留哪一份。')).toBeVisible();
  await expect(quick(target)).toHaveValue('雨后的山谷');
  expect(asked.asked).toEqual([]);
  await target.getByRole('link', { name: '生成图片', exact: true }).click();
  await expect(editor(target)).toHaveText(own);
  await target.getByRole('button', { name: '保留本页输入', exact: true }).click();
  await expect(target.locator('.conflict-actions')).toHaveCount(0);
  await home(target);
  await expect(quick(target)).toHaveValue('雨后的山谷');
  await quick(target).press('Enter');
  await expect(editor(target)).toHaveText('雨后的山谷');
});

test.describe('编辑器加载失败', () => {
  // 后台缓存装好以后会直接给出编辑器，拦不住
  test.use({ serviceWorkers: 'block' });
  test('带过去的文字已经在草稿里，编辑器好了接着用', async ({ context, page }) => {
    await setupPlatform(context);
    await page.route('**/prompt-runtime/editor.js', route => route.abort('failed'));
    await page.goto('/');
    await ready(page);
    await quick(page).fill('雨后的山谷');
    await quick(page).press('Enter');
    await expect(page.getByRole('button', { name: '重试输入编辑器' })).toBeVisible();
    await expect(page.locator('app-prompt-input pre')).toHaveText('雨后的山谷');
    await saved(page);
    await page.unroute('**/prompt-runtime/editor.js');
    await page.reload();
    await expect(editor(page)).toHaveText('雨后的山谷');
  });
});

test('还没带走的文字：去别的页面、套用模板和登录以后都还在，退出登录和刷新后是空的', async ({ context, page }) => {
  await setupPlatform(context, { signedIn: false });
  await page.goto('/');
  await ready(page);
  await quick(page).fill('雨后的山谷');
  await page.getByRole('link', { name: '我的图片', exact: true }).first().click();
  await expect(page).toHaveURL(/\/library$/);
  await home(page);
  await expect(quick(page)).toHaveValue('雨后的山谷');
  await page.getByRole('button', { name: `查看${fixtureTemplates[1].title}`, exact: true }).click();
  await page.getByRole('button', { name: '用这个灵感创作', exact: true }).click();
  await expect(page.locator('.template-chip')).toContainText(fixtureTemplates[1].title);
  await home(page);
  await expect(quick(page)).toHaveValue('雨后的山谷');

  const dialog = page.getByRole('dialog', { name: '我的账号' });
  await page.getByRole('button', { name: '登录账号', exact: true }).click();
  await dialog.getByLabel('邮箱', { exact: true }).fill('creator@example.test');
  await dialog.getByLabel('密码', { exact: true }).fill('generation-fixture-password');
  await dialog.getByRole('button', { name: '登录', exact: true }).click();
  await expect(page.getByRole('heading', { name: '已登录', exact: true })).toBeVisible();
  await expect(quick(page)).toHaveValue('雨后的山谷');
  await dialog.getByRole('button', { name: '退出账号', exact: true }).click();
  await expect(quick(page)).toHaveValue('');

  await page.getByRole('button', { name: '关闭账号窗口' }).click();
  await quick(page).fill('刷新前写的');
  await page.reload();
  await expect(quick(page)).toHaveValue('');
});

test('输入法组字时按回车只选字，选完再按一次才打开创作页，不多出空行', async ({ context, page }) => {
  await setupPlatform(context);
  await page.goto('/');
  await ready(page);
  await quick(page).click();
  const session = await context.newCDPSession(page);
  await session.send('Input.imeSetComposition', { text: 'shangu', selectionStart: 6, selectionEnd: 6 });
  await expect(quick(page)).toHaveValue('shangu');
  // 选字的那次回车，浏览器标成输入法处理过的按键
  await session.send('Input.dispatchKeyEvent', {
    type: 'rawKeyDown',
    key: 'Enter',
    code: 'Enter',
    windowsVirtualKeyCode: 229
  });
  await expect(page).toHaveURL(/\/$/);
  await session.send('Input.insertText', { text: '山谷' });
  await expect(quick(page)).toHaveValue('山谷');
  await page.keyboard.press('Enter');
  await expect(editor(page).locator('p')).toHaveText(['山谷']);
});
