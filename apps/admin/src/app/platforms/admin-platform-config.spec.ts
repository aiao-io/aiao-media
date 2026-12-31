import { TestBed } from '@angular/core/testing';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { ProductRequestError, type ProductClient } from '../product-client';
import { AdminPlatformConfigComponent } from './admin-platform-config';

afterEach(() => TestBed.resetTestingModule());

type PlatformClient = Pick<ProductClient, 'platformConfiguration' | 'savePlatformCapability' | 'savePlatformCatalog'>;

async function render(client: Partial<PlatformClient>) {
  const fixture = TestBed.createComponent(AdminPlatformConfigComponent);
  fixture.componentRef.setInput('client', client);
  fixture.autoDetectChanges();
  const root: HTMLElement = fixture.nativeElement;
  const button = (label: string) => {
    const found = Array.from(root.querySelectorAll('button')).find(item => item.textContent?.trim() === label);
    expect(found, label).toBeDefined();
    return found!;
  };
  await fixture.whenStable();
  await vi.waitFor(() => {
    fixture.detectChanges();
    expect(root.querySelector('textarea')).not.toBeNull();
  });
  const enter = (name: string, value: string) => {
    const field = root.querySelector<HTMLTextAreaElement>(`textarea[name="${name}"]`)!;
    field.value = value;
    field.dispatchEvent(new Event('input'));
  };
  return { fixture, root, button, enter };
}

it('按模型和媒体能力核对整份替换，取消保留输入，确认才提交预览的修订', async () => {
  const capability = { providerInstanceId: 'demo', providerRevision: 1, modelId: 'voice', operation: 'text-to-speech' };
  const catalog = { revision: 7, models: [{ id: 'keep' }, { id: 'remove' }], capabilities: [capability] };
  const platformConfiguration = vi.fn(async () => catalog);
  const savePlatformCatalog = vi.fn(async () => ({ revision: 8 }));
  const { fixture, root, button, enter } = await render({ platformConfiguration, savePlatformCatalog });
  const models = [{ id: 'keep', apiKey: 'private-test-key' }, { id: 'add' }];
  enter('modelsJson', JSON.stringify(models));
  enter('capabilitiesJson', '[]');
  button('预览变更').click();
  await fixture.whenStable();
  const preview = root.querySelector('[aria-label="目录变更预览"]')!;
  expect(preview.textContent).toMatch(/新增[^]*add/);
  expect(preview.textContent).toMatch(/保留[^]*keep/);
  expect(preview.textContent).toMatch(/移除[^]*remove/);
  expect(preview.textContent).toContain('voice');
  expect(preview.textContent).not.toContain('private-test-key');
  button('返回编辑').click();
  await fixture.whenStable();
  expect(savePlatformCatalog).not.toHaveBeenCalled();
  expect(root.querySelector<HTMLTextAreaElement>('textarea')?.value).toBe(JSON.stringify(models));
  button('预览变更').click();
  await fixture.whenStable();
  button('确认保存并启用').click();
  await fixture.whenStable();
  expect(savePlatformCatalog).toHaveBeenCalledExactlyOnceWith(7, expect.any(String), { models, capabilities: [] });
});

it('图片目录为空时可以只粘贴 MiniMax 配置并预览', async () => {
  const platformConfiguration = vi.fn(async () => ({ revision: 0, models: [], capabilities: [] }));
  const { root, fixture, button, enter } = await render({ platformConfiguration });
  const config = readFileSync(resolve(import.meta.dirname, '../../../../api/examples/minimax-tts.json'), 'utf8');
  enter('capabilitiesJson', config);
  button('预览变更').click();
  await fixture.whenStable();
  expect(root.querySelector('[role="alert"]')?.textContent).toBeUndefined();
  expect(root.querySelector('[aria-label="目录变更预览"]')?.textContent).toContain('minimax-speech-hd');
  expect(platformConfiguration).toHaveBeenCalledTimes(1);
});

