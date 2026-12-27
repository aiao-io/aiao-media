/**
 * MEDIA-US-310 在页面上看得到的部分：新建并公开连接、图片模型和音视频能力，密钥页，以及用户端什么时候选得到。
 *
 * 能力发布默认没有启用，别的用例要看没启用时的样子，所以只在这个文件里启用，跑完恢复主干再停用。
 * 真的调用供应商不在这里；用假的供应商生成一次在 apps/workbench/test/stack/capabilities.test.mjs。
 */
import type { BrowserContext, Locator, Page } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import type { Fields } from '../../workbench/src/editor-client.ts';
import {
  conditions,
  control,
  desk,
  expect,
  landing,
  mergeBranch,
  newBranch,
  position,
  push,
  site,
  test,
  workbenchReady
} from './workbench-fixture.mts';

let start: string;
test.beforeAll(async () => {
  start = (await (await desk('admin')).latest()).commitId;
  await control('capabilities/enable');
});
test.afterAll(async () => {
  const admin = await desk('admin');
  const trunk = await admin.trunk();
  if (trunk.at(-1)?.commitId !== start) {
    const branch = await admin.client.restore(trunk, start);
    await admin.client.mergeBranch(branch, branch.name);
  }
  await control('capabilities/disable');
});

/** 用户端此刻选得到的图片模型和音视频能力，写模型标识。 */
async function offered(): Promise<string[]> {
  const read = async (path: string) => {
    const response = await fetch(`${site.origin}${path}`);
    const body = await response.text();
    // 一个模型都没有时，接口照旧答「尚未启用」
    if (response.status === 503 && body.includes('平台模型尚未启用')) return {};
    expect(response.status, body).toBe(200);
    return JSON.parse(body) as { models?: { id: string }[]; capabilities?: { modelId: string }[] };
  };
  const { models = [] } = await read('/api/models');
  const { capabilities = [] } = await read('/api/media/capabilities');
  return [...models.map(({ id }) => id), ...capabilities.map(({ modelId }) => modelId)];
}

interface Item {
  readonly entity: 'ProviderConnection' | 'ImageModel';
  readonly id: string;
  readonly fields: Fields & { readonly name: string; readonly key: string };
}
function connection(fields: Fields = {}): Item {
  const key = `link-${randomUUID().slice(0, 8)}`;
  return { entity: 'ProviderConnection', id: randomUUID(), fields: { name: `连接 ${key}`, key, ...fields } };
}
function imageModel(connectionId: string, fields: Fields = {}): Item {
  const key = `model-${randomUUID().slice(0, 8)}`;
  return {
    entity: 'ImageModel',
    id: randomUUID(),
    fields: {
      name: `模型 ${key}`,
      key,
      connectionId,
      upstreamModel: 'upstream',
      protocol: 'openai',
      credits: 3,
      visibility: 'public',
      ...fields
    }
  };
}
/** 绕过界面，在一条新分支上加几条记录并推送。 */
async function pushed(title: string, items: readonly Item[]) {
  const admin = await desk('admin');
  const branch = admin.client.branch(title, await admin.latest());
  const records = new Map([...branch.records, ...items.map(({ id, fields }) => [id, fields] as const)]);
  await admin.client.push(branch, records, title, new Map(items.map(({ id, entity }) => [id, entity])));
  return { merge: () => admin.client.mergeBranch(branch, title) };
}

const card = (page: Page, { fields }: Item): Locator =>
  page
    .getByRole('list', { name: '供应商连接' })
    .getByRole('listitem')
    .filter({ has: page.getByRole('heading', { name: fields.name }) });
/** 在密钥页给一个连接填地址和密钥。要不要确认、结果怎样由调用的用例接着看。 */
async function fillCredential(
  target: Locator,
  action: '设置' | '更换',
  address: string,
  key: string
): Promise<Locator> {
  await target.getByRole('button', { name: new RegExp(`^${action}「`) }).click();
  const form = target.getByRole('form');
  await form.getByLabel('供应商地址').fill(address);
  await form.getByLabel('密钥', { exact: true }).fill(key);
  await form.getByRole('button', { name: '保存', exact: true }).click();
  return form;
}
async function saveCredential(page: Page, item: Item, address: string, key: string): Promise<void> {
  await fillCredential(card(page, item), '设置', address, key);
  await page.getByRole('alertdialog').getByRole('button', { name: '保存并生效' }).click();
  await expect(page.getByTestId('credentials-notice')).toHaveText(`「${item.fields.name}」的地址和密钥已保存。`);
}

