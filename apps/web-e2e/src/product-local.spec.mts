import AxeBuilder from '@axe-core/playwright';
import { expect, test, type APIRequestContext, type BrowserContext, type Page, type WebSocket } from '@playwright/test';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { capabilityApiUrl, localEnvironment } from '../../../scripts/supabase/supabase-local.mjs';
import { clearPlatformConfiguration } from './capability-fixture.mts';
import { importBackup, key, pngFixture, verifyImageDownload } from './local-first.helpers';
import { productGenerationFixture } from './product-generation.fixture.mts';
import { seedRemoteImagePreviews } from './remote-image-preview.fixture.mts';
import { storageObjectFixture } from './storage-object.fixture.mts';

let admin: SupabaseClient;
let serviceUrl: string;
let anonKey: string;
const ids = new Set<string>();
const storageFixtures = new Set<Awaited<ReturnType<typeof storageObjectFixture>>>();
test.beforeAll(async () => {
  const fixture = process.env['AIAO_FIXTURE_SUPABASE'];
  if (
    (['catalog-preview', 'admin-boundary'].includes(test.info().project.name) || fixture) &&
    fixture !== capabilityApiUrl()
  )
    throw new Error('隔离场景需要本地测试库。');
  const local =
    fixture ?
      {
        url: fixture,
        env: { SERVICE_ROLE_KEY: process.env['AIAO_FIXTURE_SERVICE']!, ANON_KEY: process.env['AIAO_FIXTURE_ANON']! }
      }
    : await localEnvironment();
  serviceUrl = local.url;
  anonKey = local.env['ANON_KEY'];
  admin = createClient(local.url, local.env['SERVICE_ROLE_KEY'], {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false }
  });
});
test.afterEach(async () => {
  for (const fixture of storageFixtures) await fixture.close();
  storageFixtures.clear();
  for (const id of ids) {
    const audit = await admin.from('media_admin_audit').delete().eq('actor_id', id);
    expect(audit.error).toBeNull();
    const files = await admin.from('media_file_records').delete().eq('createdBy', id);
    expect(files.error).toBeNull();
    const result = await admin.auth.admin.deleteUser(id);
    expect(result.error).toBeNull();
  }
  ids.clear();
});
async function account(prefix = 'media-product') {
  const credentials = {
    email: `${prefix}-${randomUUID()}@example.test`,
    password: randomBytes(24).toString('hex')
  };
  const result = await admin.auth.admin.createUser({ ...credentials, email_confirm: true });
  if (result.error) throw result.error;
  ids.add(result.data.user.id);
  return { ...credentials, id: result.data.user.id };
}
async function signIn(page: Page, user: { email: string; password: string }) {
  await page.getByRole('button', { name: '登录账号', exact: true }).click();
  await page.getByLabel('邮箱', { exact: true }).fill(user.email);
  await page.getByLabel('密码', { exact: true }).fill(user.password);
  const [authenticated] = await Promise.all([
    page.waitForResponse(
      response => response.request().method() === 'POST' && new URL(response.url()).pathname === '/auth/v1/token'
    ),
    page.getByRole('button', { name: '登录', exact: true }).click()
  ]);
  expect(authenticated.ok()).toBe(true);
  const session = (await authenticated.json()) as { access_token: string };
  const verified = await admin.auth.getUser(session.access_token);
  expect(verified.error).toBeNull();
  expect(verified.data.user?.email).toBe(user.email);
  await expect(page.getByRole('heading', { name: '已登录', exact: true })).toBeVisible();
}
async function synchronizePage(page: Page) {
  const verified = page.waitForResponse(response => new URL(response.url()).pathname === '/auth/v1/user');
  const button = page.getByRole('button', { name: '立即同步', exact: true });
  await button.click();
  await verified;
  await expect(button).toBeEnabled({ timeout: 25000 });
  await expect(page.getByLabel('工作区同步').getByText('同步已确认', { exact: false })).toBeVisible({ timeout: 25000 });
}
async function deleteRemoteDraft(page: Page, ownerId: string) {
  const workspace = (await admin.from('media_workspaces').select('id').eq('owner_id', ownerId).single()).data!;
  const button = page.getByRole('button', { name: '删除同步端草稿', exact: true });
  page.once('dialog', dialog => dialog.accept());
  await button.click();
  await expect
    .poll(
      async () =>
        (
          await admin
            .from('media_sync_records')
            .select('deleted')
            .eq('workspaceId', workspace.id)
            .eq('kind', 'draft')
            .single()
        ).data?.deleted
    )
    .toBe(true);
  await expect(page.getByRole('button', { name: '立即同步', exact: true })).toBeEnabled();
  await expect(page.getByLabel('工作区同步').getByText('同步已确认', { exact: false })).toBeVisible();
  await expect(button).toBeDisabled();
}
test('真实登录不绑定，取消首次同步确认不上传或改变本机副本', async ({ page }) => {
  const user = await account();
  await page.goto('/images');
  await page.locator('[contenteditable=true]').fill('本机未绑定的草稿');
  await expect(page.getByText('输入已保存到本机', { exact: true })).toBeVisible();
  const profile = await page.evaluate(() => localStorage.getItem('aiao-local-profile-v1'));
  await signIn(page, user);
  expect((await admin.from('media_workspaces').select('id').eq('owner_id', user.id)).data).toEqual([]);
  await page.getByRole('button', { name: '启用同步', exact: true }).click();
  await expect(page.getByRole('button', { name: '确认并启用同步' })).toBeVisible();
  await page.getByRole('button', { name: '取消同步确认' }).click();
  expect((await admin.from('media_workspaces').select('id').eq('owner_id', user.id)).data).toEqual([]);
  expect(await page.evaluate(() => localStorage.getItem('aiao-local-profile-v1'))).toBe(profile);
  await page.getByRole('button', { name: '关闭账号窗口' }).click();
  await expect(page.locator('[contenteditable=true]')).toContainText('本机未绑定的草稿');
});

test('有效会话在同步预览期间恢复焦点，确认范围仍保留且不会自动绑定', async ({ page }) => {
  const user = await account();
  await page.goto('/images');
  await editDraft(page, '焦点恢复前的本机草稿');
  await signIn(page, user);
  let releasePreview!: () => void;
  let previewStarted!: () => void;
  const blocked = new Promise<void>(resolve => {
    releasePreview = resolve;
  });
  const started = new Promise<void>(resolve => {
    previewStarted = resolve;
  });
  const pattern = '**/rest/v1/media_workspaces?**';
  await page.route(pattern, async route => {
    if (new URL(route.request().url()).searchParams.get('select') === 'id,owner_id,request_id') {
      previewStarted();
      await blocked;
    }
    await route.continue();
  });
  try {
    await page.getByRole('button', { name: '启用同步', exact: true }).click();
    await started;
    const reverified = page.waitForResponse(response => new URL(response.url()).pathname === '/auth/v1/user');
    await page.evaluate(() => window.dispatchEvent(new Event('visibilitychange')));
    await reverified;
    releasePreview();
    await expect(page.getByRole('button', { name: '确认并启用同步' })).toBeVisible();
    expect((await admin.from('media_workspaces').select('id').eq('owner_id', user.id)).data).toEqual([]);
    await page.getByRole('button', { name: '取消同步确认' }).click();
    expect((await admin.from('media_workspaces').select('id').eq('owner_id', user.id)).data).toEqual([]);
  } finally {
    releasePreview();
    await page.unroute(pattern);
  }
});

test('两台独立设备通过原生 AiaoRx 同步草稿，登录/退出与 A→B→A 保留独立副本', async ({ page, browser, baseURL }) => {
  const user = await account(),
    other = await account();
  await page.goto('/images');
  await page.locator('[contenteditable=true]').fill('设备 A 的输入');
  await expect(page.getByText('输入已保存到本机', { exact: true })).toBeVisible();
  await signIn(page, user);
  await page.getByRole('button', { name: '启用同步', exact: true }).click();
  await page.getByRole('button', { name: '确认并启用同步' }).click();
  await expect(page.getByLabel('工作区同步').getByText('同步已确认', { exact: false })).toBeVisible({ timeout: 25000 });
  const aProfile = await page.evaluate(() => localStorage.getItem('aiao-local-profile-v1'));
  const workspace = (await admin.from('media_workspaces').select('id').eq('owner_id', user.id).single()).data!;
  await expect
    .poll(
      async () =>
        (await admin.from('media_sync_records').select('payload').eq('workspaceId', workspace.id).eq('kind', 'draft'))
          .data?.[0]?.payload
    )
    .toContain('设备 A 的输入');
  const context = await browser.newContext({ baseURL });
  try {
    const second = await context.newPage();
    await second.goto('/images');
    await second.locator('[contenteditable=true]').fill('未绑定设备 B 原始输入');
    await expect(second.getByText('输入已保存到本机', { exact: true })).toBeVisible();
    const unbound = await second.evaluate(() => localStorage.getItem('aiao-local-profile-v1'));
    await signIn(second, user);
    await second.getByRole('button', { name: '启用同步', exact: true }).click();
    await expect(second.getByText('此账号已有同步工作区', { exact: false })).toBeVisible();
    await second.getByRole('button', { name: '确认并启用同步' }).click();
    await expect(second.getByLabel('工作区同步').getByText('同步已确认', { exact: false })).toBeVisible({
      timeout: 25000
    });
    expect(await second.evaluate(() => localStorage.getItem('aiao-local-profile-v1'))).not.toBe(unbound);
    await second.getByRole('button', { name: '关闭账号窗口' }).click();
    await expect(second.locator('[contenteditable=true]')).toContainText('设备 A 的输入');
    await second.locator('[contenteditable=true]').click();
    await second.locator('[contenteditable=true]').press('ControlOrMeta+A');
    await second.locator('[contenteditable=true]').pressSequentially('设备 B 的新修订');
    await expect(second.getByTestId('prompt-count')).toContainText('9');
    await expect(second.getByText('输入已保存到本机', { exact: true })).toBeVisible();
    await second.getByRole('button', { name: '我的账号', exact: true }).click();
    await synchronizePage(second);
    await expect
      .poll(
        async () =>
          (
            await admin
              .from('media_sync_records')
              .select('payload')
              .eq('workspaceId', workspace.id)
              .eq('kind', 'draft')
              .single()
          ).data?.payload
      )
      .toContain('设备 B 的新修订');
    await synchronizePage(page);
    await page.getByRole('button', { name: '关闭账号窗口' }).click();
    await expect(page.locator('[contenteditable=true]')).toContainText('设备 B 的新修订');
  } finally {
    await context.close();
  }
  await page.getByRole('button', { name: '我的账号', exact: true }).click();
  await page.getByRole('button', { name: '退出账号', exact: true }).click();
  await page.getByRole('button', { name: '关闭账号窗口' }).click();
  await expect(page.locator('[contenteditable=true]')).toContainText('设备 B 的新修订');
  await signIn(page, other);
  await page.getByRole('button', { name: '关闭账号窗口' }).click();
  await expect(page.locator('[contenteditable=true]')).toBeEmpty();
  expect(await page.evaluate(() => localStorage.getItem('aiao-local-profile-v1'))).not.toBe(aProfile);
  await page.getByRole('button', { name: '我的账号', exact: true }).click();
  await page.getByRole('button', { name: '退出账号', exact: true }).click();
  await page.getByRole('button', { name: '关闭账号窗口' }).click();
  await signIn(page, user);
  await page.getByRole('button', { name: '关闭账号窗口' }).click();
  await expect(page.locator('[contenteditable=true]')).toContainText('设备 B 的新修订');
  expect(await page.evaluate(() => localStorage.getItem('aiao-local-profile-v1'))).toBe(aProfile);
});

test('主站不公开后台入口，后台路径不回落到主站页面', async ({ page }) => {
  await page.goto('/');
  await expect(page.getByText('后台已迁移', { exact: true })).toHaveCount(0);
  await expect(page.getByRole('link', { name: /独立后台|业务管理后台/ })).toHaveCount(0);

  for (const pathname of ['/admin', '/admin/']) {
    const response = await page.request.get(pathname);
    expect(response.status()).toBe(200);
    await expect(page.goto(pathname)).resolves.toBeTruthy();
    await expect(page.getByRole('heading', { name: '后台管理', exact: true })).toBeVisible();
    await expect(page.getByRole('heading', { name: '管理员登录', exact: true })).toBeVisible();
    await expect(page.getByRole('navigation', { name: '主导航', exact: true })).toHaveCount(0);
  }
});

async function editDraft(page: Page, text: string) {
  const editor = page.locator('[contenteditable=true]');
  await editor.click();
  await editor.press('ControlOrMeta+A');
  await editor.pressSequentially(text);
  const preview = page.getByLabel('最终提示词预览', { exact: true });
  if (!(await preview.isVisible())) await page.getByRole('button', { name: '预览最终提示词', exact: true }).click();
  await expect(preview).toHaveText(text);
  await expect(page.getByTestId('prompt-count')).toHaveText(`${text.length} / 2000`);
  await expect(page.getByText('输入已保存到本机', { exact: true })).toBeVisible();
}
async function enableReplica(page: Page, user: { email: string; password: string }) {
  await signIn(page, user);
  await page.getByRole('button', { name: '启用同步', exact: true }).click();
  await page.getByRole('button', { name: '确认并启用同步' }).click();
  await expect(page.getByLabel('工作区同步').getByText('同步已确认', { exact: false })).toBeVisible({ timeout: 25000 });
  await expect(page.getByRole('button', { name: '立即同步', exact: true })).toBeEnabled();
}