it('只编辑媒体目录时预览保留图片模型，保存时只提交媒体目录内容', async () => {
  const catalog = { revision: 1, models: [{ id: 'existing', credentialsConfigured: true }], capabilities: [] };
  const savePlatformCatalog = vi.fn(async () => ({ revision: 2 }));
  const { root, fixture, button, enter } = await render({
    platformConfiguration: async () => catalog,
    savePlatformCatalog
  });
  const config = readFileSync(resolve(import.meta.dirname, '../../../../api/examples/minimax-tts.json'), 'utf8');
  enter('capabilitiesJson', config);
  button('预览变更').click();
  await fixture.whenStable();
  expect(root.querySelector('[aria-label="目录变更预览"]')?.textContent).toMatch(/保留[^]*existing[^]*移除（0）/);
  button('确认保存并启用').click();
  await fixture.whenStable();
  expect(savePlatformCatalog).toHaveBeenCalledExactlyOnceWith(1, expect.any(String), {
    models: null,
    capabilities: JSON.parse(config)
  });
});

it.each([
  ['  ', '', '请至少填写一份目录'],
  ['{}', '[]', '图片模型 JSON 必须是数组'],
  ['{', '[]', '图片模型 JSON 有语法错误'],
  ['[]', '[{"apiKey":"fixture-key",}]', 'ASR / TTS / 音乐 / 视频 JSON 有语法错误'],
  ['[null]', '[]', '平台配置目录无效'],
  ['[{}]', '[]', '每个图片模型都需要填写 id'],
  ['[{"id":"same"},{"id":"same"}]', '[]', '重复'],
  ['[]', '[{}]', '每项媒体能力都需要填写'],
  ['[{"id":"a","baseUrl":"https://203.0.113.7/v1"}]', '[]', '图片模型 JSON 里的供应商地址'],
  ['[]', '[{"baseUrl":"https://gateway/v1","apiKey":"fixture-key"}]', '不能是 IP']
])('无效输入不能进入保存步骤 %s %s', async (models, capabilities, reason) => {
  const platformConfiguration = vi.fn(async () => ({ revision: 0, models: [], capabilities: [] }));
  const { fixture, root, button, enter } = await render({ platformConfiguration });
  enter('modelsJson', models);
  enter('capabilitiesJson', capabilities);
  button('预览变更').click();
  await fixture.whenStable();
  const error = root.querySelector('[role="alert"]')?.textContent;
  expect(error).toContain(reason);
  expect(error).not.toContain('fixture-key');
  expect(root.querySelector('[aria-label="目录变更预览"]')).toBeNull();
  expect(platformConfiguration).toHaveBeenCalledTimes(1);
});

it('版本冲突后保留输入并重新读取，在新目录上重新核对移除项', async () => {
  let revision = 1;
  const { root, fixture, button, enter } = await render({
    platformConfiguration: async () => ({
      revision,
      models: revision === 1 ? [] : [{ id: 'other-admin-model' }],
      capabilities: []
    }),
    savePlatformCatalog: async () => {
      revision = 2;
      throw new ProductRequestError(409, '版本冲突');
    }
  });
  enter('modelsJson', '[]');
  enter('capabilitiesJson', '[]');
  button('预览变更').click();
  await fixture.whenStable();
  button('确认保存并启用').click();
  await vi.waitFor(() => {
    fixture.detectChanges();
    expect(root.querySelector('[role="alert"]')?.textContent).toContain('配置版本已变化');
  });
  expect(button('预览变更').disabled).toBe(true);
  button('重新读取').click();
  await vi.waitFor(() => {
    fixture.detectChanges();
    expect(button('预览变更').disabled).toBe(false);
  });
  button('预览变更').click();
  await fixture.whenStable();
  expect(root.querySelector('[aria-label="目录变更预览"]')?.textContent).toMatch(/移除[^]*other-admin-model/);
});

it('保存回执成功但重新读取失败时提示重新读取，避免重复提交', async () => {
  const platformConfiguration = vi
    .fn()
    .mockResolvedValueOnce({ revision: 0, models: [], capabilities: [] })
    .mockRejectedValueOnce(new Error('目录读取失败'));
  const savePlatformCatalog = vi.fn(async () => ({ revision: 1 }));
  const { root, fixture, button, enter } = await render({ platformConfiguration, savePlatformCatalog });
  enter('modelsJson', '[]');
  enter('capabilitiesJson', '[]');
  button('预览变更').click();
  await fixture.whenStable();
  button('确认保存并启用').click();
  await vi.waitFor(() => {
    fixture.detectChanges();
    expect(root.querySelector('[role="status"]')?.textContent).toContain('已保存，但目录刷新失败');
  });
  expect(root.querySelector('[role="alert"]')?.textContent).toContain('目录读取失败');
  expect(button('预览变更').disabled).toBe(true);
  expect(platformConfiguration).toHaveBeenCalledTimes(2);
  expect(savePlatformCatalog).toHaveBeenCalledTimes(1);
});

