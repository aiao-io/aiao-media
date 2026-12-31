import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { manageAdminPlatformConfiguration, validatePlatformConfiguration } from './admin-platform-config.ts';
import { mediaCapabilityCatalog } from './media-capabilities.ts';
import {
  platformConfigurationEnvironment,
  publicPlatformConfiguration,
  readPlatformConfiguration,
  type PlatformConfigurationDocument
} from './platform-config.ts';
import { ProductApiError, type BackendClient, type BackendOptions } from './product-http.ts';
import type { WorkerEnv } from './worker-env.ts';

const document: PlatformConfigurationDocument = {
  revision: 7,
  models: [
    {
      id: 'image-default',
      name: '平台图片',
      baseUrl: 'https://images.example.test/v1',
      model: 'image-upstream',
      apiKey: 'image-secret',
      credits: 2
    }
  ],
  capabilities: [
    {
      providerInstanceId: '10000000-0000-4000-8000-000000000001',
      providerRevision: 1,
      kind: 'audio',
      operation: 'text-to-speech',
      modelId: 'tts-default',
      protocol: 'openai',
      baseUrl: 'https://audio.example.test/v1',
      model: 'tts-upstream',
      apiKey: 'tts-secret',
      input: { textMaxLength: 4000 },
      parameters: { languages: ['zh-CN'], voices: [{ id: 'alloy', label: 'Alloy' }], speeds: [1] },
      output: { mediaTypes: ['audio/wav'], maxBytes: 8388608, maxDurationMs: 120000 }
    }
  ]
};

test('只在内网有效的供应商地址存不进来，已经存着的运行时也不用', () => {
  const [speech] = JSON.parse(readFileSync(new URL('../examples/minimax-tts.json', import.meta.url), 'utf8'));
  const entries = (baseUrl: string) => [{ ...speech, apiKey: 'tts-secret', baseUrl }];
  const save = (baseUrl: string) => validatePlatformConfiguration([], entries(baseUrl));
  const read = (baseUrl: string) =>
    mediaCapabilityCatalog(
      platformConfigurationEnvironment({}, { revision: 7, models: [], capabilities: entries(baseUrl) })
    );
  const refused = (status: number) => (error: unknown) => error instanceof ProductApiError && error.status === status;
  for (const baseUrl of ['https://audio.example.test/v1', 'https://audio.example.test:443/v1/']) {
    assert.equal(save(baseUrl).capabilities.length, 1);
    assert.equal(read(baseUrl).capabilities.length, 1);
  }
  for (const baseUrl of [
    'https://audio.example.test:8443/v1',
    'https://203.0.113.7/v1',
    'https://[::1]/v1',
    'https://gateway/v1',
    'https://localhost/v1',
    'https://audio.local/v1',
    'https://audio.internal/v1'
  ]) {
    assert.throws(() => save(baseUrl), refused(400), baseUrl);
    assert.throws(() => read(baseUrl), refused(503), baseUrl);
  }
});

test('后台配置转换为 Worker 私有运行时环境并覆盖旧允许列表', () => {
  const environment = platformConfigurationEnvironment(
    { ALLOWED_PROVIDER_BASE_URLS: '["https://old.example.test"]' },
    document
  );
  const models = JSON.parse(environment.MEDIA_PLATFORM_MODELS ?? 'null');
  const capabilities = JSON.parse(environment.MEDIA_PLATFORM_CAPABILITIES ?? 'null');
  assert.equal(environment.MEDIA_RUNTIME_MODEL_0, 'image-secret');
  assert.equal(environment.MEDIA_RUNTIME_CAPABILITY_0, 'tts-secret');
  assert.equal(models[0].secret, 'MEDIA_RUNTIME_MODEL_0');
  assert.equal(models[0].apiKey, undefined);
  assert.equal(capabilities.capabilities[0].secret, 'MEDIA_RUNTIME_CAPABILITY_0');
  assert.equal(capabilities.capabilities[0].apiKey, undefined);
  assert.deepEqual(JSON.parse(environment.ALLOWED_PROVIDER_BASE_URLS ?? 'null'), [
    'https://images.example.test/v1',
    'https://audio.example.test/v1'
  ]);
});

