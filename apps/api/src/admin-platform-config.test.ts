import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  manageAdminPlatformConfiguration,
  readAdminPlatformConfiguration,
  validatePlatformConfiguration
} from './admin-platform-config.ts';
import { ProductApiError, type BackendClient } from './product-http.ts';

const actor = '10000000-0000-4000-8000-000000000001';
const rows = (value: unknown): BackendClient => ({ call: async <T>() => value as T });
const unused: BackendClient = {
  call: async () => {
    throw new Error('不应调用后端');
  }
};
const put = (body: unknown, contentType = 'application/json') =>
  new Request('https://app.example.test/api/admin/platform-config', {
    method: 'PUT',
    headers: { 'content-type': contentType },
    body: JSON.stringify(body)
  });
const rejected = (status: number, pattern: RegExp) => (error: unknown) =>
  error instanceof ProductApiError && error.status === status && pattern.test(error.message);

test('读取后台平台配置：没有行时给出空目录', async () => {
  assert.deepEqual(await readAdminPlatformConfiguration(rows([])), { revision: 0, models: [], capabilities: [] });
});

test('读取后台平台配置：目录字段不是数组说明数据已损坏，报 502 而不是当成空目录', async () => {
  // 迁移 024 的 CHECK 约束保证两列都是 JSON 数组；读到别的形状只能是数据损坏，不能悄悄换成空目录。
  for (const row of [
    { revision: 3, models: 'broken', capabilities: [] },
    { revision: 3, models: [], capabilities: null }
  ])
    await assert.rejects(readAdminPlatformConfiguration(rows([row])), rejected(502, /不可读/), JSON.stringify(row));
});

test('读取后台平台配置：后端返回不是单行数组时报 502，不猜测数据', async () => {
  await assert.rejects(readAdminPlatformConfiguration(rows({ revision: 1 })), rejected(502, /不可读/));
  await assert.rejects(
    readAdminPlatformConfiguration(rows([{ revision: 1 }, { revision: 2 }])),
    rejected(502, /不可读/)
  );
});

test('后台平台配置的 GET 走读取，其它方法一律 405', async () => {
  const read = await manageAdminPlatformConfiguration(
    new Request('https://app.example.test/api/admin/platform-config'),
    rows([]),
    actor
  );
  assert.deepEqual(read, { revision: 0, models: [], capabilities: [] });
  await assert.rejects(
    manageAdminPlatformConfiguration(
      new Request('https://app.example.test/api/admin/platform-config', { method: 'DELETE' }),
      unused,
      actor
    ),
    rejected(405, /只支持读取或保存/)
  );
});

test('保存平台配置前拒绝无效版本、无效请求号和两份目录都留空', async () => {
  const requestId = crypto.randomUUID();
  for (const value of [
    { revision: -1, requestId, models: [], capabilities: [] },
    { revision: 1.5, requestId, models: [], capabilities: [] },
    { revision: 0, requestId: 'not-a-uuid', models: [], capabilities: [] }
  ])
    await assert.rejects(manageAdminPlatformConfiguration(put(value), unused, actor), rejected(400, /版本无效/));
  await assert.rejects(
    manageAdminPlatformConfiguration(put({ revision: 0, requestId, models: null, capabilities: null }), unused, actor),
    rejected(400, /至少填写一份目录/)
  );
});

test('平台目录必须是有上限的数组，条目必须带供应商地址、上游模型和非空 API Key', () => {
  assert.throws(() => validatePlatformConfiguration('x', []), rejected(400, /models 无效/));
  assert.throws(
    () =>
      validatePlatformConfiguration(
        Array.from({ length: 21 }, () => ({})),
        []
      ),
    rejected(400, /models 无效/)
  );
  assert.throws(() => validatePlatformConfiguration([], {}), rejected(400, /capabilities 无效/));
  assert.throws(() => validatePlatformConfiguration([null], []), rejected(400, /models 无效/));
  assert.throws(() => validatePlatformConfiguration([[]], []), rejected(400, /models 无效/));
  const entry = { baseUrl: 'https://images.example.test/v1', model: 'm', apiKey: 'k' };
  for (const broken of [
    { ...entry, baseUrl: 1 },
    { ...entry, model: undefined },
    { ...entry, apiKey: '  ' },
    { ...entry, secret: 'legacy' }
  ])
    assert.throws(() => validatePlatformConfiguration([broken], []), rejected(400, /必须填写供应商地址/));
  assert.throws(
    () => validatePlatformConfiguration([], [{ ...entry, operation: 'not-a-capability' }]),
    rejected(400, /校验失败/)
  );
  assert.deepEqual(validatePlatformConfiguration([], []), { revision: 1, models: [], capabilities: [] });
});