it('首次读取的目录缺少修订号时阻止预览，重新读取成功后可以核对', async () => {
  const platformConfiguration = vi
    .fn()
    .mockResolvedValueOnce({ models: [], capabilities: [] })
    .mockResolvedValueOnce({ revision: 3, models: [{ id: 'current' }], capabilities: [] });
  const { root, fixture, button, enter } = await render({ platformConfiguration });
  expect(root.querySelector('[role="alert"]')?.textContent).toContain('平台配置回执无效');
  expect(button('预览变更').disabled).toBe(true);
  button('重新读取').click();
  await vi.waitFor(() => {
    fixture.detectChanges();
    expect(button('预览变更').disabled).toBe(false);
  });
  enter('modelsJson', '[]');
  enter('capabilitiesJson', '[]');
  button('预览变更').click();
  await fixture.whenStable();
  expect(root.querySelector('[aria-label="目录变更预览"]')?.textContent).toMatch(/移除[^]*current/);
});

it('已有 TTS 时单独新增 ASR，改积分保留密钥，确认删除只提交目标身份', async () => {
  const storedTts = {
    modelId: 'minimax-speech-hd',
    operation: 'text-to-speech',
    label: '已有 MiniMax 配音',
    credentialsConfigured: true
  };
  const catalog = { revision: 3, models: [], capabilities: [storedTts] as Record<string, unknown>[] };
  const commands: Record<string, unknown>[] = [];
  const savePlatformCapability: PlatformClient['savePlatformCapability'] = async (revision, _requestId, change) => {
    expect(revision).toBe(catalog.revision);
    const { action, entry } = change;
    const target = {
      providerInstanceId: '20000000-0000-4000-8000-000000000002',
      providerRevision: action === 'delete' ? 2 : 1,
      modelId: 'asr-1.0',
      operation: 'speech-to-text'
    };
    if (action === 'create') {
      expect(Boolean(entry['apiKey'])).toBe(true);
      expect('providerInstanceId' in entry || 'providerRevision' in entry).toBe(false);
      expect(entry['input']).toEqual({ mediaTypes: ['audio/wav'], maxBytes: 16 * 1024 * 1024, maxDurationMs: 500000 });
      const { label, kind, credits, input, parameters, output } = entry;
      catalog.capabilities.push({
        ...target,
        label,
        kind,
        credits,
        input,
        parameters,
        output,
        credentialsConfigured: true
      });
    } else {
      expect(entry['target']).toEqual(target);
      if (action === 'update') {
        expect(entry['changes']).toEqual({ credits: 5 });
        Object.assign(catalog.capabilities[1], { credits: 5, providerRevision: 2 });
      } else {
        expect(action).toBe('delete');
        expect(entry).not.toHaveProperty('changes');
        catalog.capabilities.pop();
      }
    }
    commands.push({ action });
    return { revision: ++catalog.revision };
  };
  const { fixture, root, button } = await render({
    platformConfiguration: async () => structuredClone(catalog),
    savePlatformCapability
  });
  const settle = async () => {
    await fixture.whenStable();
    fixture.detectChanges();
  };
  button('新增能力').click();
  await settle();
  const fill = (input: HTMLInputElement, value: string) => {
    input.value = value;
    input.dispatchEvent(new Event('input'));
    input.dispatchEvent(new Event('change'));
  };
  expect(root.querySelector<HTMLInputElement>('[name="upstreamModel"]')?.value).toBe('asr-1.0');
  expect(root.querySelector<HTMLInputElement>('[name="providerPath"]')?.value).toBe('/speech_to_text');
  fill(root.querySelector<HTMLInputElement>('input[type=password]')!, crypto.randomUUID());
  button('保存能力').click();
  await settle();
  expect(commands.map(value => value['action'])).toEqual(['create']);
  button('重新读取').click();
  await settle();
  const asrRow = () => Array.from(root.querySelectorAll('tr')).find(row => row.textContent?.includes('asr-1.0'))!;
  asrRow().querySelector<HTMLButtonElement>('button')!.click();
  await settle();
  expect(root.textContent).toContain('密钥已配置');
  expect(root.querySelector('input[type=password]')).toBeNull();
  const field = Array.from(root.querySelectorAll('fieldset')).find(item =>
    item.querySelector('legend')?.textContent?.includes('每次积分')
  )!;
  fill(field.querySelector('input')!, '5');
  button('保存能力').click();
  await settle();
  expect(commands.map(value => value['action'])).toEqual(['create', 'update']);
  asrRow().querySelectorAll<HTMLButtonElement>('button')[1].click();
  await settle();
  expect(commands).toHaveLength(2);
  button('确认删除').click();
  await settle();
  expect(commands.map(value => value['action'])).toEqual(['create', 'update', 'delete']);
  expect(asrRow()).toBeUndefined();
  expect(root.querySelector('table')?.textContent).toContain('minimax-speech-hd');
});

