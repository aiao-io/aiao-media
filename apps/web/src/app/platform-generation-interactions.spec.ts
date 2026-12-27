import type { CreditSnapshot, PlatformModel } from '@aiao-media/api-contracts';
import { validatePlatformModels } from '@aiao-media/api-contracts';
import { TestBed } from '@angular/core/testing';
import { webcrypto } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LocalMediaStore } from '../local-data/index';
import { LocalMediaError } from '../local-data/local-media-error';
import { LocalImageMvp } from './local-image-mvp';
import { plainPrompt } from './prompts/prompt-state';
import * as relay from './relay-task-client';
import type { ProductAuthorization } from './supabase-auth';
import { cacheFixtureCatalog } from './template-catalog.fixture';

const owner = '10000000-0000-4000-8000-000000000001';
const model: PlatformModel = { id: 'standard', name: '平台生图', credits: 3, protocol: 'openai' };
const snapshot = (available = 10): CreditSnapshot => ({
  account: { balance: available, reserved: 0, available },
  entries: []
});
const access: ProductAuthorization = {
  config: { url: 'https://account.example', anonKey: 'sb_publishable_fixture' },
  userId: owner,
  session: {
    access_token: 'fixture-platform-session',
    refresh_token: 'fixture-refresh',
    expires_in: 3600,
    token_type: 'bearer',
    user: { id: owner, aud: 'authenticated', app_metadata: {}, user_metadata: {}, created_at: '2026-11-13T00:00:00Z' }
  }
};
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(yes => {
    resolve = yes;
  });
  return { promise, resolve };
}
const originalInert = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'inert');
const originalShowModal = Object.getOwnPropertyDescriptor(HTMLDialogElement.prototype, 'showModal');
beforeAll(() => {
  Object.defineProperty(HTMLElement.prototype, 'inert', { value: false, writable: true, configurable: true });
  Object.defineProperty(HTMLDialogElement.prototype, 'showModal', { value: vi.fn(), configurable: true });
});
afterAll(() => {
  if (originalShowModal) Object.defineProperty(HTMLDialogElement.prototype, 'showModal', originalShowModal);
  else Reflect.deleteProperty(HTMLDialogElement.prototype, 'showModal');
  if (originalInert) Object.defineProperty(HTMLElement.prototype, 'inert', originalInert);
  else Reflect.deleteProperty(HTMLElement.prototype, 'inert');
});
beforeEach(() => {
  vi.spyOn(LocalImageMvp.prototype, 'ngOnInit').mockImplementation(() => undefined);
  vi.stubGlobal('crypto', webcrypto);
  vi.stubGlobal('fetch', vi.fn());
  vi.stubGlobal('navigator', {
    userAgent: navigator.userAgent,
    locks: { request: vi.fn(async (_name, _options, callback) => callback({ mode: 'exclusive' })) }
  });
  vi.spyOn(window, 'scrollTo').mockImplementation(() => undefined);
  vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:platform-image');
  vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);
  vi.spyOn(relay, 'deleteRelayTask').mockResolvedValue(true);
});
afterEach(() => {
  TestBed.resetTestingModule();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
});
function rig(signedIn = true) {
  const fixture = TestBed.createComponent(LocalImageMvp),
    component = fixture.componentInstance;
  const preferences = new Map<string, { payload: string; revision: number }>();
  const savePreferences = vi.fn(async (changes: Parameters<LocalMediaStore['savePreferences']>[0]) =>
    changes.map(change => {
      const revision = (preferences.get(change.key)?.revision ?? 0) + 1;
      preferences.set(change.key, { payload: change.payload, revision });
      return revision;
    })
  );
  const store = {
    preference: vi.fn(async (key: string) => preferences.get(key) ?? null),
    savePreferences,
    savePreference: vi.fn(
      async (key: string, payload: string, revision: number | null) =>
        (await savePreferences([{ key, payload, revision }]))[0]
    ),
    collection: vi.fn(async () =>
      JSON.parse(preferences.get('tasks-v1')?.payload ?? '[]').map((task: { id: string }) => ({
        sourceId: task.id,
        payload: JSON.stringify(task)
      }))
    ),
    saveResult: vi.fn(async () => undefined),
    close: vi.fn(async () => undefined)
  };
  Object.assign(component, { store, profileId: owner });
  component.models.set(validatePlatformModels({ models: [model] }));
  component.modelId.set(model.id);
  component.localStatus.set('ready');
  component.editorReady.set(true);
  component.promptState.set(plainPrompt('测试图片'));
  component.view.set('studio');
  if (signedIn) {
    component.authStatus.set('signed-in');
    component.targetKind.set('platform');
    component.authUser.set({ id: owner, email: 'fixture@example.test' });
  }
  const credits = vi.spyOn(component.adminApi, 'credits').mockResolvedValue(snapshot());
  const authorize = vi.spyOn(component.adminApi, 'authorization').mockResolvedValue(access);
  const run = vi.spyOn(relay, 'runRelayTask').mockResolvedValue(new Blob(['verified-image'], { type: 'image/png' }));
  const element: HTMLElement = fixture.nativeElement;
  const render = () => {
    fixture.detectChanges();
    return element.textContent ?? '';
  };
  return { fixture, component, store, preferences, credits, authorize, run, element, render };
}