const formField = (form: Locator, name: string): Locator => form.locator(`fieldset[data-field="${name}"]`).first();
/** 按字段名填实体表单：下拉框按选项名选，其余直接填。 */
async function fillForm(form: Locator, values: Readonly<Record<string, string>>): Promise<void> {
  for (const [name, value] of Object.entries(values)) {
    const choice = formField(form, name).getByRole('combobox');
    if (await choice.count()) {
      await choice.click();
      await form.page().getByRole('option', { name: value, exact: true }).click();
      await expect(choice).toContainText(value);
    } else {
      await formField(form, name).getByRole('textbox').fill(value);
      await formField(form, name).getByRole('textbox').blur();
    }
  }
}
/** 从侧边菜单打开一个实体的列表，点「新增」。 */
async function create(page: Page, entity: string): Promise<Locator> {
  await page
    .getByRole('complementary', { name: '主导航' })
    .getByRole('link', { name: new RegExp(`^${entity}`) })
    .click();
  await page.getByRole('button', { name: '+ 新增' }).click();
  return page.getByRole('dialog', { name: new RegExp(`${entity}$`) });
}
async function save(form: Locator): Promise<void> {
  await form.getByRole('button', { name: '保存', exact: true }).click();
  await expect(form).toHaveCount(0);
}
/** 在打开着的表单里切到一个页签，点列表的「新增」。 */
async function createIn(form: Locator, tab: string): Promise<Locator> {
  await form.getByRole('tab', { name: tab }).click();
  const forms = form.page().locator('rx-entity-detail');
  const before = await forms.count();
  await form.getByRole('button', { name: /新增/ }).click();
  await expect(forms).toHaveCount(before + 1);
  return forms.nth(before);
}

/** 这个浏览器在本站留下的全部内容里有没有 `text`：两种网页存储、IndexedDB 和 OPFS 里的文件。 */
async function stored(context: BrowserContext, text: string): Promise<boolean> {
  // 换成只有一段 JSON 的页面再查：后台页面开着时，数据库文件还占着
  const page = await context.newPage();
  await page.goto('/api/models');
  return page.evaluate(async wanted => {
    const decode = (bytes: AllowSharedBufferSource) => new TextDecoder('latin1').decode(bytes);
    /** SQLite 的页存成二进制块，要解成文字再查；其余的逐项查。 */
    const found = async (value: unknown): Promise<boolean> => {
      if (value instanceof Blob) return decode(await value.arrayBuffer()).includes(wanted);
      if (value instanceof ArrayBuffer || ArrayBuffer.isView(value)) return decode(value).includes(wanted);
      if (typeof value !== 'object' || value === null) return String(value).includes(wanted);
      for (const item of [...Object.keys(value), ...Object.values(value)]) if (await found(item)) return true;
      return false;
    };
    const wait = <T,>(request: IDBRequest<T>) =>
      new Promise<T>((done, fail) => {
        request.onsuccess = () => done(request.result);
        request.onerror = () => fail(request.error);
      });
    const files = async (folder: FileSystemDirectoryHandle): Promise<boolean> => {
      for await (const entry of folder.values()) {
        const hit =
          entry.kind === 'directory' ?
            await files(entry as FileSystemDirectoryHandle)
          : await found(await (entry as FileSystemFileHandle).getFile());
        if (hit) return true;
      }
      return false;
    };
    if ((await found({ ...localStorage })) || (await found({ ...sessionStorage }))) return true;
    for (const { name } of await indexedDB.databases()) {
      const database = await wait(indexedDB.open(name!));
      for (const store of database.objectStoreNames)
        if (await found(await wait(database.transaction(store).objectStore(store).getAll()))) return true;
      database.close();
    }
    return files(await navigator.storage.getDirectory());
  }, text);
}