it('单条删除回执丢失时，重试沿用原请求 ID；遇到冲突须重新读取', async () => {
  const row = { providerInstanceId: 'demo', providerRevision: 1, modelId: 'voice', operation: 'text-to-speech' };
  const catalog = { revision: 1, models: [], capabilities: [row] };
  const ids: string[] = [];
  const { fixture, root, button } = await render({
    platformConfiguration: async () => catalog,
    savePlatformCapability: async (_revision, requestId) => {
      ids.push(requestId);
      if (ids.length === 1) throw new Error('连接中断');
      throw new ProductRequestError(409, '冲突');
    }
  });
  button('删除').click();
  await fixture.whenStable();
  button('确认删除').click();
  await fixture.whenStable();
  expect(root.querySelector('[role=alert]')?.textContent).toContain('重试');
  button('确认删除').click();
  await fixture.whenStable();
  expect(ids).toHaveLength(2);
  expect(ids[1]).toBe(ids[0]);
  expect(root.querySelector('[role=alert]')?.textContent).toContain('重新读取');
  expect(button('新增能力').disabled).toBe(true);
  button('重新读取').click();
  await fixture.whenStable();
  expect(button('新增能力').disabled).toBe(false);
});

it('未修正的小数积分不能按旧积分保存，改成整数后可重试', async () => {
  let writes = 0;
  const catalog = { revision: 0, models: [], capabilities: [] };
  const { fixture, root, button } = await render({
    platformConfiguration: async () => catalog,
    savePlatformCapability: async () => {
      writes++;
      return { revision: 1 };
    }
  });
  button('新增能力').click();
  await fixture.whenStable();
  const key = root.querySelector<HTMLInputElement>('input[type=password]')!;
  key.value = crypto.randomUUID();
  key.dispatchEvent(new Event('input'));
  const field = Array.from(root.querySelectorAll('fieldset')).find(
    item => item.querySelector('legend')?.textContent?.includes('每次积分') && item.classList.contains('fieldset')
  )!;
  const credits = field.querySelector('input')!;
  credits.value = '1.5';
  credits.dispatchEvent(new Event('input', { bubbles: true }));
  button('保存能力').click();
  await fixture.whenStable();
  expect(writes).toBe(0);
  expect(root.querySelector('[role=alert]')?.textContent).toContain('每次积分');
  credits.value = '3';
  credits.dispatchEvent(new Event('input', { bubbles: true }));
  button('保存能力').click();
  await fixture.whenStable();
  expect(writes).toBe(1);
});

