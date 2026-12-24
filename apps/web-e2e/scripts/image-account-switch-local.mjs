import { expect } from '@playwright/test';
import { createClient } from '@supabase/supabase-js';
import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { importBackup, profile, verifyImageDownload } from '../src/local-first.helpers.ts';
import { createUpdateSeed } from './actual-release-update.mjs';

const button = (page, name) => page.getByRole('button', { name, exact: true });
const credentials = () => ({ email: `switch-${randomUUID()}@example.test`, password: randomBytes(24).toString('hex') });

async function login(page, account) {
  const email = page.getByLabel('邮箱', { exact: true });
  if (!(await email.isVisible())) await button(page, '登录账号').click();
  await email.fill(account.email);
  await page.getByLabel('密码', { exact: true }).fill(account.password);
  await button(page, '登录').click();
  await expect(page.getByRole('dialog', { name: '我的账号' })).toContainText(account.email);
}

async function bindWorkspace(page) {
  await button(page, '启用同步').click();
  await button(page, '确认并启用同步').click();
  await expect(page.getByLabel('工作区同步')).toContainText('同步已确认', { timeout: 30000 });
}

async function logout(page) {
  await button(page, '退出账号').click();
  await expect(page.getByRole('heading', { name: '登录账号', exact: true })).toBeVisible();
}

async function sessionClient(env, account) {
  const client = createClient(env.url, env.env.ANON_KEY, {
    auth: { persistSession: false, autoRefreshToken: false }
  });
  assert.ifError((await client.auth.signInWithPassword(account)).error);
  return client;
}

/** 隔离服务实际拒写三次，另模拟一次磁盘已满。重开后只能显式重试，未触发的第二张原图不能丢失。 */
export async function verifyImageWriteRecovery(browser, origin, env, admin, images) {
  const account = credentials();
  const created = await admin.auth.admin.createUser({ ...account, email_confirm: true });
  assert.ifError(created.error);
  const backup = JSON.parse(createUpdateSeed(images[0]).backup.toString());
  backup.images = images.map((png, index) => {
    const [image] = JSON.parse(createUpdateSeed(png).backup.toString()).images;
    image.job.id = randomUUID();
    image.job.request.prompt = `原图恢复验收 ${index + 1}`;
    return image;
  });
  const context = await browser.newContext({ baseURL: origin, serviceWorkers: 'block' });
  try {
    await context.route('**/*', route =>
      [origin, env.url].includes(new URL(route.request().url()).origin) ? route.continue() : route.abort()
    );
    const page = await context.newPage();
    const sync = page.getByRole('article', { name: '图片原图同步' });
    const retry = button(sync, '重试图片队列');
    const writes = [];
    page.on('response', response => {
      if (response.request().method() !== 'POST') return;
      const path = new URL(response.url()).pathname;
      if (path === '/rest/v1/media_file_records' || path.startsWith('/storage/v1/object/'))
        writes.push(response.status());
    });
    await page.goto('/providers#data');
    await Promise.all([page.waitForEvent('load'), importBackup(page, Buffer.from(JSON.stringify(backup)))]);
    await login(page, account);
    await bindWorkspace(page);
    await button(sync, '设置图片同步范围').click();
    await page.getByRole('radio', { name: '已有及以后保存的图片', exact: true }).check();
    await env.setImageWriteMode('read-only');
    await button(page, '确认并启用图片同步').click();
    await expect(sync).toContainText('平台处于只读状态');
    await expect(sync).toContainText('成功 0，待传 1，失败 1');
    assert.deepEqual(writes, [405]);

    await env.setImageWriteMode('file-limit');
    // 不实际填满磁盘。仅给下一次文件记录写入注入 PostgREST 的磁盘已满回执。
    const records = env.url + '/rest/v1/media_file_records*';
    const diskFull = route =>
      route.request().method() === 'POST' ? route.fulfill({ status: 503, json: { code: '53100' } }) : route.fallback();
    await page.route(records, diskFull);
    await retry.click();
    await expect(sync).toContainText('远端存储空间不足，图片队列已暂停');
    await expect(sync).toContainText('成功 0，待传 1，失败 1');
    assert.deepEqual(writes, [405, 503]);
    await page.unroute(records, diskFull);

    await retry.click();
    await expect(sync).toContainText('超过存储服务的单文件限制');
    await expect(sync).toContainText('成功 0，待传 1，失败 1');
    await env.setImageWriteMode('denied');
    await page.reload();
    await button(page, '我的账号').click();
    await expect(sync).toContainText('超过存储服务的单文件限制');
    await expect(sync).toContainText('已确认 0 字节');
    await button(page, '关闭账号窗口').click();
    await page.getByRole('link', { name: '我的图片', exact: true }).click();
    for (const [index, image] of backup.images.entries()) {
      const card = page.locator('.library-card').filter({ hasText: image.job.request.prompt });
      await verifyImageDownload(page, card, images[index]);
    }
    await button(page, '我的账号').click();
    assert.deepEqual(writes, [405, 503, 201, 400]);
    await retry.click();
    await expect(sync).toContainText('账号或存储权限受限');
    await expect(sync).toContainText('成功 0，待传 1，失败 1');
    assert.deepEqual(writes, [405, 503, 201, 400, 400]);
    await env.setImageWriteMode('normal');
    await retry.click();
    await expect(sync).toContainText('已同步 2 张原图', { timeout: 30000 });
    const owner = await sessionClient(env, account);
    const files = await owner.from('media_file_records').select('sourceId,sha256,status,path');
    assert.ifError(files.error);
    assert.equal(files.data.length, 2);
    for (const [index, image] of backup.images.entries()) {
      const file = files.data.find(row => row.sourceId === image.job.id);
      assert.equal(file?.status, 'uploaded');
      assert.equal(file.sha256, image.sha256);
      const original = await owner.storage.from('aiao-media-images').download(file.path);
      assert.ifError(original.error);
      assert.deepEqual(Buffer.from(await original.data.arrayBuffer()), images[index]);
    }
  } finally {
    await context.close();
  }
}