test('310 AC2、AC11：公开之后先提示缺密钥，设好密钥用户端才选得到；浏览器和接口返回里都没有密钥', async ({
  device,
  visit
}) => {
  const [run, secret] = [randomUUID().slice(0, 8), `sk-${randomUUID()}`];
  const item = connection({ name: `中转站 ${run}`, key: `link-${run}` });
  const [model, speech] = [`model-${run}`, `speech-${run}`];
  const page = await visit('admin', '/admin/entities/media/ProviderConnection');
  const answers: Promise<string>[] = [];
  page.on('response', response => answers.push(response.text().catch(() => '')));
  await workbenchReady(page);
  await newBranch(page, `上线 ${run}`);

  const link = await create(page, '供应商连接');
  await fillForm(link, { name: item.fields.name, key: item.fields.key });
  // 图片模型直接在新连接里建，和连接一起存
  const image = await createIn(link, '图片模型');
  await fillForm(image, { name: `画图 ${run}`, key: model, protocol: 'Gemini' });
  await expect(formField(image, 'protocol')).toContainText('保存连接之后，再打开这个模型来加');
  await expect(image.getByRole('tab', { name: '画幅组合' })).toHaveCount(0);
  await fillForm(image, { protocol: 'OpenAI 兼容', imageEditing: '支持', visibility: '公开' });
  await fillForm(image, { upstreamModel: 'image-upstream', credits: '3' });
  await expect(image.getByRole('alert')).toHaveCount(0);
  await save(image);
  await save(link);
  const voice = await create(page, '音视频能力');
  await fillForm(voice, { name: `朗读 ${run}`, modelKey: speech, operation: '文字转语音', protocol: 'MiniMax' });
  await expect(formField(voice, 'connectionId')).toContainText('供应商连接');
  await fillForm(voice, {
    connectionId: item.fields.name,
    upstreamModel: 'speech-upstream',
    path: '/t2a_v2',
    credits: '1',
    maxBytes: '8388608',
    maxDurationMs: '120000',
    languages: 'zh-CN',
    speeds: '1',
    visibility: '公开'
  });
  const child = await createIn(voice, '音色');
  await fillForm(child, { name: '女声', voiceKey: 'female' });
  await save(child);
  await save(voice);

  const before = await offered();
  await push(page, 4);
  await mergeBranch(page);
  await expect(position(page)).toHaveAccessibleName('当前位置：主干', landing);
  expect(await offered()).toEqual(before);

  await page.goto('/admin/credentials');
  const target = card(page, item);
  await expect(target).toContainText('还没设置');
  await expect(target.getByRole('listitem')).toHaveText([`图片模型「画图 ${run}」`, `音视频能力「朗读 ${run}」`]);
  await saveCredential(page, item, 'https://relay.example.test/v1', secret);
  await expect(target).toContainText('已设置');
  await expect(target).toContainText(`${site.accounts.admin.email} 于 `);
  await expect(target.getByRole('listitem')).toHaveCount(0);
  expect((await offered()).sort()).toEqual([...before, model, speech].sort());
  const { models } = (await (await fetch(`${site.origin}/api/models`)).json()) as { models: { id: string }[] };
  expect(models.find(({ id }) => id === model)).toMatchObject({ supportsImageEditing: true });

  const visitor = await (await device()).newPage();
  await visitor.goto('/images');
  await visitor.locator('#selected-model').click();
  await expect(visitor.locator('.composer-choices')).toContainText(`画图 ${run}`);

  // 刷新之后页面重新读一遍，再查留下了什么
  await page.reload();
  await expect(card(page, item)).toContainText('已设置');
  expect(await page.content()).not.toContain(secret);
  const received = (await Promise.all(answers)).join('\n');
  expect(received).toContain(item.fields.key);
  for (const text of [secret, 'relay.example.test']) expect(received).not.toContain(text);
  const context = page.context();
  await page.close();
  // 连接的标识查得到，说明真的查到了本机库里
  expect(await stored(context, item.fields.key)).toBe(true);
  for (const text of [secret, 'relay.example.test']) expect(await stored(context, text)).toBe(false);
});