it('单条能力的供应商地址要写公网域名，写成带端口、IP 或内网名时不提交', async () => {
  const savePlatformCapability = vi.fn(async () => ({ revision: 1 }));
  const { fixture, root, button } = await render({
    platformConfiguration: async () => ({ revision: 0, models: [], capabilities: [] }),
    savePlatformCapability
  });
  button('新增能力').click();
  await fixture.whenStable();
  const fill = (name: string, value: string) => {
    const field = root.querySelector<HTMLInputElement>(name)!;
    field.value = value;
    field.dispatchEvent(new Event('input'));
  };
  fill('input[type=password]', crypto.randomUUID());
  for (const address of ['https://api.example.test:8443/v1', 'https://203.0.113.7/v1', 'https://nas.local/v1']) {
    fill('[name="providerBase"]', address);
    button('保存能力').click();
    await fixture.whenStable();
    expect(root.querySelector('[role=alert]')?.textContent, address).toContain('不能是 IP');
  }
  expect(savePlatformCapability).not.toHaveBeenCalled();
  fill('[name="providerBase"]', 'https://api.example.test/v1/');
  button('保存能力').click();
  await fixture.whenStable();
  expect(savePlatformCapability).toHaveBeenCalledOnce();
});

it('MiniMax 转写接口路径带末尾斜杠时照样限制 500 秒，并按去掉末尾斜杠的路径保存', async () => {
  const entries: Record<string, unknown>[] = [];
  const catalog = { revision: 0, models: [], capabilities: [] };
  const { fixture, root, button } = await render({
    platformConfiguration: async () => catalog,
    savePlatformCapability: async (_revision, _requestId, change) => {
      entries.push(change.entry);
      return { revision: 1 };
    }
  });
  button('新增能力').click();
  await fixture.whenStable();
  const type = (input: HTMLInputElement, value: string) => {
    input.value = value;
    input.dispatchEvent(new Event('input', { bubbles: true }));
  };
  type(root.querySelector<HTMLInputElement>('[name="providerPath"]')!, '/speech_to_text/');
  type(root.querySelector<HTMLInputElement>('input[type=password]')!, crypto.randomUUID());
  const duration = Array.from(root.querySelectorAll('fieldset'))
    .find(item => item.querySelector('legend')?.textContent?.includes('输入时长上限'))!
    .querySelector('input')!;
  type(duration, '600000');
  button('保存能力').click();
  await fixture.whenStable();
  expect(entries).toHaveLength(0);
  expect(root.querySelector('[role=alert]')?.textContent).toContain('500 秒');
  type(duration, '500000');
  button('保存能力').click();
  await fixture.whenStable();
  expect(entries).toHaveLength(1);
  expect(entries[0]['path']).toBe('/speech_to_text');
});

it.each([
  ['重新读取', 401],
  ['重新读取', 403],
  ['删除', 401],
  ['删除', 403],
  ['整份保存', 403],
  ['保存之后的重新读取', 403]
])('%s得到 %i 时清空目录和编辑入口，并通知外壳重新核对角色', async (way, status) => {
  const refused = () => Promise.reject(new ProductRequestError(status, '账号或权限已失效，远程操作已暂停。'));
  const capability = { providerInstanceId: 'demo', providerRevision: 1, modelId: 'voice', operation: 'text-to-speech' };
  const platformConfiguration = vi.fn<() => Promise<unknown>>(async () => ({
    revision: 7,
    models: [{ id: 'image-model' }],
    capabilities: [capability]
  }));
  const saved = async () => ({ revision: 8 });
  const { fixture, root, button, enter } = await render({
    platformConfiguration,
    savePlatformCapability: way === '删除' ? refused : saved,
    savePlatformCatalog: way === '整份保存' ? refused : saved
  });
  const denied = vi.fn();
  fixture.componentInstance.denied.subscribe(denied);
  expect(root.querySelector('table')?.textContent).toContain('voice');
  if (way !== '删除' && way !== '整份保存') platformConfiguration.mockImplementation(refused);
  if (way === '重新读取') button('重新读取').click();
  else if (way === '整份保存') {
    enter('modelsJson', '[]');
    button('预览变更').click();
    await fixture.whenStable();
    button('确认保存并启用').click();
  } else {
    button('删除').click();
    await fixture.whenStable();
    button('确认删除').click();
  }
  await fixture.whenStable();
  expect(root.querySelector('table')).toBeNull();
  expect(root.querySelector('[aria-label="目录变更预览"]')).toBeNull();
  expect(button('新增能力').disabled).toBe(true);
  expect(root.textContent).toContain(way === '保存之后的重新读取' ? '更改已保存' : '账号或权限已失效');
  expect(denied).toHaveBeenCalledOnce();
});