describe('平台生图交互', () => {
  it('平台账号尚未配置时在创作页显示错误，不静默丢失登录点击', async () => {
    const r = rig(false);
    await r.component.openGenerationAccount();
    expect(r.component.error()).toContain('平台账号服务尚未启用');
    expect(r.run).not.toHaveBeenCalled();
  });
  it('离开媒体页时上传的音频就没了：回来不再显示文件名，去统一登录也不会问它', async () => {
    const r = rig();
    r.component.view.set('asr');
    r.render();
    r.component.mediaAudio.set('speech.wav');
    r.component.view.set('tts');
    r.render();
    expect(r.component.mediaAudio()).toBe('speech.wav');
    r.component.view.set('studio');
    r.render();
    expect(r.component.mediaAudio()).toBe('');
  });
  it('模型目录后发请求先完成时保留最新目录', async () => {
    const r = rig(),
      old = deferred<Response>();
    vi.mocked(fetch)
      .mockReturnValueOnce(old.promise)
      .mockResolvedValueOnce(Response.json({ models: [{ ...model, id: 'latest' }] }));
    const loading = r.component.refreshModels();
    await r.component.refreshModels();
    old.resolve(Response.json({ models: [model] }));
    await loading;
    expect(r.component.modelId()).toBe('latest');
  });
  it('查余额期间账号变化时不使用前一账号余额接单', async () => {
    const r = rig(),
      old = deferred<CreditSnapshot>();
    r.credits.mockReturnValueOnce(old.promise);
    const generating = r.component.generate();
    r.component.authUser.set({ id: 'another-user', email: null });
    r.authorize.mockResolvedValue({ ...access, userId: 'another-user' });
    old.resolve(snapshot());
    await generating;
    expect(r.run).not.toHaveBeenCalled();
    expect(r.component.error()).toContain('账号已变化');
  });

  it('创作和设置显示平台模型与额度，不再渲染供应商、Key 或直连表单', () => {
    const r = rig();
    expect(r.render()).toContain('3 积分 / 张');
    expect(r.element.querySelector('#selected-model')).not.toBeNull();
    expect(r.element.querySelector('#provider-key, #provider-base, #provider-mode, #key-prompt-input')).toBeNull();
    r.component.view.set('providers');
    expect(r.render()).toContain('平台生图与积分');
    expect(r.element.querySelector('#provider-name, #provider-model, #provider-key')).toBeNull();
    expect(r.render()).not.toContain('浏览器直连');
  });
  it('连按两次提交的组合键只提交一次；没写提示词、有任务在跑时不提交', async () => {
    const r = rig();
    r.component.promptState.set(plainPrompt('  '));
    await r.component.generate();
    expect(r.credits).not.toHaveBeenCalled();
    r.component.promptState.set(plainPrompt('窗边的猫'));
    await Promise.all([r.component.generate(), r.component.generate()]);
    expect(r.run).toHaveBeenCalledOnce();
  });
  it('未登录点击生成只打开平台账号入口，不写任务、不访问模型', async () => {
    const r = rig(false),
      login = vi.spyOn(r.component, 'openGenerationAccount').mockResolvedValue();
    r.render();
    r.component.editorReady.set(true);
    r.render();
    const button = r.element.querySelector<HTMLButtonElement>('.generate-button')!;
    expect(button.textContent).toContain('登录后生成');
    button.click();
    await vi.waitFor(() => expect(login).toHaveBeenCalledOnce());
    expect(r.run).not.toHaveBeenCalled();
    expect(r.store.savePreferences).not.toHaveBeenCalled();
  });
  it('切换型号只展示有效组合，清理参考图，不覆盖同画幅的较高分辨率', async () => {
    const r = rig();
    r.component.models.set(
      validatePlatformModels({
        models: [
          { ...model, sizes: ['1024x1024', '2048x2048'] },
          {
            ...model,
            id: 'editable',
            protocol: 'gemini',
            supportsImageEditing: true,
            imageOptions: [
              { aspectRatio: '1:1', resolution: '1K', outputSize: '1024x1024' },
              { aspectRatio: '1:1', resolution: '2K', outputSize: '2048x2048' },
              { aspectRatio: '16:9', resolution: '1K', outputSize: '1376x768' }
            ]
          }
        ]
      })
    );
    await r.component.chooseModel('editable');
    r.render();
    expect(r.element.querySelector('input[type=file][accept*="image/png"]')).not.toBeNull();
    r.component.setImageResolution('2K');
    r.component.setAspectRatioValue('16:9');
    expect(r.component.imageResolution()).toBe('1K');
    r.component.referenceImage.set(new File(['x'], 'test.png', { type: 'image/png' }));
    await r.component.chooseModel('standard');
    r.render();
    expect(r.component.referenceImage()).toBeNull();
    expect(r.element.querySelector('input[type=file][accept*="image/png"]')).toBeNull();
    r.component.setImageSize('2048x2048');
    expect(r.component.imageSize()).toBe('2048x2048');
  });
  it('余额不足时显示所需额度，不写任务或调用模型', async () => {
    const r = rig();
    r.credits.mockResolvedValue(snapshot(2));
    await r.component.generate();
    expect(r.component.error()).toContain('当前 2，本次最多需要 3，还差 1');
    expect(r.run).not.toHaveBeenCalled();
    expect(r.preferences.has('tasks-v1')).toBe(false);
  });
  it('数量按模型计价预检总积分，每张使用独立单图任务', async () => {
    const r = rig();
    r.component.models.set([
      {
        ...model,
        sizes: ['1024x1024'],
        aspectRatios: ['1:1'],
        resolutions: [],
        qualities: ['high'],
        complexities: ['high'],
        thinkingLevels: [],
        counts: [1, 2],
        supportsImageEditing: false
      }
    ]);
    await r.component.chooseModel('standard');
    r.component.setImageCount(2);
    expect(r.render()).toContain('✧ 生成图片 · 6 积分');
    r.component.editorReady.set(true);
    r.credits.mockResolvedValue(snapshot(5));
    await r.component.generate();
    expect(r.component.error()).toContain('当前 5，本次最多需要 6');
    expect(r.run).not.toHaveBeenCalled();
    expect(r.preferences.has('tasks-v1')).toBe(false);

    r.credits.mockResolvedValue(snapshot(6));
    r.run.mockImplementationOnce(async () => {
      r.component.imageQuality.set('low');
      return new Blob(['verified-image'], { type: 'image/png' });
    });
    await r.component.generate();
    expect(r.run).toHaveBeenCalledTimes(2);
    expect(r.run.mock.calls.map(([run]) => run.dispatch)).toEqual([
      expect.objectContaining({ size: '1024x1024', quality: 'high', complexity: 'high' }),
      expect.objectContaining({ size: '1024x1024', quality: 'high', complexity: 'high' })
    ]);
  });
  it('一次生成几张时改掉提示词、模型、参数和参考图，再套用模板：后面几张仍按提交时的内容，新写的都还在', async () => {
    cacheFixtureCatalog();
    const r = rig();
    const [first, second] = validatePlatformModels({
      models: [
        {
          ...model,
          sizes: ['1024x1024', '1536x1024'],
          qualities: ['low', 'high'],
          counts: [1, 4],
          supportsImageEditing: true
        },
        { ...model, id: 'second', name: '第二个', counts: [1, 2] }
      ]
    });
    r.component.models.set([first, second]);
    r.component.imageOptions.adopt(first);
    r.component.setAspectRatioValue('3:2');
    r.component.imageOptions.setImageQuality('high');
    r.component.setImageCount(4);
    // jsdom 的文件没有 arrayBuffer
    const picture = (name: string) =>
      Object.assign(new File([name], `${name}.png`, { type: 'image/png' }), {
        arrayBuffer: async () => new TextEncoder().encode(name).buffer
      });
    r.component.imageOptions.setReferenceImage(picture('old'));
    r.credits.mockResolvedValue(snapshot(100));
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    const next = plainPrompt('写给下一次的');
    r.run.mockImplementationOnce(async () => {
      r.component.onPromptChanged(plainPrompt('先改一句'));
      await r.component.applyTemplate(r.component.templates()[0]);
      expect(r.component.selected()).toBe(r.component.templates()[0]);
      r.component.onPromptChanged(next);
      r.component.imageOptions.setReferenceImage(picture('new'));
      await r.component.chooseModel('second');
      r.component.setImageCount(2);
      expect(r.component.canGenerate()).toBe(false);
      return new Blob(['verified-image'], { type: 'image/png' });
    });
    await r.component.generate();
    expect(r.run).toHaveBeenCalledTimes(4);
    for (const [run] of r.run.mock.calls)
      expect([run.dispatch, run.ratio]).toEqual([
        {
          modelId: 'standard',
          accessToken: 'fixture-platform-session',
          prompt: '测试图片',
          aspectRatio: '3:2',
          size: '1536x1024',
          quality: 'high',
          referenceImage: { mimeType: 'image/png', data: btoa('old') }
        },
        'landscape'
      ]);
    expect([r.component.promptState(), r.component.modelId(), r.component.imageCount()]).toEqual([next, 'second', 2]);
    expect(r.component.canGenerate()).toBe(true);
  });
  it('一张生成失败后停止队列，已持久化任务不会自动补发', async () => {
    const r = rig();
    r.component.models.set([
      {
        ...model,
        sizes: ['1024x1024'],
        aspectRatios: ['1:1'],
        resolutions: [],
        qualities: ['low'],
        complexities: [],
        thinkingLevels: [],
        counts: [1, 3],
        supportsImageEditing: false
      }
    ]);
    r.component.imageCount.set(3);
    r.run.mockRejectedValueOnce(new Error('平台状态待核对'));
    await r.component.generate();
    expect(r.run).toHaveBeenCalledOnce();
    expect(r.component.job()?.status).toBe('needs_review');
  });
  it('积分不可读或授权用户变化时保留输入，不发送生成', async () => {
    const r = rig();
    r.credits.mockRejectedValueOnce(new Error('账本不可读'));
    await r.component.generate();
    expect(r.run).not.toHaveBeenCalled();
    expect(r.component.error()).toContain('账本不可读');
    r.authorize.mockResolvedValue({ ...access, userId: 'another-user' });
    await r.component.generate();
    expect(r.run).not.toHaveBeenCalled();
    expect(r.component.error()).toContain('账号已变化');
    expect(r.component.serialized().text).toBe('测试图片');
  });
  it('任务与协议令牌先原子落盘，接单只用平台会话，保存后才删除服务端结果', async () => {
    const r = rig();
    r.run.mockImplementation(async options => {
      const task = JSON.parse(r.preferences.get('tasks-v1')!.payload)[0];
      expect(task).toMatchObject({
        id: options.id,
        channel: 'platform',
        status: 'processing',
        request: { modelId: 'standard' }
      });
      const ticket = JSON.parse(r.preferences.get('relay-tasks-v1')!.payload)[options.id];
      expect(ticket).toEqual({ token: options.ticket.token, accepted: false, protocol: 'openai' });
      expect(options.dispatch).toEqual({
        modelId: 'standard',
        accessToken: 'fixture-platform-session',
        prompt: '测试图片',
        aspectRatio: '1:1',
        size: '1024x1024'
      });
      expect(relay.deleteRelayTask).not.toHaveBeenCalled();
      await options.accepted();
      return new Blob(['image'], { type: 'image/png' });
    });
    await r.component.generate();
    expect(r.store.saveResult).toHaveBeenCalledOnce();
    expect(r.component.saved()).toBe(true);
    await vi.waitFor(() => expect(relay.deleteRelayTask).toHaveBeenCalledOnce());
    expect(r.preferences.get('tasks-v1')?.payload).not.toContain('fixture-platform-session');
  });
  it('本机任务无法落盘时不接单，另一标签页持锁时也不接单', async () => {
    const r = rig();
    r.store.savePreferences.mockRejectedValueOnce(new Error('disk full'));
    await r.component.generate();
    expect(r.run).not.toHaveBeenCalled();
    expect(r.component.error()).toContain('disk full');
    vi.mocked(navigator.locks.request).mockImplementation(async (_name, _options, callback) => callback!(null));
    await r.component.generate();
    expect(r.run).not.toHaveBeenCalled();
    expect(r.component.error()).toContain('另一标签页');
  });
  it('确认暂不可用时仍为处理中，原令牌保留并可在刷新后续接', async () => {
    const r = rig();
    r.run.mockRejectedValue(new relay.RelayContinuationFailure('结算暂不可确认'));
    await r.component.generate();
    expect(r.component.job()?.status).toBe('processing');
    expect(r.component.uncertain()).toBe(false);
    expect(r.component.error()).toContain('结算暂不可确认');
    expect(relay.deleteRelayTask).not.toHaveBeenCalled();
    expect(r.preferences.get('relay-tasks-v1')?.payload).toContain('protocol');
  });
  it('图片保存失败保留服务端原图，重试保存成功后才删除', async () => {
    const r = rig();
    r.store.saveResult.mockRejectedValueOnce(new Error('disk full'));
    await r.component.generate();
    expect(r.component.resultUrl()).toBe('blob:platform-image');
    expect(r.component.saved()).toBe(false);
    expect(relay.deleteRelayTask).not.toHaveBeenCalled();
    expect(r.component.canGenerate()).toBe(false);
    await r.component.saveResult();
    await vi.waitFor(() => expect(relay.deleteRelayTask).toHaveBeenCalledOnce());
    expect(r.component.saved()).toBe(true);
  });
  it('刷新恢复已扣费但未保存的原图，只续接原任务而不重新接单', async () => {
    const r = rig();
    r.store.saveResult.mockRejectedValueOnce(new Error('disk full'));
    await r.component.generate();
    const savedPreferences = r.preferences;
    const next = rig();
    for (const [key, value] of savedPreferences) next.preferences.set(key, value);
    await (next.component as unknown as { readTasks(): Promise<void> }).readTasks();
    await vi.waitFor(() => expect(next.component.saved()).toBe(true));
    expect(next.run.mock.calls.at(-1)?.[0].dispatch).toBeNull();
  });
  it('记任务时别的页面刚好也记了一个：照最新的再写一次，两个都在，只接单一次', async () => {
    const r = rig();
    const other = { id: '10000000-0000-4000-8000-000000000077', status: 'completed', saved: true };
    r.store.savePreferences.mockImplementationOnce(async () => {
      r.preferences.set('tasks-v1', { payload: JSON.stringify([other]), revision: 1 });
      throw new LocalMediaError('conflict', '另一标签页已修改设置');
    });
    await r.component.generate();
    expect(r.component.error()).toBe('');
    expect(r.component.saved()).toBe(true);
    expect(r.run).toHaveBeenCalledOnce();
    const tasks: { id: string }[] = JSON.parse(r.preferences.get('tasks-v1')!.payload);
    expect(tasks.map(task => task.id)).toEqual([r.component.job()!.id, other.id]);
  });
  it('重新读积分的时候留着原来的数；读不到就不再显示', async () => {
    const r = rig(),
      reading = deferred<CreditSnapshot>();
    await r.component.refreshCredits();
    r.credits.mockReturnValueOnce(reading.promise);
    const loading = r.component.refreshCredits();
    expect(r.component.creditAccount()?.available).toBe(10);
    reading.resolve(snapshot(4));
    await loading;
    expect(r.component.creditAccount()?.available).toBe(4);
    r.credits.mockRejectedValueOnce(new Error('积分服务暂不可用'));
    await r.component.refreshCredits();
    expect(r.component.creditAccount()).toBeNull();
    expect(r.component.creditMessage()).toBe('积分服务暂不可用');
  });
  it('账号切换后丢弃前一账号迟到的积分余额', async () => {
    const r = rig(),
      old = deferred<CreditSnapshot>();
    r.credits.mockReturnValueOnce(old.promise);
    const loading = r.component.refreshCredits();
    r.component.authUser.set({ id: 'another-user', email: null });
    r.credits.mockResolvedValue(snapshot(2));
    await r.component.refreshCredits();
    old.resolve(snapshot(99));
    await loading;
    expect(r.component.creditAccount()?.available).toBe(2);
  });
  it('公开目录中的私密字段被拒绝且不显示在界面，旧本机记录保持原样', async () => {
    const r = rig();
    r.preferences.set('providers-v1', { payload: 'legacy-provider-record', revision: 4 });
    r.preferences.set('provider-keys-v1', { payload: 'legacy-private-key', revision: 3 });
    vi.mocked(fetch).mockResolvedValue(Response.json({ models: [{ ...model, secret: 'private-provider-key' }] }));
    await r.component.refreshModels();
    expect(r.component.models()).toEqual([]);
    expect(r.render()).not.toContain('private-provider-key');
    expect(r.preferences.get('provider-keys-v1')?.payload).toBe('legacy-private-key');
    expect(r.preferences.get('providers-v1')?.revision).toBe(4);
  });
});