test('同步管理：配额回执无效或服务不可用时清除旧数字，重试恢复实际统计', async ({ page }) => {
  const user = await account();
  await page.goto('/images');
  await enableReplica(page, user);
  const sync = page.getByLabel('工作区同步');
  const check = sync.getByRole('button', { name: '检查远端配额' });
  const quota = sync.getByText(/远端当前记录 .*正文/);
  const failed = sync.getByText(/平台同步配额暂不可读/);
  const pattern = '**/rest/v1/rpc/media_sync_status';
  for (const status of [200, 503]) {
    await check.click();
    await expect(quota).toBeVisible();
    await expect(failed).toHaveCount(0);
    await page.route(pattern, route => route.fulfill({ status, json: { records: null } }), { times: 1 });
    await check.click();
    await expect(failed).toBeVisible();
    await expect(quota).toHaveCount(0);
    await expect(sync).not.toContainText(/NaN|undefined/);
  }
  await check.click();
  await expect(quota).toBeVisible();
  await expect(failed).toHaveCount(0);
});

test('同步管理：导出、配额与逻辑删除保留本机草稿、历史和停止状态', async ({ page }) => {
  const user = await account();
  const storageWrites: string[] = [];
  page.on('request', request => {
    if (new URL(request.url()).pathname.startsWith('/storage/v1/') && request.method() !== 'GET')
      storageWrites.push(request.method());
  });
  const text = '仅同步元数据的本机草稿';
  await page.goto('/images');
  await editDraft(page, text);
  await enableReplica(page, user);
  await page.getByRole('button', { name: '检查远端配额' }).click();
  await expect(page.getByText(/远端当前记录.*有效 [1-9]/)).toBeVisible();
  const download = page.waitForEvent('download');
  await page.getByRole('button', { name: '导出远端元数据' }).click();
  const file = await download;
  expect(file.suggestedFilename()).toBe('aiao-sync-metadata.json');
  const json = JSON.parse(await readFile((await file.path())!, 'utf8')) as {
    format: string;
    records: { id: string; kind: string; payload: string; revision: number }[];
  };
  expect(json.format).toBe('aiao-sync-metadata');
  const draft = json.records.find(record => record.kind === 'draft')!;
  expect(draft.payload).toContain(text);
  expect(JSON.stringify(json)).not.toMatch(/access_token|refresh_token|data:image/);
  const history = () => admin.from('rx_change').select('id').eq('entityId', draft.id).order('id').throwOnError();
  const before = (await history()).data!;
  expect(before.length).toBeGreaterThan(0);

  page.once('dialog', dialog => dialog.accept());
  await page.getByRole('button', { name: '删除远端当前元数据' }).click();
  await expect(page.getByText(/远端当前记录已标记删除/)).toBeVisible();
  const record = await admin.from('media_sync_records').select().eq('id', draft.id).single().throwOnError();
  expect(record.data).toMatchObject({ deleted: true, revision: draft.revision + 1, payload: draft.payload });
  const after = (await history()).data!;
  expect(after.slice(0, -1)).toEqual(before);
  await page.reload();
  await expect(page.locator('[contenteditable=true]')).toContainText(text);
  await page.getByRole('button', { name: '我的账号', exact: true }).click();
  await expect(page.getByLabel('工作区同步').getByRole('button', { name: '立即同步' })).toBeVisible();
  expect(
    await page.evaluate(() =>
      Object.keys(localStorage).some(
        key => key.startsWith('aiao-media-sync-paused-v1:') && localStorage.getItem(key) === '1'
      )
    )
  ).toBe(true);
  await page.getByRole('button', { name: '检查远端配额' }).click();
  await expect(page.getByText(/远端当前记录.*有效 0/)).toBeVisible();
  expect(storageWrites).toEqual([]);
});

function deferredSignal() {
  let resolve!: () => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<void>((onResolve, onReject) => {
    resolve = onResolve;
    reject = onReject;
  });
  return { promise, resolve, reject };
}