test('公开平台摘要移除地址、上游型号、路径和凭据', () => {
  const value = publicPlatformConfiguration(document);
  const text = JSON.stringify(value);
  assert.equal(value.revision, 7);
  assert.equal(value.models[0].credentialsConfigured, true);
  assert.equal(value.capabilities[0].credentialsConfigured, true);
  for (const privateValue of [
    'images.example.test',
    'audio.example.test',
    'image-upstream',
    'tts-upstream',
    'image-secret',
    'tts-secret'
  ])
    assert.equal(text.includes(privateValue), false, privateValue);
});

test('Supabase 已配置时缺少 service role 不回退本地平台环境', async () => {
  const environment: WorkerEnv = {
    MEDIA_SUPABASE_URL: 'https://account.example.test',
    MEDIA_SUPABASE_ANON_KEY: 'fixture-anon',
    MEDIA_PLATFORM_MODELS: JSON.stringify([{ id: 'local-only' }])
  };
  await assert.rejects(readPlatformConfiguration(environment), /平台配置服务未配置/);
});

test('从 Supabase 服务端表读取平台配置', async context => {
  context.mock.method(globalThis, 'fetch', async (input: string | URL) => {
    assert.equal(new URL(input).pathname, '/rest/v1/media_platform_configuration');
    return Response.json([
      { revision: document.revision, models: document.models, capabilities: document.capabilities }
    ]);
  });
  const value = await readPlatformConfiguration({
    MEDIA_SUPABASE_URL: 'https://account.example.test',
    MEDIA_SUPABASE_ANON_KEY: 'fixture-anon',
    MEDIA_SUPABASE_SERVICE_ROLE_KEY: 'fixture-service'
  });
  assert.deepEqual(value, document);
});

test('后台保存通过 Supabase REST RPC 保留留空的目录', async () => {
  let call: { path: string; options: BackendOptions } | undefined;
  const client: BackendClient = {
    call: async <T>(path: string, options: BackendOptions = {}) => {
      call = { path, options };
      return { revision: 1, modelCount: 0, capabilityCount: 0 } as T;
    }
  };
  await manageAdminPlatformConfiguration(
    new Request('https://app.example.test/api/admin/platform-config', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ revision: 0, requestId: crypto.randomUUID(), models: null, capabilities: [] })
    }),
    client,
    '10000000-0000-4000-8000-000000000001'
  );
  assert.equal(call?.path, '/rest/v1/rpc/media_admin_platform_configuration');
  assert.equal(call?.options['method'], 'POST');
  assert.deepEqual((call?.options.payload as Record<string, unknown>).p_models, null);
});

test('服务端表的平台配置行形状不对时报错，不猜测数据', async context => {
  const environment: WorkerEnv = {
    MEDIA_SUPABASE_URL: 'https://account.example.test',
    MEDIA_SUPABASE_ANON_KEY: 'fixture-anon',
    MEDIA_SUPABASE_SERVICE_ROLE_KEY: 'fixture-service'
  };
  for (const [rows, message] of [
    [{ revision: 1 }, /不可读/],
    [[{}, {}], /不可读/],
    [['row'], /记录无效/],
    [[{ revision: -1, models: [], capabilities: [] }], /修订号无效/],
    [[{ revision: 1, models: 'broken', capabilities: [] }], /models 必须是数组/],
    [[{ revision: 1, models: [], capabilities: {} }], /capabilities 必须是数组/]
  ] as const) {
    context.mock.method(globalThis, 'fetch', async () => Response.json(rows));
    await assert.rejects(readPlatformConfiguration(environment), message, JSON.stringify(rows));
  }
});

test('本地平台环境：目录必须是 JSON 数组，能力目录也接受带 capabilities 字段的对象', async () => {
  await assert.rejects(readPlatformConfiguration({ MEDIA_PLATFORM_MODELS: 'not json' }), /models 必须是数组/);
  await assert.rejects(
    readPlatformConfiguration({ MEDIA_PLATFORM_CAPABILITIES: JSON.stringify({ items: [] }) }),
    /capabilities 必须是数组/
  );
  assert.deepEqual(
    await readPlatformConfiguration({ MEDIA_PLATFORM_CAPABILITIES: JSON.stringify({ capabilities: [] }) }),
    { revision: 1, models: [], capabilities: [] }
  );
  assert.deepEqual(await readPlatformConfiguration({}), { revision: 1, models: [], capabilities: [] });
});