it('核对账号的本机副本没走完时主区是藏着的，原因写在外面', () => {
  const r = rig(false);
  r.component.identityBlocked.set(true);
  r.component.storageMessage.set('产品服务暂不可用，原数据保留。');
  r.render();
  const visible = [...r.element.querySelectorAll('[role=status]')].filter(item => !item.closest('main'));
  expect(visible.map(item => item.textContent.trim())).toContain('产品服务暂不可用，原数据保留。');
});

describe('「已核对，解除本机锁定」的按钮', () => {
  const taskId = '10000000-0000-4000-8000-000000000031';
  const unlock = (r: ReturnType<typeof rig>) =>
    [...r.element.querySelectorAll<HTMLButtonElement>('button')].find(
      button => button.textContent.trim() === '已核对，解除本机锁定'
    )!;
  const reason = (r: ReturnType<typeof rig>) =>
    r.element.querySelector(`#${unlock(r).getAttribute('aria-describedby')}`)?.textContent.trim();
  /** 一个等着核对的平台任务，没有记下提交账号。 */
  function locked(view: 'studio' | 'providers') {
    const r = rig(false);
    r.component.view.set(view);
    r.component.platformAvailable.set(true);
    r.component.job.set({
      id: taskId,
      channel: 'platform',
      request: {
        kind: 'image',
        operation: 'text-to-image',
        providerInstanceId: '00000000-0000-4000-8000-000000000000',
        providerRevision: 1,
        modelId: model.id,
        prompt: '测试图片',
        aspectRatio: 'square'
      },
      status: 'needs_review',
      createdAt: '2026-12-20T00:00:00Z',
      updatedAt: '2026-12-20T00:00:00Z',
      delivery: { status: 'unavailable', expiresAt: null, acknowledgedAt: null },
      failure: null
    });
    r.component.uncertain.set(true);
    return r;
  }

  it.each([
    ['studio', true, '平台统一登录'],
    ['studio', false, '邮箱'],
    ['providers', true, '平台统一登录'],
    ['providers', false, '邮箱']
  ] as const)('%s 页没登录时停用，旁边写明怎么登录（联合部署：%s）', (view, joint, method) => {
    const r = locked(view);
    r.component.usesPlatformSso.set(joint);
    r.component.targetKind.set('platform');
    r.render();
    expect(unlock(r).disabled).toBe(true);
    expect(reason(r)).toContain(method);
    r.component.authStatus.set('signed-in');
    r.component.authUser.set({ id: owner, email: null });
    r.render();
    expect([unlock(r).disabled, reason(r)]).toEqual([true, '账号还没有核对完，核对完才能解除锁定。']);
    r.component.relayAccount.set(owner);
    r.render();
    expect([unlock(r).disabled, unlock(r).hasAttribute('aria-describedby')]).toEqual([false, false]);
  });

  it('没登录、任务还锁着时，导出按钮能用，导入仍停用', () => {
    const r = locked('providers');
    r.render();
    const save = [...r.element.querySelectorAll<HTMLButtonElement>('button')].find(
      button => button.textContent.trim() === '导出本机备份'
    )!;
    expect(save.disabled).toBe(false);
    expect(r.element.querySelector<HTMLInputElement>('.backup-import input')!.disabled).toBe(true);
    r.component.sending.set(true);
    r.render();
    expect(save.disabled).toBe(true);
  });
});