/** 用两个全新普通账号在同一页面切换，验证新安装库的首次同步、迟到回执和断点续传。 */
export async function verifyImageAccountSwitch(browser, origin, env, admin, png) {
  const accounts = [credentials(), credentials()];
  for (const account of accounts) {
    assert.ifError((await admin.auth.admin.createUser({ ...account, email_confirm: true })).error);
  }
  const context = await browser.newContext({ baseURL: origin, serviceWorkers: 'block' });
  const release = Promise.withResolvers();
  let acceptedOffset;
  let delivered = false;
  const patches = [];
  const sessions = new Set();
  const posts = [];
  const heads = [];
  let activeAccount = 'A';
  const tus = '/storage/v1/upload/resumable';
  try {
    await context.route('**/*', route => {
      const target = new URL(route.request().url());
      return [origin, env.url].includes(target.origin) ? route.continue() : route.abort();
    });
    context.on('request', req => {
      const path = new URL(req.url()).pathname;
      if (req.method() === 'POST' && path === tus) posts.push(activeAccount);
      if (!path.startsWith(tus + '/')) return;
      if (req.method() === 'HEAD') heads.push(activeAccount);
      if (req.method() === 'HEAD' || req.method() === 'PATCH') sessions.add(path);
      if (req.method() === 'PATCH') patches.push([activeAccount, req.headers()['upload-offset']]);
    });
    await context.route(env.url + tus + '/**', async route => {
      const req = route.request();
      if (req.method() !== 'PATCH' || req.headers()['upload-offset'] !== '0') return route.fallback();
      const reply = await route.fetch({ maxRedirects: 0, timeout: 20000 });
      try {
        assert.equal(reply.status(), 204);
        acceptedOffset = reply.headers()['upload-offset'];
        await release.promise;
        await route.fulfill({ response: reply });
        delivered = true;
      } finally {
        await reply.dispose();
      }
    });
    const page = await context.newPage();
    page.setDefaultTimeout(20000);
    const imageSync = page.getByRole('article', { name: '图片原图同步' });
    const source = createUpdateSeed(png);
    await page.goto('/providers#data');
    await Promise.all([page.waitForEvent('load'), importBackup(page, source.backup)]);
    await login(page, accounts[0]);
    await bindWorkspace(page);
    await button(imageSync, '设置图片同步范围').click();
    await page.getByRole('radio', { name: '已有及以后保存的图片', exact: true }).check();
    await button(page, '确认并启用图片同步').click();
    await expect.poll(() => acceptedOffset, { timeout: 30000 }).toBe('6291456');
    const ownerProfile = await profile(page);
    assert.ok(ownerProfile);
    const owner = await sessionClient(env, accounts[0]);
    const pending = await owner.from('media_file_records').select('id, path, status').single();
    assert.ifError(pending.error);
    assert.equal(pending.data.status, 'pending');
    const work = await owner.from('media_sync_records').select('id').eq('kind', 'work').single();
    assert.ifError(work.error);
    await logout(page);
    activeAccount = 'B';
    await login(page, accounts[1]);
    release.resolve();
    await expect.poll(() => delivered).toBe(true);
    await bindWorkspace(page);
    assert.notEqual(await profile(page), ownerProfile);
    await expect(imageSync).not.toContainText('图片自动同步已启用');
    await button(imageSync, '设置图片同步范围').click();
    await expect(page.getByRole('region', { name: '图片同步范围确认' })).toContainText(/本机 0 张.*可上传 0 张/);
    await page.getByRole('radio', { name: '仅以后保存的图片', exact: true }).check();
    await button(page, '确认并启用图片同步').click();
    await expect(imageSync).toContainText(/已选 0 张.*待传 0/);
    const peer = await sessionClient(env, accounts[1]);
    const logs = await peer.from('rx_change').select('id', { count: 'exact', head: true }).eq('entityId', work.data.id);
    assert.ifError(logs.error);
    assert.equal(logs.count, 0);
    const ownMedia = await peer.from('media_sync_records').select('id').eq('kind', 'work');
    assert.ifError(ownMedia.error);
    assert.deepEqual(ownMedia.data, []);
    const ownFiles = await peer.from('media_file_records').select('id');
    assert.ifError(ownFiles.error);
    assert.deepEqual(ownFiles.data, []);
    await button(page, '关闭账号窗口').click();
    await page.getByRole('link', { name: '我的图片', exact: true }).click();
    await expect(page.getByText('这里，还差你的第一张作品', { exact: true })).toBeVisible();
    await button(page, '我的账号').click();
    const waiting = await owner.from('media_file_records').select('id, path, status').single();
    assert.ifError(waiting.error);
    assert.deepEqual(waiting.data, pending.data);
    await logout(page);
    activeAccount = 'A-return';
    await login(page, accounts[0]);
    await expect(imageSync).toContainText('已同步 1 张原图', { timeout: 30000 });
    assert.equal(await profile(page), ownerProfile);
    assert.deepEqual(posts, ['A']);
    assert.deepEqual(heads, ['A-return']);
    assert.deepEqual(patches, [
      ['A', '0'],
      ['A-return', '6291456']
    ]);
    assert.equal(sessions.size, 1);

    const record = await owner.from('media_file_records').select('id, path, status').single();
    assert.ifError(record.error);
    assert.deepEqual(record.data, { ...pending.data, status: 'uploaded' });
    const original = await owner.storage.from('aiao-media-images').download(record.data.path);
    assert.ifError(original.error);
    const bytes = Buffer.from(await original.data.arrayBuffer());
    assert.equal(bytes.length, png.length);
    assert.equal(createHash('sha256').update(bytes).digest('hex'), createHash('sha256').update(png).digest('hex'));
  } finally {
    release.resolve();
    await context.close();
  }
}