test('310 AC7：图片模型没选请求协议、官方预设里查不到时，变更请求列出问题，批准和合并都按不下去', async ({
  visit,
  requireReview
}) => {
  await requireReview();
  const item = connection();
  const wrong = [
    imageModel(item.id, { name: '没选协议的模型', protocol: null }),
    imageModel(item.id, { name: '预设里没有的模型', preset: 'official', upstreamModel: 'no-such-model' })
  ];
  const before = await offered();
  const { client } = await desk('editor');
  const base = await (await desk('editor')).latest();
  const branch = client.branch(`有问题 ${item.fields.key}`, base);
  const all = [item, ...wrong];
  await client.push(
    branch,
    new Map([...branch.records, ...all.map(({ id, fields }) => [id, fields] as const)]),
    branch.name,
    new Map(all.map(({ id, entity }) => [id, entity]))
  );
  const { pullId } = await client.submit(branch, branch.name);

  const merger = await visit('merger', `/admin/pull/${pullId}`);
  await workbenchReady(merger);
  const failed = conditions(merger).filter({ hasText: /^未满足：.*检查未通过/ });
  await expect(failed).toContainText('没选协议的模型 · 请求协议：');
  await expect(failed).toContainText('预设里没有的模型 · 上游型号：');
  await expect(merger.getByRole('button', { name: '批准当前合并预览' })).toBeDisabled();
  await expect(merger.getByRole('button', { name: '合并到主干', exact: true })).toBeDisabled();
  expect(await offered()).toEqual(before);
});

test('310 AC8：密钥带空格、地址不是 HTTPS、只改地址不给密钥，三种都当场报错，原来的照常能用', async ({ visit }) => {
  const item = connection();
  const model = imageModel(item.id);
  await (await pushed(`能用的 ${item.fields.key}`, [item, model])).merge();
  const page = await visit('admin', '/admin/credentials');
  await saveCredential(page, item, 'https://relay.example.test/v1', 'sk-working');
  expect(await offered()).toContain(model.fields.key);
  const saved = await card(page, item)
    .getByText(/ 设置$/)
    .innerText();

  const sent: string[] = [];
  page.on('request', request => {
    if (request.url().includes('media_console_set_credential')) sent.push(request.url());
  });
  for (const [address, key, label] of [
    ['https://relay.example.test/v1', 'sk-with space', '密钥'],
    ['http://relay.example.test/v1', 'sk-other', '供应商地址'],
    ['https://other.example.test/v1', '', '密钥']
  ] as const) {
    const form = await fillCredential(card(page, item), '更换', address, key);
    await expect(form.getByRole('alert')).toHaveCount(1);
    await expect(form.getByLabel(label, { exact: true })).toHaveAttribute('aria-invalid', 'true');
    await expect(page.getByRole('alertdialog')).toHaveCount(0);
    await form.getByRole('button', { name: '取消' }).click();
  }
  expect(sent).toEqual([]);
  await page.reload();
  await expect(card(page, item)).toContainText(saved);
  expect(await offered()).toContain(model.fields.key);
});

test('310 AC10：连接只在别人的分支上时密钥页不列出，合并到主干之后才能填', async ({ visit }) => {
  const item = connection();
  const branch = await pushed(`还没合并 ${item.fields.key}`, [item]);
  const page = await visit('admin', '/admin/credentials');
  await expect(page.getByRole('button', { name: '刷新', exact: true })).toBeVisible();
  await expect(card(page, item)).toHaveCount(0);
  await branch.merge();
  await page.getByRole('button', { name: '刷新', exact: true }).click();
  await expect(card(page, item).getByRole('button', { name: `设置「${item.fields.name}」的密钥` })).toBeVisible();
});

test('310 AC12、AC14：编辑者和合并者没有密钥页；启用之后旧的媒体平台页换成图片模型列表', async ({ visit }) => {
  for (const role of ['editor', 'merger'] as const) {
    const page = await visit(role, '/admin/entities/media/ImageModel');
    await workbenchReady(page);
    const menu = page.getByRole('complementary', { name: '主导航' });
    await expect(menu.getByRole('link', { name: /^图片模型/ })).toBeVisible();
    await expect(menu.getByRole('link', { name: '供应商密钥' })).toHaveCount(0);
    await page.goto('/admin/credentials');
    await expect(page.getByRole('heading', { name: '没有权限打开「供应商密钥」' }).first()).toBeVisible();
  }
  const admin = await visit('admin', '/admin/platforms');
  await expect(admin).toHaveURL(/\/admin\/entities\/media\/ImageModel$/);
  const menu = admin.getByRole('complementary', { name: '主导航' });
  await expect(menu.getByRole('link', { name: '供应商密钥' })).toBeVisible();
  await expect(menu.getByRole('link', { name: '媒体平台' })).toHaveCount(0);
});