describe('联合部署的登录窗口', () => {
  const buttons = (r: ReturnType<typeof rig>) =>
    [...r.element.querySelectorAll<HTMLButtonElement>('dialog button')].map(button => button.textContent.trim());

  it('核对没通过时说明原因，可以重新验证，也可以退出换账号', async () => {
    const r = rig(false);
    r.component.usesPlatformSso.set(true);
    r.component.authConfigured.set(true);
    r.component.authStatus.set('unverified');
    r.component.authMessage.set('没有此应用权限，请联系平台管理员。');
    r.component.authOpen.set(true);
    expect(r.render()).toContain('没有此应用权限，请联系平台管理员。');
    expect(buttons(r)).toEqual(expect.arrayContaining(['重新验证会话', '退出此设备会话', '前往统一登录']));
    const restore = vi.spyOn(r.component, 'restoreAuth').mockResolvedValue();
    const signOut = vi.spyOn(r.component, 'signOut').mockResolvedValue();
    for (const name of ['重新验证会话', '退出此设备会话'])
      [...r.element.querySelectorAll<HTMLButtonElement>('dialog button')]
        .find(button => button.textContent.trim() === name)!
        .click();
    expect(restore).toHaveBeenCalledOnce();
    expect(signOut).toHaveBeenCalledOnce();
    r.component.authStatus.set('signed-out');
    r.render();
    expect(buttons(r)).not.toContain('重新验证会话');
  });

  it('还有旧平台的本机副本时，在账号窗口里给出接入和导出入口；接不进来的只能导出', () => {
    const r = rig();
    r.component.usesPlatformSso.set(true);
    r.component.authConfigured.set(true);
    r.component.authOpen.set(true);
    r.render();
    expect(buttons(r)).not.toContain('接入旧副本');
    const adopt = vi.spyOn(r.component, 'adoptPreviousWorkspace').mockResolvedValue();
    const save = vi.spyOn(r.component, 'exportPreviousWorkspace').mockResolvedValue();
    r.component.previousCopies.set([{ id: 'synced', synced: true, adoptable: true }]);
    expect(r.render()).toContain('启用同步以后就不能再接入');
    r.component.previousCopies.set([{ id: 'local', synced: false, adoptable: true }]);
    expect(r.render()).toContain('没有同步过');
    const press = (name: string) =>
      [...r.element.querySelectorAll<HTMLButtonElement>('dialog button')]
        .find(button => button.textContent.trim() === name)!
        .click();
    press('接入旧副本');
    press('导出旧副本');
    expect(adopt).toHaveBeenCalledWith('local');
    expect(save).toHaveBeenCalledWith('local');
    r.component.previousCopies.set([{ id: 'synced', synced: true, adoptable: false }]);
    expect(r.render()).toContain('已经启用同步，不能再接入');
    expect(buttons(r)).toContain('导出旧副本');
    expect(buttons(r)).not.toContain('接入旧副本');
  });

  it('旧副本还没接入时启用同步，确认前说明以后不能再接入', () => {
    const r = rig();
    r.component.usesPlatformSso.set(true);
    r.component.authConfigured.set(true);
    r.component.authOpen.set(true);
    r.component.sync.update(state => ({
      ...state,
      confirmation: { existing: true, newCopy: true, counts: { drafts: 0, providers: 0, works: 0 } }
    }));
    const warning = '启用同步以后就不能再接入旧平台账号的本机副本';
    expect(r.render()).toContain('确认并启用同步');
    expect(r.render()).not.toContain(warning);
    r.component.previousCopies.set([{ id: 'local', synced: false, adoptable: true }]);
    expect(r.render()).not.toContain(warning);
    r.component.previousCopies.set([{ id: 'synced', synced: true, adoptable: true }]);
    expect(r.render()).toContain(warning);
    expect(r.render()).toContain('只能导出');
  });
});

it('联合部署里还不能继续的任务，在创作页说明要做什么，不再留着旧的报错', () => {
  const r = rig(false);
  r.component.usesPlatformSso.set(true);
  r.component.job.set({
    id: '10000000-0000-4000-8000-000000000031',
    channel: 'platform',
    request: {
      kind: 'image',
      operation: 'text-to-image',
      providerInstanceId: owner,
      providerRevision: 1,
      modelId: model.id,
      prompt: '测试图片',
      aspectRatio: 'square'
    },
    status: 'processing',
    createdAt: '2026-12-20T00:00:00Z',
    updatedAt: '2026-12-20T00:00:00Z',
    delivery: { status: 'pending', expiresAt: null, acknowledgedAt: null },
    failure: null
  });
  r.component.error.set('旧的报错');
  r.render();
  expect(r.element.querySelector('.inline-alert')?.textContent).toBe('请登录后继续这个任务。');
  r.component.authStatus.set('checking');
  r.component.error.set('');
  r.render();
  expect(r.element.querySelector('.inline-alert')).toBeNull();
});