for (const operation of ['导出远端元数据', '重新扫描远程记录']) {
  test(`同步管理：${operation}在途时切换账号，旧响应不进入新工作区`, async ({ page }) => {
    const first = await account();
    const second = await account();
    await page.goto('/images');
    await editDraft(page, 'A 的同步管理草稿');
    await enableReplica(page, first);
    const downloads: string[] = [];
    page.on('download', download => downloads.push(download.suggestedFilename()));
    const arrived = deferredSignal();
    const release = deferredSignal();
    const finished = deferredSignal();
    const rescan = operation === '重新扫描远程记录';
    const pattern = rescan ? '**/rest/v1/rx_change?**' : '**/rest/v1/rpc/media_export_sync';
    await page.route(pattern, async route => {
      if (rescan && new URL(route.request().url()).searchParams.get('id') !== 'gt.0') return route.continue();
      try {
        const response = await route.fetch();
        expect(response.ok()).toBe(true);
        if (rescan) expect((await response.json()).length).toBeGreaterThan(0);
        else expect(await response.text()).toContain('A 的同步管理草稿');
        arrived.resolve();
        await release.promise;
        await route.fulfill({ response });
      } catch (error) {
        arrived.reject(error);
        throw error;
      } finally {
        finished.resolve();
      }
    });
    try {
      if (rescan) page.once('dialog', dialog => dialog.accept());
      await page.getByRole('button', { name: operation }).click();
      await arrived.promise;
      if (rescan) await page.getByRole('button', { name: '停止同步', exact: true }).click();
      await page.getByRole('button', { name: '退出账号', exact: true }).click();
      await page.getByRole('button', { name: '关闭账号窗口' }).click();
      await signIn(page, second);
    } finally {
      release.resolve();
    }
    await finished.promise;
    await expect(page.getByRole('button', { name: '启用同步', exact: true })).toBeEnabled();
    await page.getByRole('button', { name: '检查远端配额' }).click();
    await expect(page.getByText(/远端当前记录 0\//)).toBeVisible();
    expect(downloads).toEqual([]);
    await page.getByRole('button', { name: '关闭账号窗口' }).click();
    await expect(page.locator('[contenteditable=true]')).toBeEmpty();
  });
}

test('离线多次编辑与重开可推送，修改冲突和删除冲突保留双方，明确采用删除后不复活', async ({
  page,
  browser,
  baseURL
}) => {
  const user = await account();
  const context = await browser.newContext({ baseURL });
  try {
    await page.goto('/images');
    await editDraft(page, '初始草稿');
    await enableReplica(page, user);
    const second = await context.newPage();
    await second.goto('/images');
    await enableReplica(second, user);
    await second.getByRole('button', { name: '关闭账号窗口' }).click();
    await expect(second.locator('[contenteditable=true]')).toContainText('初始草稿');
    await context.setOffline(true);
    await editDraft(second, '离线第一版');
    await editDraft(second, '离线第二版');
    await second.getByRole('button', { name: '我的账号', exact: true }).click();
    await expect(second.getByLabel('工作区同步').locator('p.sync-state')).toContainText('有待同步改动', {
      timeout: 25000
    });
    await context.setOffline(false);
    await second.reload();
    await expect(second.locator('[contenteditable=true]')).toContainText('离线第二版');
    await second.getByRole('button', { name: '我的账号', exact: true }).click();
    await expect(second.getByLabel('工作区同步').getByText('同步已确认', { exact: false })).toBeVisible({
      timeout: 25000
    });
    await synchronizePage(page);
    await page.getByRole('button', { name: '关闭账号窗口' }).click();
    await expect(page.locator('[contenteditable=true]')).toContainText('离线第二版');
    await second.getByRole('button', { name: '关闭账号窗口' }).click();
    await context.setOffline(true);
    await editDraft(second, 'B未上传的并发稿');
    await editDraft(page, 'A已经上传的并发稿');
    await page.getByRole('button', { name: '我的账号', exact: true }).click();
    await synchronizePage(page);
    await context.setOffline(false);
    await second.getByRole('button', { name: '我的账号', exact: true }).click();
    await second.getByRole('button', { name: '立即同步', exact: true }).click();
    await expect(second.getByRole('heading', { name: '草稿存在冲突', exact: true })).toBeVisible({ timeout: 25000 });
    await second.reload();
    await expect(second.locator('[contenteditable=true]')).toContainText('B未上传的并发稿');
    await second.getByRole('button', { name: '我的账号', exact: true }).click();
    await expect(second.getByRole('heading', { name: '草稿存在冲突', exact: true })).toBeVisible({ timeout: 25000 });
    await second.getByRole('button', { name: '保留本机版本', exact: true }).click();
    await expect(second.getByLabel('工作区同步').getByText('同步已确认', { exact: false })).toBeVisible({
      timeout: 25000
    });
    await second.getByRole('button', { name: '关闭账号窗口' }).click();
    await expect(second.locator('[contenteditable=true]')).toContainText('B未上传的并发稿');
    await synchronizePage(page);
    await context.setOffline(true);
    await editDraft(second, '删除前B未上传的修改');
    await deleteRemoteDraft(page, user.id);
    await context.setOffline(false);
    await second.getByRole('button', { name: '我的账号', exact: true }).click();
    await second.getByRole('button', { name: '立即同步', exact: true }).click();
    await expect(second.getByText('同步端：已删除', { exact: false })).toBeVisible({ timeout: 25000 });
    await second.getByRole('button', { name: '采用同步端版本', exact: true }).click();
    await expect(second.getByLabel('工作区同步').getByText('同步已确认', { exact: false })).toBeVisible({
      timeout: 25000
    });
    await second.getByRole('button', { name: '关闭账号窗口' }).click();
    await expect(second.locator('[contenteditable=true]')).toBeEmpty();
    await second.reload();
    await expect(second.locator('[contenteditable=true]')).toBeEmpty();
    const workspace = (await admin.from('media_workspaces').select('id').eq('owner_id', user.id).single()).data!;
    await expect
      .poll(
        async () =>
          (
            await admin
              .from('media_sync_records')
              .select('deleted')
              .eq('workspaceId', workspace.id)
              .eq('kind', 'draft')
              .single()
          ).data?.deleted
      )
      .toBe(true);
  } finally {
    await context.close();
  }
});

/** 看着页面的实时连接：`opened` 是建过的，`connected` 是现在加入了频道的条数。要在打开页面之前调。 */
function watchRealtime(page: Page) {
  const opened: WebSocket[] = [];
  const joined = new Set<WebSocket>();
  page.on('websocket', socket => {
    if (!new URL(socket.url()).pathname.startsWith('/realtime/')) return;
    opened.push(socket);
    socket.on('framereceived', ({ payload }) => {
      if (/"realtime:.*"phx_reply".*"status":"ok"/.test(String(payload))) joined.add(socket);
    });
  });
  return { opened, connected: () => opened.filter(socket => joined.has(socket) && !socket.isClosed()).length };
}
const disableMedia = (id: string, disabled: boolean) =>
  admin.from('media_accounts').update({ disabled }).eq('user_id', id).throwOnError();
const lostAccess = '账号已失去同步权限，本机副本保留。';

for (const action of ['立即同步', '刷新积分'])
  test(`媒体访问停用以后，点「${action}」就断开实时连接、不再重连，本机草稿还在；恢复以后重新连上`, async ({
    page
  }) => {
    const user = await account();
    const { opened, connected } = watchRealtime(page);
    const sync = page.getByLabel('工作区同步');
    await page.goto('/images');
    await editDraft(page, '停用前的草稿');
    await enableReplica(page, user);
    await expect.poll(connected, { timeout: 25000 }).toBe(1);

    await disableMedia(user.id, true);
    await page.getByRole('dialog', { name: '我的账号' }).getByRole('button', { name: action, exact: true }).click();
    await expect(sync.getByText(lostAccess, { exact: true })).toBeVisible({ timeout: 25000 });
    await expect(sync.locator('p.sync-state')).toContainText('同步未完成');
    await expect.poll(() => opened.every(socket => socket.isClosed()), { timeout: 25000 }).toBe(true);
    const before = opened.length;
    await page.getByRole('button', { name: '关闭账号窗口' }).click();
    await editDraft(page, '停用以后接着写的草稿');
    // 同步副本断线后 1 秒起重连，等过前几次
    await page.waitForTimeout(8000);
    expect(opened).toHaveLength(before);

    await disableMedia(user.id, false);
    await page.getByRole('button', { name: '我的账号', exact: true }).click();
    await synchronizePage(page);
    await expect.poll(connected, { timeout: 25000 }).toBe(1);
    await page.getByRole('button', { name: '关闭账号窗口' }).click();
    await expect(page.locator('[contenteditable=true]')).toContainText('停用以后接着写的草稿');
  });

test('同步开着、页面一直不动：媒体访问停用以后，下一次每分钟的核对就断开', async ({ page }) => {
  const user = await account();
  const { opened, connected } = watchRealtime(page);
  await page.clock.install();
  await page.goto('/images');
  await enableReplica(page, user);
  await expect.poll(connected, { timeout: 25000 }).toBe(1);

  await page.clock.fastForward(60_000);
  await page.waitForTimeout(2000);
  expect(connected()).toBe(1);

  await disableMedia(user.id, true);
  await page.clock.fastForward(60_000);
  await expect(page.getByLabel('工作区同步').getByText(lostAccess, { exact: true })).toBeVisible();
  await expect.poll(() => opened.every(socket => socket.isClosed())).toBe(true);
});

test('推送途中媒体访问停用：断开，草稿留在本机；恢复以后再同步，照样推上去', async ({ page }) => {
  const user = await account();
  const { opened } = watchRealtime(page);
  await page.goto('/images');
  await editDraft(page, '停用前的草稿');
  await enableReplica(page, user);
  await page.getByRole('button', { name: '关闭账号窗口' }).click();
  await editDraft(page, '推送途中的草稿');
  await page.getByRole('button', { name: '我的账号', exact: true }).click();
  const pushing = '**/rest/v1/rpc/rx_mutations*';
  await page.route(pushing, async route => {
    await disableMedia(user.id, true);
    await route.continue();
  });
  await page.getByRole('button', { name: '立即同步', exact: true }).click();
  const sync = page.getByLabel('工作区同步');
  await expect(sync.getByText(lostAccess, { exact: true })).toBeVisible({ timeout: 25000 });
  await expect.poll(() => opened.every(socket => socket.isClosed()), { timeout: 25000 }).toBe(true);

  await page.unroute(pushing);
  await disableMedia(user.id, false);
  await synchronizePage(page);
  await expect(sync.getByRole('heading', { name: '草稿存在冲突', exact: true })).toHaveCount(0);
  const { data } = await admin.from('media_sync_records').select('payload').eq('createdBy', user.id).single();
  expect(data?.payload).toContain('推送途中的草稿');
  await page.getByRole('button', { name: '关闭账号窗口' }).click();
  await expect(page.locator('[contenteditable=true]')).toContainText('推送途中的草稿');
});

test('同步开着时账号服务暂时不可用：切回页面没核对成，登录和实时连接都留着，恢复以后自己核对', async ({ page }) => {
  const user = await account();
  const { opened, connected } = watchRealtime(page);
  await page.goto('/images');
  await enableReplica(page, user);
  await expect.poll(connected, { timeout: 25000 }).toBe(1);
  const verification = '**/auth/v1/user';
  await page.route(verification, route =>
    route.fulfill({ status: 503, headers: { 'access-control-allow-origin': '*' }, body: '{}' })
  );
  const failed = page.waitForResponse(response => new URL(response.url()).pathname === '/auth/v1/user');
  await page.evaluate(() => window.dispatchEvent(new Event('visibilitychange')));
  expect((await failed).status()).toBe(503);
  await page.waitForTimeout(2000);
  await expect(page.getByRole('heading', { name: '已登录', exact: true })).toBeVisible();
  expect(connected()).toBe(1);

  const verified = page.waitForResponse(
    response => new URL(response.url()).pathname === '/auth/v1/user' && response.ok(),
    { timeout: 25000 }
  );
  await page.unroute(verification);
  await verified;
  await expect(page.getByRole('heading', { name: '已登录', exact: true })).toBeVisible();
  expect([opened.length, connected()]).toEqual([1, 1]);
});

test('加入已有工作区时断了，接着写的草稿在重试以后还在，和同步端的记成冲突', async ({ page, browser, baseURL }) => {
  const user = await account();
  const context = await browser.newContext({ baseURL });
  // 打开同步库时先核对工作区：拦住它，加入就停在打开这一步，还没有开始同步
  const verifying = (url: URL) =>
    url.pathname.endsWith('/media_workspaces') && !!url.searchParams.get('id')?.startsWith('eq.');
  try {
    await page.goto('/images');
    await editDraft(page, '同步端的草稿');
    await enableReplica(page, user);
    const second = await context.newPage();
    await second.goto('/images');
    await second.route(verifying, route => route.abort());
    await signIn(second, user);
    await second.getByRole('button', { name: '启用同步', exact: true }).click();
    await second.getByRole('button', { name: '确认并启用同步' }).click();
    const sync = second.getByLabel('工作区同步');
    await expect(sync.locator('p.sync-state')).toContainText('同步未完成', { timeout: 25000 });
    const copy = await second.evaluate(() => localStorage.getItem('aiao-local-profile-v1'));
    await second.getByRole('button', { name: '关闭账号窗口' }).click();
    await editDraft(second, '断开以后写的草稿');
    await second.unroute(verifying);
    await second.getByRole('button', { name: '我的账号', exact: true }).click();
    await second.getByRole('button', { name: '启用同步', exact: true }).click();
    await second.getByRole('button', { name: '确认并启用同步' }).click();
    await expect(second.getByRole('heading', { name: '草稿存在冲突', exact: true })).toBeVisible({ timeout: 25000 });
    expect(await second.evaluate(() => localStorage.getItem('aiao-local-profile-v1'))).toBe(copy);
    await second.getByRole('button', { name: '保留本机版本', exact: true }).click();
    await expect(sync.getByText('同步已确认', { exact: false })).toBeVisible({ timeout: 25000 });
    await second.getByRole('button', { name: '关闭账号窗口' }).click();
    await expect(second.locator('[contenteditable=true]')).toContainText('断开以后写的草稿');
    await synchronizePage(page);
    await page.getByRole('button', { name: '关闭账号窗口' }).click();
    await expect(page.locator('[contenteditable=true]')).toContainText('断开以后写的草稿');
  } finally {
    await context.close();
  }
});
test('历史供应商和作品导入后跨副本同步，凭据剥离且原图留在本机，任务明确确认后上报', async ({
  page,
  browser,
  baseURL
}) => {
  const user = await account();
  const png = await pngFixture(),
    providerId = randomUUID(),
    createdAt = new Date().toISOString();
  const job = {
    id: randomUUID(),
    request: {
      kind: 'image',
      operation: 'text-to-image',
      providerInstanceId: providerId,
      providerRevision: 1,
      modelId: 'test-image',
      prompt: '不进入任务上报的私有提示词'
    },
    status: 'completed',
    createdAt,
    updatedAt: createdAt,
    delivery: { status: 'available', expiresAt: null, acknowledgedAt: null },
    failure: null
  };
  await page.goto('/providers');
  const reloaded = page.waitForEvent('load');
  await importBackup(
    page,
    Buffer.from(
      JSON.stringify({
        format: 'aiao-local-backup',
        version: 1,
        createdAt,
        providers: [
          {
            id: providerId,
            name: '历史本机供应商',
            baseUrl: 'https://images.example.test/v1',
            model: 'test-image',
            mode: 'direct',
            apiKey: key,
            rememberKey: true
          }
        ],
        defaultId: providerId,
        draft: null,
        tasks: [{ ...job, channel: 'direct', saved: true }],
        images: [{ job, base64: png.toString('base64'), sha256: createHash('sha256').update(png).digest('hex') }]
      })
    )
  );
  await reloaded;
  await page.getByRole('link', { name: '生成图片', exact: true }).click();
  await editDraft(page, job.request.prompt);
  await enableReplica(page, user);
  const workspace = (await admin.from('media_workspaces').select('id').eq('owner_id', user.id).single()).data!;
  const records = (await admin.from('media_sync_records').select('kind,payload').eq('workspaceId', workspace.id)).data!;
  expect(records.map(record => record.kind).sort()).toEqual(['draft', 'provider', 'work']);
  expect(JSON.stringify(records)).not.toContain(key);
  expect(JSON.stringify(records)).not.toMatch(/fileId|opfsPath|blob:|rememberKey|apiKey/);
  expect((await admin.from('media_task_reports').select('id').eq('owner_id', user.id)).data).toEqual([]);
  page.once('dialog', dialog => dialog.accept());
  await page.getByRole('button', { name: '上报本机任务', exact: true }).click();
  await expect
    .poll(async () => (await admin.from('media_task_reports').select('payload').eq('owner_id', user.id)).data?.length)
    .toBe(1);
  const reports = (await admin.from('media_task_reports').select('payload').eq('owner_id', user.id)).data!;
  expect(JSON.stringify(reports)).not.toContain('不进入任务上报的私有提示词');
  expect(reports[0].payload).toMatchObject({
    source: 'application',
    requestCount: 1,
    providerUnits: null,
    verifiedCost: null
  });
  const context = await browser.newContext({ baseURL });
  try {
    const second = await context.newPage();
    await second.goto('/images');
    await enableReplica(second, user);
    await second.getByRole('button', { name: '关闭账号窗口' }).click();
    await second.getByRole('link', { name: '我的图片', exact: true }).click();
    await expect(second.getByText('本机无原图', { exact: true })).toBeVisible();
    await expect(second.getByRole('link', { name: '下载图片', exact: false })).toHaveCount(0);
    await second.getByRole('link', { name: '设置', exact: true }).click();
    await expect(second.locator('#provider-key, #provider-base')).toHaveCount(0);
    await expect(second.getByRole('heading', { name: '供应商', exact: true })).toHaveCount(0);
  } finally {
    await context.close();
  }
});

test('已删除原图明确创建新版本，准备和提交回执丢失后重开复用，第二设备可取回', async ({ page, browser, baseURL }) => {
  const user = await account(),
    png = await pngFixture(),
    storage = await storageObjectFixture(admin);
  storageFixtures.add(storage);
  let uploads = 0;
  async function installStorage(context: BrowserContext) {
    await context.route('**/storage/v1/object/aiao-media-images/**', async route => {
      expect(route.request().method()).toBe('POST');
      const bytes = route.request().postDataBuffer()!;
      expect(bytes).toEqual(png);
      await storage.put(
        new URL(route.request().url()).pathname.replace('/storage/v1/object/', ''),
        bytes,
        route.request().headers()['authorization']
      );
      uploads++;
      await route.fulfill({ json: { Key: 'private-file' } });
    });
    await context.route('**/storage/v1/object/authenticated/aiao-media-images/**', async route => {
      const path = new URL(route.request().url()).pathname.replace('/storage/v1/object/authenticated/', '');
      const bytes = storage.files.get(path);
      expect(bytes).toBeDefined();
      await route.fulfill({ contentType: 'image/png', body: bytes! });
    });
    await context.route('**/storage/v1/object/aiao-media-images', async route => {
      expect(route.request().method()).toBe('DELETE');
      const body = route.request().postDataJSON() as { prefixes: string[] };
      const rows = await storage.remove(body.prefixes, route.request().headers()['authorization']);
      expect(rows).toHaveLength(1);
      await route.fulfill({ json: rows });
    });
  }
  await installStorage(page.context());
  const createdAt = new Date().toISOString(),
    digest = createHash('sha256').update(png).digest('hex');
  const job = {
    id: randomUUID(),
    request: {
      kind: 'image',
      operation: 'text-to-image',
      providerInstanceId: randomUUID(),
      providerRevision: 1,
      modelId: 'test-image',
      prompt: '显式重新上传新版本原图'
    },
    status: 'completed',
    createdAt,
    updatedAt: createdAt,
    delivery: { status: 'available', expiresAt: null, acknowledgedAt: null },
    failure: null
  };
  await page.goto('/providers');
  const reloaded = page.waitForEvent('load');
  await importBackup(
    page,
    Buffer.from(
      JSON.stringify({
        format: 'aiao-local-backup',
        version: 1,
        createdAt,
        providers: [],
        defaultId: '',
        draft: null,
        tasks: [],
        images: [{ job, base64: png.toString('base64'), sha256: digest }]
      })
    )
  );
  await reloaded;
  await enableReplica(page, user);
  const imageSync = page.getByRole('article', { name: '图片原图同步' });
  await imageSync.getByRole('button', { name: '设置图片同步范围', exact: true }).click();
  const selection = imageSync.getByRole('region', { name: '图片同步范围确认' });
  await selection.getByRole('radio', { name: '已有及以后保存的图片', exact: true }).check();
  await selection.getByRole('button', { name: '确认并启用图片同步', exact: true }).click();
  await expect(imageSync).toContainText('已同步 1 张原图');
  await page.getByRole('button', { name: '关闭账号窗口' }).click();
  await page.getByRole('link', { name: '我的图片', exact: true }).click();
  const original = page.locator('.library-card').filter({ hasText: job.request.prompt });
  const context = await browser.newContext({ baseURL });
  try {
    await installStorage(context);
    const second = await context.newPage();
    await second.goto('/images');
    await enableReplica(second, user);
    await second.getByRole('button', { name: '关闭账号窗口' }).click();
    await second.getByRole('link', { name: '我的图片', exact: true }).click();
    const remote = second.locator('.library-card').filter({ hasText: job.request.prompt });
    await expect(remote.locator('img')).toBeVisible();
    await remote.getByRole('button', { name: `删除远端原图：${job.request.prompt}`, exact: true }).click();
    await second
      .getByRole('dialog', { name: '删除远端原图确认' })
      .getByRole('button', { name: '确认删除此远端原图', exact: true })
      .click();
    await expect(second.locator('#toast')).toContainText('远端原图已删除');
    await expect(
      remote.getByRole('button', { name: `删除远端原图：${job.request.prompt}`, exact: true })
    ).toBeFocused();
    await expect(remote.getByRole('button', { name: '取回并保存原图', exact: true })).toBeDisabled();
    expect(await storage.count()).toBe(0);
    await remote.scrollIntoViewIfNeeded();
    await expect(remote.getByRole('button', { name: '重试远端预览', exact: true })).toBeVisible();
    const reuploadButton = original.getByRole('button', { name: `重新上传新版本：${job.request.prompt}`, exact: true });
    await reuploadButton.click();
    const confirmation = page.getByRole('dialog', { name: '重新上传新版本确认' });
    await expect(confirmation).toContainText(digest);
    await confirmation.getByRole('button', { name: '取消重新上传', exact: true }).click();
    expect((await admin.from('media_file_records').select('id').eq('createdBy', user.id)).data).toHaveLength(1);
    const requestIds: string[] = [];
    let firstPreparedId = '';
    await page.route('**/rest/v1/rpc/media_prepare_image_reupload', async route => {
      requestIds.push((route.request().postDataJSON() as { p_request_id: string }).p_request_id);
      const response = await route.fetch();
      expect(response.ok()).toBe(true);
      const prepared = (await response.json()) as { id: string };
      if (!firstPreparedId) {
        firstPreparedId = prepared.id;
        await route.abort('connectionfailed');
        return;
      }
      expect(prepared.id).toBe(firstPreparedId);
      await route.fulfill({ response });
    });
    await reuploadButton.click();
    await confirmation.getByRole('button', { name: '确认重新上传新版本', exact: true }).click();
    await expect(confirmation).toContainText('fetch');
    expect(uploads).toBe(1);
    expect(
      (await admin.from('media_file_records').select('status').eq('createdBy', user.id).eq('deleted', false)).data
    ).toEqual([{ status: 'pending' }]);
    await confirmation.getByRole('button', { name: '取消重新上传', exact: true }).click();
    let commitDrops = 0;
    await page.route('**/rest/v1/media_file_records?**', async route => {
      const request = route.request();
      if (
        request.method() !== 'PATCH' ||
        commitDrops ||
        (request.postDataJSON() as { status?: string }).status !== 'uploaded'
      ) {
        await route.continue();
        return;
      }
      const response = await route.fetch();
      expect(response.ok()).toBe(true);
      commitDrops++;
      await route.abort('connectionfailed');
    });
    await page.reload();
    await reuploadButton.click();
    await confirmation.getByRole('button', { name: '确认重新上传新版本', exact: true }).click();
    await expect.poll(() => commitDrops).toBe(1);
    await expect(confirmation.getByRole('button', { name: '确认重新上传新版本', exact: true })).toBeEnabled();
    expect((await admin.from('media_file_records').select('id,status').eq('id', firstPreparedId)).data).toEqual([
      { id: firstPreparedId, status: 'uploaded' }
    ]);
    expect(uploads).toBe(2);
    await confirmation.getByRole('button', { name: '取消重新上传', exact: true }).click();
    await page.reload();
    await reuploadButton.click();
    await confirmation.getByRole('button', { name: '确认重新上传新版本', exact: true }).click();
    await expect(page.locator('#toast')).toContainText('新版本已上传');
    expect(commitDrops).toBe(1);
    expect(requestIds).toHaveLength(3);
    expect(new Set(requestIds).size).toBe(1);
    expect(requestIds[1]).toBe(requestIds[0]);
    expect(uploads).toBe(2);
    expect(await storage.count()).toBe(1);
    const rows = (
      await admin.from('media_file_records').select('id,version,status,deleted,path').eq('createdBy', user.id)
    ).data!;
    expect(rows).toHaveLength(2);
    expect(rows.find(row => row.version === digest)).toMatchObject({ status: 'deleted', deleted: true });
    const next = rows.find(row => row.id === firstPreparedId)!;
    expect(next).toMatchObject({ version: `${digest}-${requestIds[0]}`, status: 'uploaded', deleted: false });
    await verifyImageDownload(page, original, png);
    await remote.getByRole('button', { name: '重试远端预览', exact: true }).click();
    await expect(remote).toContainText('远端可取回 · 本机尚未保存原图');
    await expect(remote.getByText('远端原图已删除，本机已有副本保留。', { exact: true })).toHaveCount(0);
    await remote.getByRole('button', { name: '取回并保存原图', exact: true }).click();
    await expect(remote.getByAltText('本机生成作品')).toBeVisible();
    await verifyImageDownload(second, remote, png);
  } finally {
    await context.close();
  }
});

test('无任务历史的本机原图可以补传，第二设备先看到缺图原因再重试取回', async ({ page, browser, baseURL }) => {
  const user = await account(),
    png = await pngFixture();
  const storage = await storageObjectFixture(admin);
  storageFixtures.add(storage);
  const files = storage.files;
  let releaseVerification!: () => void;
  const verification = new Promise<void>(resolve => {
    releaseVerification = resolve;
  });
  await page.route('**/storage/v1/object/aiao-media-images/**', async route => {
    const request = route.request();
    expect(request.method()).toBe('POST');
    const bytes = request.postDataBuffer()!;
    expect(bytes).toEqual(png);
    await storage.put(
      new URL(request.url()).pathname.replace('/storage/v1/object/', ''),
      bytes,
      request.headers()['authorization']
    );
    await route.fulfill({ status: 200, json: {} });
  });
  await page.route('**/storage/v1/object/authenticated/aiao-media-images/**', async route => {
    const path = new URL(route.request().url()).pathname.replace('/storage/v1/object/authenticated/', '');
    const bytes = files.get(path);
    expect(bytes).toBeDefined();
    await verification;
    await route.fulfill({ contentType: 'image/png', body: bytes! });
  });
  const createdAt = new Date().toISOString();
  const job = {
    id: randomUUID(),
    request: {
      kind: 'image',
      operation: 'text-to-image',
      providerInstanceId: randomUUID(),
      providerRevision: 1,
      modelId: 'test-image',
      prompt: '平台原图跨设备恢复'
    },
    status: 'completed',
    createdAt,
    updatedAt: createdAt,
    delivery: { status: 'available', expiresAt: null, acknowledgedAt: null },
    failure: null
  };
  await page.goto('/providers');
  const reloaded = page.waitForEvent('load');
  await importBackup(
    page,
    Buffer.from(
      JSON.stringify({
        format: 'aiao-local-backup',
        version: 1,
        createdAt,
        providers: [],
        defaultId: '',
        draft: null,
        tasks: [],
        images: [{ job, base64: png.toString('base64'), sha256: createHash('sha256').update(png).digest('hex') }]
      })
    )
  );
  await reloaded;
  await enableReplica(page, user);
  const imageSync = page.getByRole('article', { name: '图片原图同步' });
  await expect(imageSync).toBeVisible();
  await imageSync.getByRole('button', { name: '设置图片同步范围', exact: true }).click();
  const selection = imageSync.getByRole('region', { name: '图片同步范围确认' });
  await expect(selection).toContainText('可上传 1 张');
  await expect(selection.getByRole('radio', { name: '仅以后保存的图片', exact: true })).not.toBeChecked();
  await expect(selection.getByRole('radio', { name: '已有及以后保存的图片', exact: true })).not.toBeChecked();
  await expect(selection.getByRole('button', { name: '确认并启用图片同步', exact: true })).toBeDisabled();
  await expect(selection).toContainText('总容量：未知');
  await expect(selection).toContainText('平台承担存储与服务成本');
  await selection.getByRole('button', { name: '取消范围确认', exact: true }).click();
  await expect(selection).toHaveCount(0);
  expect(files.size).toBe(0);
  await imageSync.getByRole('button', { name: '设置图片同步范围', exact: true }).click();
  await expect(selection).toContainText('可上传 1 张');
  await selection.getByRole('radio', { name: '仅以后保存的图片', exact: true }).check();
  await selection.getByRole('button', { name: '确认并启用图片同步', exact: true }).click();
  await expect(imageSync).toContainText('已有图片未上传');
  const context = await browser.newContext({ baseURL });
  try {
    await context.route('**/storage/v1/object/authenticated/aiao-media-images/**', async route => {
      const path = new URL(route.request().url()).pathname.replace('/storage/v1/object/authenticated/', '');
      const bytes = files.get(path);
      expect(bytes).toBeDefined();
      await route.fulfill({ contentType: 'image/png', body: bytes! });
    });
    const second = await context.newPage();
    await second.goto('/images');
    await enableReplica(second, user);
    await expect(second.getByRole('article', { name: '图片原图同步' })).not.toContainText('图片自动同步已启用');
    await expect(second.getByRole('button', { name: '设置图片同步范围', exact: true })).toBeEnabled();
    await second.getByRole('button', { name: '关闭账号窗口' }).click();
    await second.getByRole('link', { name: '我的图片', exact: true }).click();
    await expect(second.getByText('本机无原图', { exact: true })).toBeVisible();
    const card = second.locator('.library-card').filter({ hasText: '平台原图跨设备恢复' });
    await card.getByRole('button', { name: '取回并保存原图', exact: true }).click();
    await expect(card).toContainText('请在有原图的设备打开“设置图片同步范围”，选择“已有及以后保存的图片”并确认');
    expect(files.size).toBe(0);
    await imageSync.getByRole('button', { name: '设置图片同步范围', exact: true }).click();
    await expect(selection).toContainText('可上传 1 张');
    await selection.getByRole('radio', { name: '已有及以后保存的图片', exact: true }).check();
    await expect(selection).toContainText('本次历史范围：1 张');
    await selection.getByRole('button', { name: '确认并启用图片同步', exact: true }).click();
    const progress = imageSync.getByRole('progressbar', { name: '当前原图上传分片进度' });
    await expect(progress).toHaveJSProperty('value', png.length);
    await expect(progress).toHaveJSProperty('max', png.length);
    await expect(imageSync).toContainText('已确认 0 字节');
    await expect(imageSync).toContainText('原图完整性与关联尚未确认');
    expect((await admin.from('media_file_records').select('status').eq('createdBy', user.id)).data).toEqual([
      { status: 'pending' }
    ]);
    releaseVerification();
    await expect(imageSync).toContainText('已同步 1 张原图');
    await expect(progress).toHaveCount(0);
    expect(files.size).toBe(1);
    const uploaded = (await admin.from('media_file_records').select('status,path,sha256').eq('createdBy', user.id))
      .data!;
    expect(uploaded).toHaveLength(1);
    expect(uploaded[0].status).toBe('uploaded');
    expect(uploaded[0].path).toMatch(new RegExp(`^${user.id}/`));
    await card.getByRole('button', { name: '重试取回原图', exact: true }).click();
    await expect(card.getByAltText('本机生成作品')).toBeVisible();
    await verifyImageDownload(second, card, png);
    await page.getByRole('button', { name: '关闭账号窗口' }).click();
    await page.getByRole('link', { name: '我的图片', exact: true }).click();
    const original = page.locator('.library-card').filter({ hasText: job.request.prompt });
    page.once('dialog', dialog => dialog.accept());
    await original.getByRole('button', { name: `删除本机图片：${job.request.prompt}`, exact: true }).click();
    await expect(page.locator('#toast')).toHaveText('已删除本机图片。');
    await page.getByRole('button', { name: '我的账号', exact: true }).click();
    await synchronizePage(page);
    const retained = await admin
      .from('media_sync_records')
      .select('sourceId,deleted')
      .eq('createdBy', user.id)
      .eq('kind', 'work');
    expect(retained.error).toBeNull();
    expect(retained.data).toEqual([{ sourceId: job.id, deleted: false }]);
    expect((await admin.from('media_file_records').select('status').eq('createdBy', user.id)).data).toEqual([
      { status: 'uploaded' }
    ]);
    expect(files.size).toBe(1);
    await page.getByRole('button', { name: '关闭账号窗口' }).click();
    await expect(original.getByText('本机无原图', { exact: true })).toBeVisible();
    await original.getByRole('button', { name: '取回并保存原图', exact: true }).click();
    await expect(original.getByAltText('本机生成作品')).toBeVisible();
    await verifyImageDownload(page, original, png);
    await expect(card.getByAltText('本机生成作品')).toBeVisible();
    await page.context().setOffline(true);
    page.once('dialog', dialog => {
      expect(dialog.message()).toContain('各设备原图和云端对象都保留');
      return dialog.accept();
    });
    await original.getByRole('button', { name: `从同步图库移除：${job.request.prompt}`, exact: true }).click();
    await expect(page.locator('#toast')).toContainText('远端尚未确认');
    await expect(original.getByText('仅本机', { exact: true })).toBeVisible();
    expect(
      (await admin.from('media_sync_records').select('deleted').eq('createdBy', user.id).eq('kind', 'work')).data
    ).toEqual([{ deleted: false }]);
    await page.context().setOffline(false);
    await page.reload();
    await expect
      .poll(
        async () =>
          (await admin.from('media_sync_records').select('deleted').eq('createdBy', user.id).eq('kind', 'work')).data
      )
      .toEqual([{ deleted: true }]);
    await expect(original.getByAltText('本机生成作品')).toBeVisible();
    await verifyImageDownload(page, original, png);
    await page.getByRole('button', { name: '我的账号', exact: true }).click();
    const resumed = page.getByRole('article', { name: '图片原图同步' });
    await expect(resumed).toContainText('已选 0 张');
    await resumed.getByRole('button', { name: '重试图片队列', exact: true }).click();
    expect((await admin.from('media_file_records').select('status').eq('createdBy', user.id)).data).toEqual([
      { status: 'uploaded' }
    ]);
    expect(files.size).toBe(1);
    await second.getByRole('button', { name: '我的账号', exact: true }).click();
    await synchronizePage(second);
    await second.getByRole('button', { name: '关闭账号窗口' }).click();
    await expect(card.getByText('仅本机', { exact: true })).toBeVisible();
    await verifyImageDownload(second, card, png);
    await page.getByRole('button', { name: '关闭账号窗口' }).click();
    expect(await storage.count()).toBe(1);
    let deleteCalls = 0;
    let loseDeletionReply = true;
    await page.route('**/storage/v1/object/aiao-media-images', async route => {
      expect(route.request().method()).toBe('DELETE');
      deleteCalls++;
      const payload = route.request().postDataJSON() as { prefixes: string[] };
      const rows = await storage.remove(payload.prefixes, route.request().headers()['authorization']);
      expect(rows).toHaveLength(1);
      if (loseDeletionReply) {
        loseDeletionReply = false;
        await route.abort('connectionfailed');
        return;
      }
      await route.fulfill({ json: rows });
    });
    const deleting = original.getByRole('button', { name: `删除远端原图：${job.request.prompt}`, exact: true });
    await deleting.click();
    const deletion = page.getByRole('dialog', { name: '删除远端原图确认' });
    await expect(deletion).toContainText(createHash('sha256').update(png).digest('hex'));
    await expect(deletion).toContainText('保留引用：0');
    expect((await admin.from('media_file_records').select('status').eq('createdBy', user.id)).data).toEqual([
      { status: 'uploaded' }
    ]);
    await deletion.getByRole('button', { name: '取消远端删除', exact: true }).click();
    expect(files.size).toBe(1);
    await deleting.click();
    await deletion.getByRole('button', { name: '确认删除此远端原图', exact: true }).click();
    await expect(deletion).toContainText('fetch');
    expect(files.size).toBe(0);
    expect(await storage.count()).toBe(0);
    expect((await admin.from('media_image_deletions').select('state').eq('createdBy', user.id)).data).toEqual([
      { state: 'pending' }
    ]);
    await deletion.getByRole('button', { name: '取消远端删除', exact: true }).click();
    await page.reload();
    await deleting.click();
    await expect(deletion).toContainText('已有删除回执');
    await deletion.getByRole('button', { name: '继续核对远端删除', exact: true }).click();
    await expect(page.locator('#toast')).toContainText('远端原图已删除');
    expect(deleteCalls).toBe(1);
    expect((await admin.from('media_image_deletions').select('state').eq('createdBy', user.id)).data).toEqual([
      { state: 'complete' }
    ]);
    expect((await admin.from('media_file_records').select('status,deleted').eq('createdBy', user.id)).data).toEqual([
      { status: 'deleted', deleted: true }
    ]);
    await verifyImageDownload(page, original, png);
    await verifyImageDownload(second, card, png);
  } finally {
    if (!page.isClosed()) await page.context().setOffline(false);
    releaseVerification();
    await context.close();
    await storage.close();
    storageFixtures.delete(storage);
  }
});

test('明确重新扫描重放旧日志，保留未上传修订和删除冲突，重复扫描不复活或重复推送', async ({
  page,
  browser,
  baseURL
}) => {
  const user = await account();
  const context = await browser.newContext({ baseURL });
  try {
    await page.goto('/images');
    await editDraft(page, '重新扫描前的共同草稿');
    await enableReplica(page, user);
    const second = await context.newPage();
    await second.goto('/images');
    await enableReplica(second, user);
    await second.getByRole('button', { name: '关闭账号窗口' }).click();
    await context.setOffline(true);
    await editDraft(second, '检查点恢复仍须保留的本机修改');
    await deleteRemoteDraft(page, user.id);
    await context.setOffline(false);
    await second.getByRole('button', { name: '我的账号', exact: true }).click();
    const scans: string[] = [];
    second.on('request', request => {
      const url = new URL(request.url());
      if (url.pathname === '/rest/v1/rx_change' && url.searchParams.get('id') === 'gt.0') scans.push(url.pathname);
    });
    second.once('dialog', dialog => dialog.dismiss());
    await second.getByRole('button', { name: '重新扫描远程记录', exact: true }).click();
    expect(scans).toEqual([]);
    second.once('dialog', dialog => dialog.accept());
    await second.getByRole('button', { name: '重新扫描远程记录', exact: true }).click();
    await expect(second.getByText('同步端：已删除', { exact: false })).toBeVisible({ timeout: 25000 });
    expect(scans.length).toBeGreaterThan(0);
    await second.getByText('查看两个版本', { exact: true }).click();
    await expect(second.locator('article pre').first()).toContainText('检查点恢复仍须保留的本机修改');
    await second.reload();
    await expect(second.locator('[contenteditable=true]')).toContainText('检查点恢复仍须保留的本机修改');
    await second.getByRole('button', { name: '我的账号', exact: true }).click();
    await expect(second.getByText('同步端：已删除', { exact: false })).toBeVisible({ timeout: 25000 });
    second.once('dialog', dialog => dialog.accept());
    await second.getByRole('button', { name: '重新扫描远程记录', exact: true }).click();
    await expect(second.getByRole('button', { name: '采用同步端版本', exact: true })).toBeEnabled({ timeout: 25000 });
    await second.getByRole('button', { name: '采用同步端版本', exact: true }).click();
    await expect(second.getByLabel('工作区同步').getByText('同步已确认', { exact: false })).toBeVisible({
      timeout: 25000
    });
    const workspace = (await admin.from('media_workspaces').select('id').eq('owner_id', user.id).single()).data!;
    const record = () =>
      admin
        .from('media_sync_records')
        .select('id,revision,deleted')
        .eq('workspaceId', workspace.id)
        .eq('kind', 'draft')
        .single();
    const before = (await record()).data!;
    expect(before.deleted).toBe(true);
    second.once('dialog', dialog => dialog.accept());
    await second.getByRole('button', { name: '重新扫描远程记录', exact: true }).click();
    await expect(second.getByRole('button', { name: '重新扫描远程记录', exact: true })).toBeEnabled({ timeout: 25000 });
    await expect(second.getByLabel('工作区同步').getByText('同步已确认', { exact: false })).toBeVisible();
    expect((await record()).data).toEqual(before);
    await second.getByRole('button', { name: '关闭账号窗口' }).click();
    await expect(second.locator('[contenteditable=true]')).toBeEmpty();
  } finally {
    await context.close();
  }
});

test('远端图库分三页仅预览可见卡片，离开后释放 URL，显式保存才落本机', async ({ page }) => {
  const user = await account();
  const png = await pngFixture();
  await page.goto('/images');
  await enableReplica(page, user);
  const seeded = await seedRemoteImagePreviews(admin, user, png, 53);
  const reads: string[] = [];
  let release!: () => void;
  const blocked = new Promise<void>(resolve => {
    release = resolve;
  });
  await page.addInitScript(() => {
    const state = { active: new Set<string>(), revoked: 0 };
    Object.assign(window, { remotePreviewUrls: state });
    const create = URL.createObjectURL.bind(URL),
      revoke = URL.revokeObjectURL.bind(URL);
    URL.createObjectURL = object => {
      const url = create(object);
      if (object instanceof Blob && ['image/png', 'image/jpeg'].includes(object.type)) state.active.add(url);
      return url;
    };
    URL.revokeObjectURL = url => {
      if (state.active.delete(url)) state.revoked++;
      revoke(url);
    };
  });
  await page.route('**/storage/v1/object/authenticated/aiao-media-images/**', async route => {
    const path = new URL(route.request().url()).pathname.replace(
      '/storage/v1/object/authenticated/aiao-media-images/',
      ''
    );
    expect(seeded.paths.has(path)).toBe(true);
    expect(route.request().headers()['authorization']).toMatch(/^Bearer /);
    reads.push(path.split('/')[2]);
    await blocked;
    await route.fulfill({ status: 200, contentType: 'image/png', body: png });
  });
  try {
    await page.reload();
    await page.getByRole('button', { name: '我的账号', exact: true }).click();
    await synchronizePage(page);
    expect(reads).toEqual([]);
    await page.getByRole('button', { name: '关闭账号窗口' }).click();
    await page.getByRole('link', { name: '我的图片', exact: true }).click();
    await expect(page.getByRole('heading', { name: '我的图片', level: 1 })).toBeVisible();
    const cards = page.locator('.remote-card');
    await expect(cards).toHaveCount(24);
    await expect.poll(() => reads.length).toBe(2);
    await expect(cards.getByText('正在核对远端原图…', { exact: true }).first()).toBeVisible();
    const firstPage = await cards.evaluateAll(elements =>
      elements.map(element => element.getAttribute('data-source-id'))
    );
    expect(reads.every(id => firstPage.includes(id))).toBe(true);
    release();
    await expect(cards.locator('img').first()).toBeVisible();
    await expect(cards.getByText('远端可取回 · 本机尚未保存原图', { exact: true }).first()).toBeVisible();
    expect(reads.length).toBeLessThan(24);
    await expect(page.locator('.library-card:not(.remote-card)')).toHaveCount(0);
    const pager = page.getByRole('navigation', { name: '同步作品分页' });
    await pager.getByRole('button', { name: '下一页', exact: true }).click();
    await expect(pager).toContainText('第 2 页');
    await expect(cards).toHaveCount(24);
    const secondPage = await cards.evaluateAll(elements =>
      elements.map(element => element.getAttribute('data-source-id'))
    );
    expect(secondPage.every(id => !firstPage.includes(id))).toBe(true);
    await pager.getByRole('button', { name: '下一页', exact: true }).click();
    await expect(pager).toContainText('第 3 页');
    await expect(cards).toHaveCount(5);
    await cards.first().scrollIntoViewIfNeeded();
    await expect(cards.first().locator('img')).toBeVisible();
    await page.getByRole('link', { name: '生成图片', exact: true }).click();
    await expect
      .poll(() =>
        page.evaluate(() => {
          const state = Reflect.get(window, 'remotePreviewUrls') as { active: Set<string>; revoked: number };
          return state.active.size;
        })
      )
      .toBe(0);
    expect(
      await page.evaluate(() => {
        const state = Reflect.get(window, 'remotePreviewUrls') as { revoked: number };
        return state.revoked;
      })
    ).toBeGreaterThan(0);
    await page.getByRole('link', { name: '我的图片', exact: true }).click();
    await expect(page.getByRole('heading', { name: '我的图片', level: 1 })).toBeVisible();
    await cards.first().scrollIntoViewIfNeeded();
    await expect(cards.first().locator('img')).toBeVisible();
    const sourceId = await cards.first().getAttribute('data-source-id');
    const selected = seeded.works.find(work => work.jobId === sourceId)!;
    await cards.first().getByRole('button', { name: '取回并保存原图', exact: true }).click();
    await expect(page.locator('#toast')).toContainText('原图已校验并保存到本机');
    await expect(page.locator('.library-card:not(.remote-card)')).toHaveCount(1);
    const saved = page.locator('.library-card:not(.remote-card)').filter({ hasText: selected.prompt });
    await verifyImageDownload(page, saved, png);
  } finally {
    release();
  }
});

test('A 的生成响应迟到时不进入 B 的工作区，回到 A 仍能读取原图', async ({ page }) => {
  const a = await account(),
    b = await account(),
    png = await pngFixture();
  let release!: () => void;
  const gate = new Promise<void>(resolve => {
    release = resolve;
  });
  let received!: () => void;
  const started = new Promise<void>(resolve => {
    received = resolve;
  });
  const relay = await productGenerationFixture(page, admin, png, gate, received);
  await page.goto('/images');
  await editDraft(page, 'A的在途生成必须保留');
  await enableReplica(page, a);
  const aProfile = await page.evaluate(() => localStorage.getItem('aiao-local-profile-v1'));
  await page.getByRole('button', { name: '关闭账号窗口' }).click();
  await page.getByRole('button', { name: '✧ 生成图片', exact: false }).click();
  await started;
  await page.getByRole('button', { name: '我的账号', exact: true }).click();
  await page.getByRole('button', { name: '退出账号', exact: true }).click();
  await page.getByRole('button', { name: '关闭账号窗口' }).click();
  await signIn(page, b);
  await page.getByRole('button', { name: '关闭账号窗口' }).click();
  release();
  await expect(page.locator('[contenteditable=true]')).toBeVisible();
  await expect(page.locator('[contenteditable=true]')).toBeEmpty();
  expect(await page.evaluate(() => localStorage.getItem('aiao-local-profile-v1'))).not.toBe(aProfile);
  await page.getByRole('link', { name: '我的图片', exact: true }).click();
  await expect(page.getByAltText('本机生成作品')).toHaveCount(0);
  await page.getByRole('button', { name: '我的账号', exact: true }).click();
  await page.getByRole('button', { name: '退出账号', exact: true }).click();
  await page.getByRole('button', { name: '关闭账号窗口' }).click();
  await signIn(page, a);
  await page.getByRole('button', { name: '关闭账号窗口' }).click();
  await expect(page.getByAltText('本机生成作品')).toHaveCount(1);
  expect(await page.evaluate(() => localStorage.getItem('aiao-local-profile-v1'))).toBe(aProfile);
  expect(relay.calls).toBe(1);
  await verifyImageDownload(page, page.locator('.library-card'), png);
});

async function submitAdminLogin(page: Page, user: { email: string; password: string }) {
  await page.getByLabel('邮箱', { exact: true }).fill(user.email);
  await page.getByLabel('密码', { exact: true }).fill(user.password);
  await page.getByLabel('密码', { exact: true }).press('Enter');
  // 登录成功后整页回到原来要去的地址。先等会话写进本机，避免把还没提交时的地址当成已经登录
  await page.waitForFunction(() =>
    Object.keys(localStorage).some(key => key.startsWith('aiao-media-admin-supabase-session-v1:'))
  );
  await page.waitForURL(url => url.pathname.startsWith('/admin/') && url.pathname !== '/admin/login');
}

/** 菜单淡入到一半时颜色比实际的浅，量对比度要等它停下。 */
async function animationsFinished(page: Page): Promise<void> {
  await page.evaluate(() => Promise.all(document.getAnimations().map(item => item.finished.catch(() => undefined))));
}

/** 顶栏和侧栏各有一个账号菜单，用看得见的那个。 */
function accountMenu(page: Page) {
  return page.getByTestId('account-menu').filter({ visible: true }).first();
}

async function signOutAdmin(page: Page) {
  await accountMenu(page).locator('summary').click();
  await page.getByRole('button', { name: '退出账号', exact: true }).filter({ visible: true }).click();
  await expect(page.getByLabel('密码', { exact: true })).toBeVisible();
}

async function administrator() {
  const user = await account();
  const membership = await admin.from('media_admin_memberships').insert({ user_id: user.id, enabled: true });
  expect(membership.error).toBeNull();
  return user;
}

/** 登录后要回到原来打开的地址；只有首页会再转到 `landing`。 */
async function signInAdmin(page: Page, path: string, landing = path) {
  const user = await administrator();
  await page.goto(`/admin/${path}`);
  await submitAdminLogin(page, user);
  await page.waitForURL(`**/admin/${landing}`);
  return user;
}

const adminMenu = (page: Page) => page.getByRole('complementary', { name: '主导航', exact: true });
const adminTabs = (page: Page) => page.getByRole('navigation', { name: '页签', exact: true }).getByRole('link');

/** 运营页面的一次数据库函数调用。页面自己翻页和筛选，用参数认出要等的那一次。 */
function consoleCall(page: Page, name: string, matches: (params: Record<string, unknown>) => boolean = () => true) {
  return page.waitForResponse(
    response =>
      new URL(response.url()).pathname === '/rest/v1/rpc/' + name &&
      response.ok() &&
      matches(response.request().postDataJSON() ?? {})
  );
}

async function findAccount(page: Page, text: string) {
  const listed = consoleCall(page, 'media_console_users', params => params['p_query'] === text);
  await page.getByLabel('邮箱或账号标识', { exact: true }).fill(text);
  await page.getByRole('button', { name: '查找', exact: true }).click();
  return listed;
}

/** 表格画在画布上，键盘入口只保留当前一行，所以先筛选到只剩要找的账号，再用键盘打开。 */
async function openAccount(page: Page, email: string) {
  await findAccount(page, email);
  await page.getByRole('region', { name: '用户列表' }).getByRole('row', { name: email }).press('Enter');
  const detail = page.getByRole('region', { name: '账号详情' });
  await expect(detail.getByRole('heading', { name: email, exact: true })).toBeFocused();
  return detail;
}

test('后台 P0 回归：表格在切页和改窗口大小后仍有高度，页面和确认框不出现没翻译的文案', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const user = await signInAdmin(page, 'users');
  const heightOf = (list: string) =>
    page
      .getByRole('region', { name: list, exact: true })
      .locator('canvas')
      .first()
      .evaluate(element => element.getBoundingClientRect().height);
  await expect.poll(() => heightOf('用户列表')).toBeGreaterThan(200);

  const untranslated = /text\.[a-f0-9]{10}|\b(?:detail|common|shell|table)\.[a-z][A-Za-z]+\b/;
  const detail = await openAccount(page, user.email);
  await detail.getByRole('button', { name: '增加积分', exact: true }).click();
  await detail.getByLabel('增加多少积分', { exact: true }).fill('1');
  await detail.getByLabel('原因（必填）', { exact: true }).fill('核对文案');
  await detail.getByRole('button', { name: '核对并增加', exact: true }).click();
  const dialog = page.getByRole('alertdialog');
  await expect(dialog.getByRole('button', { name: '增加 1 积分', exact: true })).toBeVisible();
  await expect(dialog).not.toContainText(untranslated);
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await expect(page.locator('body')).not.toContainText(untranslated);

  await page.setViewportSize({ width: 1024, height: 768 });
  await expect.poll(() => heightOf('用户列表')).toBeGreaterThan(200);
  await adminMenu(page).getByRole('link', { name: '操作记录', exact: true }).click();
  await expect.poll(() => heightOf('操作记录列表')).toBeGreaterThan(200);
  await adminTabs(page).filter({ hasText: '用户与积分' }).click();
  await expect.poll(() => heightOf('用户列表')).toBeGreaterThan(200);
});

test('后台 P0 回归：时间选择器同时约束任务列表与用量请求', async ({ page }) => {
  await signInAdmin(page, 'tasks');
  await page.getByLabel('起始时间', { exact: true }).fill('2026-11-15T08:00');
  await page.getByLabel('结束时间（不含）', { exact: true }).fill('2026-11-16T08:00');
  const range = await page.evaluate(() => ({
    p_from: new Date('2026-11-15T08:00').toISOString(),
    p_to: new Date('2026-11-16T08:00').toISOString()
  }));
  const inRange = (params: Record<string, unknown>) =>
    params['p_from'] === range.p_from && params['p_to'] === range.p_to;
  await Promise.all([
    consoleCall(page, 'media_console_tasks', inRange),
    consoleCall(page, 'media_console_usage', inRange),
    page.getByRole('button', { name: '查找', exact: true }).click()
  ]);
});

async function legacyAdmin(request: APIRequestContext, origin: string, user: { email: string; password: string }) {
  const login = await request.post('/api/admin/login', {
    headers: { origin },
    data: { email: user.email, password: user.password }
  });
  expect(login.status()).toBe(200);
  const session = await login.json();
  return async (path: string) => {
    const response = await request.get('/api/admin/' + path, {
      headers: { authorization: 'Bearer ' + session.accessToken }
    });
    expect(response.status()).toBe(200);
    expect(response.headers()['deprecation']).toBe('true');
    return response.json();
  };
}

test('后台直连与兼容：生产后台使用公开凭据，51 条本人积分与旧入口逐页一致', async ({ page, request }) => {
  const observed: { path: string; publicKey: boolean; role?: string; subject?: string; target?: string }[] = [];
  page.on('request', req => {
    const path = new URL(req.url()).pathname;
    if (req.method() === 'OPTIONS' || !/^\/(?:auth|rest|functions)\/v1\/|^\/api\/admin\//.test(path)) return;
    const headers = req.headers();
    const payload = headers['authorization']?.split('.')[1];
    const jwt = payload ? JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) : {};
    observed.push({
      path,
      publicKey: headers['apikey'] === anonKey,
      role: jwt.role,
      subject: jwt.sub,
      target: path === '/rest/v1/rpc/media_console_credit_read' ? req.postDataJSON()?.p_target : undefined
    });
  });
  const user = await signInAdmin(page, 'users');
  const legacy = await legacyAdmin(request, new URL(page.url()).origin, user);
  for (let index = 1; index <= 51; index++) {
    const adjustment = await admin.rpc('media_admin_adjust_credits', {
      p_actor: user.id,
      p_target: user.id,
      p_delta: 1,
      p_reason: `回归流水 ${index}`,
      p_request_id: randomUUID()
    });
    expect(adjustment.error).toBeNull();
  }
  const ledger = (number: number) =>
    consoleCall(page, 'media_console_credit_read', params => params['p_page'] === number);
  const first = ledger(1);
  const detail = await openAccount(page, user.email);
  const entries = (await (await first).json()).entries;
  const rows = detail.getByRole('listitem');
  await expect(rows).toHaveCount(20);
  await expect(rows.first()).toContainText('回归流水 51');
  await expect(detail.locator('dl').nth(1)).toHaveText(/余额\s*51\s*冻结中\s*0\s*可用\s*51/);
  for (const number of [2, 3]) {
    const next = ledger(number);
    await detail.getByRole('button', { name: '下一页', exact: true }).click();
    entries.push(...(await (await next).json()).entries);
    await expect(detail).toContainText(`第 ${number} 页 / 共 3 页，共 51 条`);
  }
  await expect(rows).toHaveCount(11);
  await expect(rows.last()).toContainText(/回归流水 1(?!\d)/);
  // 旧入口每次给 50 条，按流水编号往前翻
  const path = `users/${user.id}/credits`;
  const recent = await legacy(path);
  expect(recent.account).toEqual({ balance: 51, reserved: 0, available: 51 });
  const older = await legacy(path + '?before=' + recent.entries.at(-1).id);
  expect(entries).toEqual([...recent.entries, ...older.entries]);
  const other = await account();
  await openAccount(page, other.email);
  await expect(detail.locator('dl').nth(1)).toHaveText(/余额\s*0\s*冻结中\s*0\s*可用\s*0/);
  await expect(detail).toContainText('还没有积分流水。');
  const otherPath = `users/${other.id}/credits`;
  expect(await legacy(otherPath)).toEqual({ account: { balance: 0, reserved: 0, available: 0 }, entries: [] });
  expect(observed.some(r => r.target === other.id)).toBe(true);
  expect(observed.filter(r => /^\/(api\/admin|functions\/v1)\//.test(r.path))).toEqual([]);
  expect(observed.some(r => r.path === '/auth/v1/token' && r.publicKey)).toBe(true);
  const business = observed.filter(r => r.path.startsWith('/rest/v1/'));
  expect(business.some(r => r.path === '/rest/v1/rpc/media_console_users')).toBe(true);
  expect(business.every(r => r.publicKey && r.role === 'authenticated' && r.subject === user.id)).toBe(true);
});

test('后台直连与兼容：没有启用工作台时运营和平台页面照常，刷新停在原地，工作台的地址说明还没有启用', async ({
  page
}) => {
  const violations: string[] = [];
  page.on('console', message => {
    if (message.text().includes('Content Security Policy')) violations.push(message.text());
  });
  // 命令服务，以及只有装过工作台的库才有的视图和函数
  const workbench: string[] = [];
  page.on('request', request => {
    const { pathname } = new URL(request.url());
    if (pathname.startsWith('/collaboration-api/') || /\/(?:rx_team|admin)_/.test(pathname)) workbench.push(pathname);
  });
  await signInAdmin(page, '', 'users');
  const menu = adminMenu(page);
  const entries = menu.getByRole('listitem').getByRole('link');
  await expect(entries).toHaveText(['媒体平台', '用户与积分', '任务与用量', '生成设置', '操作记录']);
  await menu.getByRole('button', { name: '设置', exact: true }).click();
  await expect(entries).toHaveText(['账户资料']);
  await menu.getByRole('button', { name: '返回主菜单', exact: true }).click();

  for (const [segment, entry, heading] of [
    ['platforms', '媒体平台', '媒体平台配置'],
    ['users', '用户与积分', '用户与积分'],
    ['tasks', '任务与用量', '任务与用量'],
    ['generation-settings', '生成设置', '生成设置'],
    ['operations', '操作记录', '操作记录']
  ]) {
    await entries.filter({ hasText: entry }).click();
    const title = page.getByRole('main').getByRole('heading', { name: heading, exact: true, level: 2 });
    await expect(title).toBeVisible();
    await page.reload();
    await expect(title).toBeVisible();
    await expect(page).toHaveURL(new RegExp(`/admin/${segment}$`));
  }

  const off = page.getByRole('main').getByRole('status').filter({ hasText: '协作工作台还没有启用' });
  const template = 'entities/media/PromptTemplate';
  for (const [path, landing = path] of [
    ['dashboard'],
    ['my-changes'],
    ['pulls'],
    ['members'],
    ['add-member'],
    [template],
    ['templates', template]
  ]) {
    await page.goto('/admin/' + path);
    await expect(off).toContainText('其他页面不受影响');
    await expect(page).toHaveURL(new RegExp(`/admin/${landing}$`));
  }
  await entries.filter({ hasText: '用户与积分' }).click();
  await expect(page.getByRole('region', { name: '用户列表', exact: true })).toBeVisible();

  // 供应商策略已经没有这个页面，旧地址回到首页
  await page.goto('/admin/policies');
  await page.waitForURL('**/admin/users');
  expect(workbench).toEqual([]);
  expect(violations).toEqual([]);
});

test('后台直连与兼容：退出后换另一个管理员登录，上一个账号的运营和账户页签都已关闭', async ({ page }) => {
  const first = await signInAdmin(page, 'users');
  const menu = adminMenu(page);
  const openProfile = async () => {
    await menu.getByRole('button', { name: '设置', exact: true }).click();
    await menu.getByRole('link', { name: '账户资料', exact: true }).click();
  };
  await menu.getByRole('link', { name: '任务与用量', exact: true }).click();
  await openProfile();
  const content = page.getByRole('main');
  await expect(content.getByText(first.id, { exact: true })).toBeVisible();
  await expect(adminTabs(page)).toHaveText(['用户与积分', '任务与用量', '账户资料']);

  await signOutAdmin(page);
  const second = await administrator();
  await submitAdminLogin(page, second);
  // 换了人就从首页开始，不停在上一个账号的账户资料
  await page.waitForURL('**/admin/users');
  await expect(adminTabs(page)).toHaveText(['用户与积分']);
  await openProfile();
  await expect(content.getByText(second.id, { exact: true })).toBeVisible();
  await expect(content).not.toContainText(first.id);
  await expect(content).not.toContainText(first.email);
});

test('后台直连与兼容：登录令牌过期后用续期的令牌继续操作，别的标签页退出或换了账号后不再沿用旧身份', async ({
  page,
  context
}) => {
  // 只把登录返回的有效期改短，令牌和续期都来自真实账号服务。令牌的时间精确到秒，同一秒内续期会签出一模一样的令牌，
  // 所以等签发的那一秒过去再把登录结果交给页面，才能从请求里看出用的是哪一个。
  const past = (moment: number) => expect.poll(() => Date.now()).toBeGreaterThan(moment);
  let issued = '';
  let expires = 0;
  await context.route('**/auth/v1/token?grant_type=password', async route => {
    const response = await route.fetch();
    const session = await response.json();
    issued = session.access_token;
    const { iat } = JSON.parse(Buffer.from(issued.split('.')[1], 'base64url').toString('utf8'));
    await past((iat + 1) * 1000);
    expires = Math.floor(Date.now() / 1000) + 3;
    await route.fulfill({ response, json: { ...session, expires_in: 3, expires_at: expires } });
  });
  const user = await signInAdmin(page, 'users');
  await past(expires * 1000);
  const listed = await findAccount(page, user.email);
  expect(listed.request().headers()['authorization']).not.toBe('Bearer ' + issued);
  const list = page.getByRole('region', { name: '用户列表' });
  await expect(list.getByRole('row', { name: user.email })).toBeAttached();

  const other = await context.newPage();
  await other.goto('/admin/users');
  await signOutAdmin(other);
  // 上一个账号读到的内容不能再显示，这一页也回到登录页
  await expect(list).toHaveCount(0);
  await expect(page.getByLabel('邮箱或账号标识', { exact: true })).toHaveCount(0);
  await expect(page.getByLabel('密码', { exact: true })).toBeVisible();

  // 另一个管理员在那边登录，这一页不用操作就换成他的身份
  const next = await administrator();
  await submitAdminLogin(other, next);
  await expect(adminMenu(page).getByText(next.email).first()).toBeVisible();
  // 从首页开始，这里没有工作台，首页就是用户列表：上一个管理员也是其中一个账号。身份和他填过的查找条件不能留下
  await expect(adminMenu(page).getByText(user.email)).toHaveCount(0);
  await expect(page.getByLabel('邮箱或账号标识', { exact: true })).toHaveValue('');
  const asked = await findAccount(page, next.email);
  const bearer = asked.request().headers()['authorization'].split('.')[1];
  expect(JSON.parse(Buffer.from(bearer, 'base64url').toString('utf8'))).toMatchObject({ sub: next.id });
});

test('后台直连与兼容：用户列表由服务端翻页，断网时保留原来那一页，重试读到下一页', async ({ page }) => {
  await signInAdmin(page, 'users');
  const prefix = `media-paging-${randomBytes(4).toString('hex')}`;
  for (let index = 0; index < 26; index++) await account(prefix);
  await findAccount(page, prefix);
  const list = page.getByRole('region', { name: '用户列表' });
  await expect(list).toContainText('第 1 页 / 共 2 页，共 26 条');
  const shown = await list.getByRole('row').getAttribute('aria-label');

  await page.route('**/rest/v1/rpc/media_console_users', route => route.abort(), { times: 1 });
  await list.getByRole('button', { name: '下一页', exact: true }).click();
  const failure = list.getByRole('alert');
  await expect(failure).toContainText('下面仍是上次读到的内容。');
  await expect(list).toContainText('第 1 页 / 共 2 页，共 26 条');
  expect(await list.getByRole('row').getAttribute('aria-label')).toBe(shown);

  await failure.getByRole('button', { name: '重试', exact: true }).click();
  await expect(list).toContainText('第 2 页 / 共 2 页，共 26 条');
  await expect(failure).toHaveCount(0);
  await expect(list.getByRole('row')).toHaveAttribute('aria-label', /第 1 行，共 1 行/);
});

test('后台直连与兼容：调整积分和停用要填原因并确认，回执丢失后重试不重复入账，操作记录写明原因', async ({ page }) => {
  const actor = await signInAdmin(page, 'users');
  const member = await account();
  const detail = await openAccount(page, member.email);
  const writes: string[] = [];
  page.on('request', request => {
    const name = new URL(request.url()).pathname.split('/').at(-1)!;
    if (request.method() === 'POST' && /media_console_(credit_adjust|set_account)/.test(name)) writes.push(name);
  });
  const reason = detail.getByLabel('原因（必填）', { exact: true });
  const dialog = page.getByRole('alertdialog');

  await detail.getByRole('button', { name: '增加积分', exact: true }).click();
  await detail.getByLabel('增加多少积分', { exact: true }).fill('120');
  await expect(detail).toContainText('余额 0 → 120，可用 0 → 120');
  const review = detail.getByRole('button', { name: '核对并增加', exact: true });
  await expect(review).toHaveAttribute('aria-disabled', 'true');
  await reason.fill('活动补发');
  await review.click();
  await expect(dialog).toContainText(member.email);
  await expect(dialog).toContainText('活动补发');
  await dialog.getByRole('button', { name: '取消', exact: true }).click();
  await expect(review).toBeFocused();
  expect(writes).toEqual([]);

  // 数据库已经入账，但回执没有回到页面
  await page.route(
    '**/rest/v1/rpc/media_console_credit_adjust',
    async route => {
      await route.fetch();
      await route.abort();
    },
    { times: 1 }
  );
  await review.click();
  await dialog.getByRole('button', { name: '增加 120 积分', exact: true }).click();
  const unanswered = detail.getByRole('alert');
  await expect(unanswered).toContainText('这次操作可能已经生效');
  await expect(unanswered).toBeFocused();
  await unanswered.getByRole('button', { name: '重试', exact: true }).click();
  await expect(detail.getByRole('status').filter({ hasText: '已增加 120 积分，余额 120。' })).toBeVisible();
  expect(writes).toHaveLength(2);

  await detail.getByRole('button', { name: '扣减积分', exact: true }).click();
  await detail.getByLabel('扣减多少积分', { exact: true }).fill('20');
  await expect(detail).toContainText('余额 120 → 100，可用 120 → 100');
  await reason.fill('多发收回');
  await detail.getByRole('button', { name: '核对并扣减', exact: true }).click();
  await dialog.getByRole('button', { name: '扣减 20 积分', exact: true }).click();
  await expect(detail.getByRole('status').filter({ hasText: '已扣减 20 积分，余额 100。' })).toBeVisible();
  const ledger = await admin
    .from('media_credit_ledger')
    .select('delta,balance_after,reason,actor_id')
    .eq('user_id', member.id)
    .order('id');
  expect(ledger.data).toEqual([
    { delta: 120, balance_after: 120, reason: '活动补发', actor_id: actor.id },
    { delta: -20, balance_after: 100, reason: '多发收回', actor_id: actor.id }
  ]);

  await detail.getByRole('button', { name: '停用媒体访问', exact: true }).click();
  await reason.fill('违规内容');
  await detail.getByRole('button', { name: '核对并停用', exact: true }).click();
  await dialog.getByRole('button', { name: '停用媒体访问', exact: true }).click();
  await expect(detail.getByRole('status').filter({ hasText: '媒体访问已停用，此账号仍可登录。' })).toBeVisible();
  const suspended = await admin.from('media_accounts').select('disabled').eq('user_id', member.id).single();
  expect(suspended.data).toEqual({ disabled: true });
  await detail.getByRole('button', { name: '恢复媒体访问', exact: true }).click();
  await reason.fill('申诉通过');
  await detail.getByRole('button', { name: '核对并恢复', exact: true }).click();
  await dialog.getByRole('button', { name: '恢复媒体访问', exact: true }).click();
  await expect(detail.getByRole('status').filter({ hasText: '媒体访问已恢复。' })).toBeVisible();

  await page.goto('/admin/operations');
  const records = page.getByRole('region', { name: '操作记录列表' });
  await page.getByLabel('操作人或对象', { exact: true }).fill(member.email);
  await page.getByRole('button', { name: '查找', exact: true }).click();
  await expect(records).toContainText('第 1 页 / 共 1 页，共 4 条');
  await page.getByRole('combobox', { name: '操作', exact: true }).selectOption('account-state');
  await page.getByRole('button', { name: '查找', exact: true }).click();
  await expect(records).toContainText('共 2 条');
  await records.getByRole('row', { name: '恢复媒体访问' }).press('Enter');
  const record = page.getByRole('region', { name: '恢复媒体访问', exact: true });
  await expect(record).toContainText('申诉通过');
  await expect(record).toContainText(actor.email);
  await expect(record).toContainText(member.id);
});

test('后台直连与兼容：自己和其他管理员不能停用，权限被撤掉后页面内容清空', async ({ page }) => {
  const actor = await signInAdmin(page, 'users');
  const colleague = await account();
  const membership = await admin.from('media_admin_memberships').insert({ user_id: colleague.id, enabled: true });
  expect(membership.error).toBeNull();
  for (const [email, reason] of [
    [actor.email, '这是你自己的账号，不能停用。'],
    [colleague.email, '管理员账号不能停用，请先撤掉对方的管理员角色。']
  ]) {
    const detail = await openAccount(page, email);
    const suspend = detail.getByRole('button', { name: '停用媒体访问', exact: true });
    await expect(suspend).toBeDisabled();
    await expect(suspend).toHaveAccessibleDescription(reason);
  }
  const revoked = await admin.from('media_admin_memberships').update({ enabled: false }).eq('user_id', actor.id);
  expect(revoked.error).toBeNull();
  await page.getByRole('button', { name: '刷新', exact: true }).click();
  // 页面先清空自己，外壳重新核对角色之后换成没有权限的说明
  await expect(page.getByRole('alert').filter({ hasText: '没有权限打开「用户与积分」' })).toBeVisible();
  await expect(page.getByText(colleague.email)).toHaveCount(0);
});

test('后台直连与兼容：图片上限改了马上生效并记进操作记录，两个管理员不会互相盖掉，普通用户改不了', async ({ page }) => {
  const actor = await signInAdmin(page, 'generation-settings');
  const [colleague, owner] = [await administrator(), await account()];
  const sessionOf = async (user: { email: string; password: string }) => {
    const client = createClient(serviceUrl, anonKey, {
      auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false }
    });
    expect((await client.auth.signInWithPassword(user)).error).toBeNull();
    return client;
  };
  const [second, member] = [await sessionOf(colleague), await sessionOf(owner)];
  const current = async () => (await second.rpc('media_console_generation_settings')).data;
  const set = async (client: SupabaseClient, limit: number) =>
    client.rpc('media_console_set_image_limit', {
      p_image_limit: limit,
      p_revision: (await current()).revision,
      p_request_id: randomUUID()
    });
  const reserve = (task = randomUUID()) => {
    const digest = createHash('sha256').update(randomUUID()).digest('hex');
    return admin.rpc('media_reserve_generation', {
      p_owner: owner.id,
      p_task: task,
      p_cost: 1,
      p_fingerprint: digest,
      p_token_hash: digest,
      p_operation: 'text-to-image',
      p_model_id: 'fixture-model',
      p_model_label: '验收模型'
    });
  };
  // 整个部署共用一份，别的用例也按默认的 3 判断
  expect((await current()).imageLimit).toBe(3);
  try {
    const funded = await admin.rpc('media_admin_adjust_credits', {
      p_actor: actor.id,
      p_target: owner.id,
      p_delta: 100,
      p_reason: '验收额度',
      p_request_id: randomUUID()
    });
    expect(funded.error).toBeNull();
    const generating = Array.from({ length: 3 }, () => randomUUID());
    for (const task of generating) expect((await reserve(task)).error).toBeNull();
    expect((await reserve()).error?.code).toBe('PT429');

    const region = page.getByRole('region', { name: '图片上限', exact: true });
    const field = region.getByLabel('每个账号最多同时生成几张图片', { exact: true });
    const save = async (limit: number) => {
      await field.fill(String(limit));
      await region.getByRole('button', { name: '保存', exact: true }).click();
      await page
        .getByRole('alertdialog')
        .getByRole('button', { name: `改成 ${limit} 张`, exact: true })
        .click();
    };
    await expect(region).toContainText('现在是 3 张');
    await field.fill('11');
    await region.getByRole('button', { name: '保存', exact: true }).click();
    await expect(region.getByRole('alert')).toHaveText('请填写 1 到 10 的整数。');
    await expect(field).toBeFocused();
    await save(5);
    await expect(region.getByRole('status')).toContainText('已改成 5 张');
    await expect(region).toContainText(`现在是 5 张，上次由 ${actor.email} 于`);
    // 不用重启：已经占着 3 张，还能再提交 2 张
    for (let index = 0; index < 2; index++) expect((await reserve()).error).toBeNull();
    expect((await reserve()).error?.code).toBe('PT429');

    // 另一个管理员先改了，这边再保存不会盖掉
    expect((await set(second, 1)).error).toBeNull();
    await save(8);
    await expect(region.getByRole('alert')).toContainText(`设置已经被改过，现在是 1 张，由 ${colleague.email} 于`);
    await expect(field).toHaveValue('1');
    // 改小以后，正在生成的照常结束和扣费
    for (const task of generating) {
      expect((await admin.rpc('media_finish_generation', { p_task: task })).error).toBeNull();
      expect((await admin.rpc('media_settle_credits', { p_task: task, p_received: true })).data).toMatchObject({
        state: 'charged'
      });
    }

    // 普通用户改不了
    expect((await set(member, 9)).error?.code).toBe('42501');
    expect((await member.rpc('media_console_generation_settings')).error?.code).toBe('42501');
    expect((await current()).imageLimit).toBe(1);

    await page.goto('/admin/operations');
    await page.getByRole('combobox', { name: '操作', exact: true }).selectOption('generation-settings');
    await page.getByLabel('操作人或对象', { exact: true }).fill(actor.email);
    await page.getByRole('button', { name: '查找', exact: true }).click();
    const records = page.getByRole('region', { name: '操作记录列表' });
    await expect(records).toContainText('共 1 条');
    await records.getByRole('row', { name: '修改生成设置' }).press('Enter');
    const record = page.getByRole('region', { name: '修改生成设置', exact: true });
    await expect(record.getByRole('row', { name: '每个账号最多同时生成几张图片 3 5' })).toBeVisible();
    await expect(record).toContainText(actor.email);
  } finally {
    expect((await set(second, 3)).error).toBeNull();
  }
});

test('后台直连与兼容：任务列表与用量按能力和模型对得上，升级前的任务显示未记录', async ({ page }) => {
  const actor = await signInAdmin(page, 'tasks');
  const owner = await account();
  const model = 'acceptance-' + randomUUID();
  const reserve = async (cost: number, described: boolean) => {
    const task = randomUUID();
    const digest = createHash('sha256').update(task).digest('hex');
    const hold = { p_owner: owner.id, p_task: task, p_cost: cost, p_fingerprint: digest, p_token_hash: digest };
    const reserved =
      described ?
        await admin.rpc('media_reserve_task', {
          ...hold,
          p_operation: 'text-to-image',
          p_model_id: model,
          p_model_label: '验收模型'
        })
      : await admin.rpc('media_reserve_credits', hold);
    expect(reserved.error).toBeNull();
    return task;
  };
  const settle = async (task: string, received: boolean) => {
    const settled = await admin.rpc('media_settle_credits', { p_task: task, p_received: received });
    expect(settled.error).toBeNull();
  };
  const funded = await admin.rpc('media_admin_adjust_credits', {
    p_actor: actor.id,
    p_target: owner.id,
    p_delta: 100,
    p_reason: '验收额度',
    p_request_id: randomUUID()
  });
  expect(funded.error).toBeNull();
  const charged = await reserve(8, true);
  await settle(charged, true);
  await settle(await reserve(3, true), false);
  await reserve(5, true);
  const undescribed = await reserve(2, false);

  const tasks = page.getByRole('region', { name: '任务列表' });
  const usage = page.getByRole('region', { name: '按天、能力类型和模型汇总' });
  await page.getByLabel('模型标识', { exact: true }).fill(model);
  await page.getByRole('button', { name: '查找', exact: true }).click();
  await expect(tasks).toContainText('第 1 页 / 共 1 页，共 3 条');
  // 任务 3、已扣费 1、未扣费 1、冻结中 1；冻结的 5 积分单列，不算进已扣积分
  await expect(usage.locator('tbody tr')).toHaveCount(1);
  await expect(usage.locator('tbody tr').getByRole('cell')).toHaveText([
    '文字生成图片',
    `验收模型（${model}）`,
    ...['3', '1', '1', '1', '8', '5']
  ]);

  await page.getByRole('combobox', { name: '状态', exact: true }).selectOption('charged');
  await page.getByRole('button', { name: '查找', exact: true }).click();
  await expect(tasks).toContainText('共 1 条');
  await tasks.getByRole('row', { name: owner.email }).press('Enter');
  const detail = page.getByRole('region', { name: '任务详情' });
  await expect(detail).toContainText(charged);
  await expect(detail).toContainText(owner.id);
  await expect(detail).toContainText('已扣费');

  await page.getByRole('combobox', { name: '状态', exact: true }).selectOption('');
  await page.getByLabel('模型标识', { exact: true }).fill('');
  await page.getByLabel('账号或任务', { exact: true }).fill(undescribed);
  await page.getByRole('button', { name: '查找', exact: true }).click();
  await expect(tasks).toContainText('共 1 条');
  await expect(usage.locator('tbody tr').getByRole('cell')).toHaveText([
    ...['未记录', '未记录'],
    ...['1', '0', '0', '1', '0', '2']
  ]);
});

test('后台账户：名称保存后刷新和重新登录保持一致，用户列表显示新名称', async ({ page }, testInfo) => {
  const user = await signInAdmin(page, 'account');
  await expect(page.getByRole('heading', { name: '账户详情' })).toBeVisible();
  const name = page.getByRole('textbox', { name: /名称/ });
  await expect(name).toBeEnabled();
  await expect(page.getByText(user.id, { exact: true })).toBeVisible();
  await name.fill('a'.repeat(41));
  await expect(page.getByRole('button', { name: '保存名称', exact: true })).toBeDisabled();
  await name.fill('新管理员 👩‍💻');
  await page.getByRole('button', { name: '保存名称', exact: true }).click();
  await expect(page.getByRole('status').filter({ hasText: '名称已保存。' })).toBeVisible();
  await animationsFinished(page);
  const accessibility = await new AxeBuilder({ page })
    .include('app-admin-account')
    .withTags(['wcag2a', 'wcag2aa', 'wcag21aa'])
    .analyze();
  expect(accessibility.violations).toEqual([]);
  await testInfo.attach('账户详情', { body: await page.screenshot(), contentType: 'image/png' });
  await expect(accountMenu(page).locator('summary')).toContainText('新管理员 👩‍💻');
  await page.reload();
  await expect(name).toHaveValue('新管理员 👩‍💻');
  await expect(accountMenu(page).locator('summary')).toContainText('新管理员 👩‍💻');

  await page.goto('/admin/users');
  await findAccount(page, user.email);
  await expect(
    page.getByRole('region', { name: '用户列表' }).getByRole('row', { name: `${user.email}（新管理员 👩‍💻）` })
  ).toBeAttached();

  await signOutAdmin(page);
  await expect
    .poll(() =>
      page.evaluate(() =>
        Object.keys(localStorage).filter(key => key.startsWith('aiao-media-admin-') && key.includes('session'))
      )
    )
    .toEqual([]);
  await submitAdminLogin(page, user);
  await page.goto('/admin/account');
  await expect(name).toHaveValue('新管理员 👩‍💻');
  await expect(accountMenu(page).locator('summary')).toContainText('新管理员 👩‍💻');
});

test('后台账户：账号菜单没有名称时显示邮箱，有名称时两样都有，用键盘打开、收起并进入账户详情，焦点移出时收起', async ({
  page
}) => {
  const user = await signInAdmin(page, 'users');
  const menu = accountMenu(page);
  const trigger = menu.locator('summary');
  await expect(trigger).toContainText(user.email);
  const saved = await admin
    .from('media_profiles')
    .upsert({ user_id: user.id, display_name: '小明', revision: 1, updated_at: new Date().toISOString() });
  expect(saved.error).toBeNull();
  await page.reload();
  await expect(trigger).toContainText('小明');

  await trigger.focus();
  await page.keyboard.press('Enter');
  const link = menu.getByRole('link', { name: '账户详情', exact: true });
  await expect(link).toBeVisible();
  await expect(menu.getByText(user.email, { exact: true })).toBeVisible();
  await expect(menu.getByRole('button', { name: '退出账号', exact: true })).toBeVisible();
  await animationsFinished(page);
  const accessibility = await new AxeBuilder({ page })
    .include('[data-testid="account-menu"][open]')
    .withTags(['wcag2a', 'wcag2aa', 'wcag21aa'])
    .analyze();
  expect(accessibility.violations).toEqual([]);

  await page.keyboard.press('Escape');
  await expect(link).toBeHidden();
  await expect(trigger).toBeFocused();
  await page.keyboard.press('Enter');
  await page.keyboard.press('Tab');
  await expect(link).toBeFocused();
  // 焦点往回走：先回到开关，它还在菜单里；再往前就离开了
  await page.keyboard.press('Shift+Tab');
  await expect(trigger).toBeFocused();
  await expect(link).toBeVisible();
  await page.keyboard.press('Shift+Tab');
  await expect(trigger).not.toBeFocused();
  await expect(link).toBeHidden();

  await trigger.focus();
  await page.keyboard.press('Enter');
  await page.keyboard.press('Tab');
  await expect(link).toBeFocused();
  await page.keyboard.press('Enter');
  await page.waitForURL('**/admin/account');
  await expect(page.getByRole('heading', { name: '账户详情' })).toBeVisible();
  await expect(link).toBeHidden();
});

test('后台账户：多页面修改产生 CAS 冲突，重新读取后才能再次保存', async ({ page }) => {
  await signInAdmin(page, 'account');
  const name = page.getByRole('textbox', { name: /名称/ });
  await expect(name).toBeEnabled();
  const second = await page.context().newPage();
  await second.goto('/admin/account');
  await expect(second.getByRole('textbox', { name: /名称/ })).toBeEnabled();
  await name.fill('第一个页面');
  await page.getByRole('button', { name: '保存名称', exact: true }).click();
  await expect(page.getByText('名称已保存。', { exact: true })).toBeVisible();
  await second.getByRole('textbox', { name: /名称/ }).fill('第二个页面');
  await second.getByRole('button', { name: '保存名称', exact: true }).click();
  await expect(second.getByRole('status').filter({ hasText: '资料已被其他页面修改' })).toBeVisible();
  await expect(second.getByRole('textbox', { name: /名称/ })).toHaveValue('第二个页面');
  await expect(second.getByRole('button', { name: '保存名称', exact: true })).toBeDisabled();
  await second.getByRole('button', { name: '重新读取资料' }).click();
  await expect(second.getByRole('textbox', { name: /名称/ })).toHaveValue('第一个页面');
  await second.close();
});

test('后台账户：保存响应丢失不虚报成功，重新读取确认真实结果', async ({ page }) => {
  await signInAdmin(page, 'account');
  await expect(page.getByRole('textbox', { name: /名称/ })).toBeEnabled();
  await page.route('**/rest/v1/rpc/media_admin_update_profile', async route => {
    const response = await route.fetch();
    expect(response.ok()).toBe(true);
    await route.abort('failed');
  });
  await page.getByRole('textbox', { name: /名称/ }).fill('已到达服务器');
  await page.getByRole('button', { name: '保存名称', exact: true }).click();
  await expect(page.getByRole('status').filter({ hasText: '未能确认保存结果' })).toBeVisible();
  await expect(page.getByRole('button', { name: '保存名称', exact: true })).toBeDisabled();
  await page.getByRole('button', { name: '重新读取资料' }).click();
  await expect(page.getByRole('textbox', { name: /名称/ })).toHaveValue('已到达服务器');
});

test('后台账户：资料读取失败保留会话，撤权后资料保存被服务端拒绝', async ({ page }) => {
  await page.route('**/rest/v1/rpc/media_admin_profile', route =>
    route.fulfill({ status: 503, json: { error: 'unavailable' } })
  );
  const user = await signInAdmin(page, 'account');
  await expect(page.getByRole('heading', { name: '账户详情' })).toBeVisible();
  await expect(page.getByRole('status').filter({ hasText: '账户资料暂时无法读取' })).toBeVisible();
  await page.unroute('**/rest/v1/rpc/media_admin_profile');
  await page.getByRole('button', { name: '重新读取资料' }).click();
  const name = page.getByRole('textbox', { name: /名称/ });
  await expect(name).toBeEnabled();
  const revoked = await admin.from('media_admin_memberships').update({ enabled: false }).eq('user_id', user.id);
  expect(revoked.error).toBeNull();
  await name.fill('不应写入');
  const response = page.waitForResponse(value => value.url().endsWith('/rpc/media_admin_update_profile'));
  await page.getByRole('button', { name: '保存名称', exact: true }).click();
  expect((await response).status()).toBe(403);
  await expect(page.getByRole('alert').filter({ hasText: '没有权限打开「账户资料」' })).toBeVisible();
  const profiles = await admin.from('media_profiles').select('display_name').eq('user_id', user.id);
  expect(profiles.error).toBeNull();
  expect(profiles.data).toEqual([]);
});

test('目录预览：取消保留两种模型和语音能力，确认后公开目录只剩选中的模型', async ({ page, request }) => {
  // 隔离库里可以清掉重来；开发库里的那一行可能带着真实密钥，留着不动，跳过这条用例
  if (process.env['AIAO_FIXTURE_SUPABASE']) await clearPlatformConfiguration(admin);
  const user = await signInAdmin(page, 'platforms');
  const model = {
    id: 'preview-keep',
    name: '预览测试',
    model: 'fixture-image',
    credits: 1,
    baseUrl: 'https://images.example.test/v1',
    apiKey: 'local-fixture'
  };
  const capability = {
    providerInstanceId: randomUUID(),
    providerRevision: 1,
    operation: 'text-to-speech',
    kind: 'audio',
    label: '测试语音',
    modelId: 'preview-voice',
    model: 'fixture-voice',
    protocol: 'openai',
    credits: 1,
    baseUrl: 'https://audio.example.test/v1',
    apiKey: 'local-fixture',
    input: { textMaxLength: 500 },
    parameters: { languages: ['zh-CN'], voices: [{ id: 'alloy', label: 'Alloy' }], speeds: [1] },
    output: { mediaTypes: ['audio/wav'], maxBytes: 8388608, maxDurationMs: 120000 }
  };
  const seed = await admin.from('media_platform_configuration').insert({
    id: 'default',
    updated_by: user.id,
    revision: 1,
    models: [model, { ...model, id: 'preview-remove' }],
    capabilities: [capability]
  });
  test.skip(seed.error?.code === '23505', '本地环境已有平台配置，保留现有凭据。');
  expect(seed.error).toBeNull();
  try {
    await page.reload();
    await page.getByText('批量导入 JSON', { exact: true }).click();
    await page.getByLabel('图片模型 JSON').fill(JSON.stringify([model]));
    await page.getByLabel('ASR / TTS / 音乐 / 视频 JSON').fill('[]');
    await page.getByRole('button', { name: '预览变更' }).click();
    const preview = page.getByLabel('目录变更预览');
    await expect(preview).toContainText('preview-remove');
    await expect(preview).toContainText('preview-voice');
    await page.getByRole('button', { name: '返回编辑' }).click();
    const publicModels = async () => {
      const response = await request.get('/api/models');
      expect(response.ok()).toBe(true);
      return (await response.json()).models.map((value: { id: string }) => value.id);
    };
    expect(await publicModels()).toEqual(['preview-keep', 'preview-remove']);
    const capabilities = async () => {
      const response = await request.get('/api/media/capabilities');
      expect(response.ok()).toBe(true);
      return (await response.json()).capabilities.map((value: { modelId: string }) => value.modelId);
    };
    expect(await capabilities()).toEqual(['preview-voice']);
    await page.getByRole('button', { name: '预览变更' }).click();
    await page.getByRole('button', { name: '确认保存并启用' }).click();
    await expect(page.getByRole('status').filter({ hasText: '新的目录已生效' })).toBeVisible();
    expect(await publicModels()).toEqual(['preview-keep']);
    expect(await capabilities()).toEqual([]);
  } finally {
    expect(
      (await admin.from('media_platform_configuration').delete().eq('id', 'default').eq('updated_by', user.id)).error
    ).toBeNull();
  }
});
