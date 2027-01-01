import type {
  AsrGenerationJobSummary,
  AudioGenerationJobSummary,
  AudioInputReference,
  AudioResultManifest,
  MediaCapability,
  MediaCapabilityCatalog,
  TranscriptResult,
  VideoGenerationJobSummary,
  VideoResultManifest
} from '@aiao-media/api-contracts';
import {
  AUDIO_DURATION_MAX_MS,
  AUDIO_TEXT_MAX_LENGTH,
  AUDIO_WAV_MAX_BYTES,
  createRelayTaskToken,
  validateGenerationJobSummary
} from '@aiao-media/api-contracts';
import type { WritableSignal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { File as NodeFile } from 'node:buffer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LocalMediaStore } from '../../local-data';
import { LocalMediaError } from '../../local-data/local-media-error';
import * as log from '../../local-data/media-submissions';
import * as backend from '../../platform/local-backend';
import { ProviderFailure } from '../local-provider';
import { ProductClient } from '../product-client';
import * as relayApi from '../relay-task-client';
import type { ProductAuthorization } from '../supabase-auth';
import { MediaGeneration } from './media-generation';
import { freeLocks } from './queued-locks.fixture';

const providerInstanceId = '10000000-0000-4000-8000-000000000001';
const taskId = '10000000-0000-4000-8000-000000000010';
const send: typeof fetch = (input, init) => fetch(input, init);
const access: ProductAuthorization = {
  config: { url: 'https://account.example', anonKey: 'sb_publishable_fixture' },
  userId: '10000000-0000-4000-8000-000000000099',
  session: {
    access_token: 'fixture-session',
    refresh_token: 'fixture-refresh',
    expires_in: 3600,
    token_type: 'bearer',
    user: {
      id: '10000000-0000-4000-8000-000000000099',
      aud: 'authenticated',
      app_metadata: {},
      user_metadata: {},
      created_at: '2026-11-20T00:00:00.000Z'
    }
  }
};
const timestamps = {
  createdAt: '2026-11-20T00:00:00.000Z',
  updatedAt: '2026-11-20T00:00:00.000Z'
};

const asrCatalog = {
  revision: 1,
  capabilities: [
    {
      providerInstanceId,
      providerRevision: 1,
      kind: 'audio',
      operation: 'speech-to-text',
      label: 'Fixture ASR',
      modelId: 'fixture-asr',
      credits: 1,
      input: { mediaTypes: ['audio/wav'], maxBytes: 16 * 1024 * 1024, maxDurationMs: 600_000 },
      parameters: { languages: ['zh-CN'] },
      output: { mediaTypes: ['application/json'] }
    }
  ]
} satisfies MediaCapabilityCatalog;

const musicCatalog = {
  revision: 1,
  capabilities: [
    {
      providerInstanceId,
      providerRevision: 1,
      kind: 'audio',
      operation: 'text-to-music',
      label: 'Fixture music',
      modelId: 'fixture-music',
      credits: 1,
      input: { textMaxLength: AUDIO_TEXT_MAX_LENGTH },
      parameters: { durationsSeconds: [30], instrumental: true },
      output: { mediaTypes: ['audio/wav'], maxBytes: AUDIO_WAV_MAX_BYTES, maxDurationMs: AUDIO_DURATION_MAX_MS }
    }
  ]
} as unknown as MediaCapabilityCatalog;

beforeEach(() => {
  freeLocks();
});

function storeStub() {
  const preferences = new Map<string, { payload: string; revision: number }>();
  const savePreferences = vi.fn(async (changes: readonly { key: string; payload: string; revision: number | null }[]) =>
    changes.map(change => {
      const revision = (preferences.get(change.key)?.revision ?? 0) + 1;
      preferences.set(change.key, { payload: change.payload, revision });
      return revision;
    })
  );
  return {
    store: {
      preference: vi.fn(async (key: string) => preferences.get(key) ?? null),
      collection: vi.fn(async () => []),
      mediaSubmissions: vi.fn(async () => []),
      savePreferences,
      saveTranscript: vi.fn(async () => undefined),
      saveMediaResult: vi.fn(async () => undefined),
      assetBlob: vi.fn(async () => {
        throw new LocalMediaError('corrupt', '当前账号没有可读的本地媒体。');
      }),
      transcript: vi.fn(async () => {
        throw new LocalMediaError('corrupt', '本机 Transcript 不可读。');
      }),
      markMediaSubmissionHandled: vi.fn(async () => undefined)
    } as unknown as LocalMediaStore,
    savePreferences
  };
}

function mediaTask(operation: 'text-to-speech' | 'speech-to-text' | 'text-to-video') {
  const request =
    operation === 'text-to-speech' ?
      {
        kind: 'audio' as const,
        operation,
        providerInstanceId,
        providerRevision: 1,
        modelId: 'fixture-tts',
        language: 'zh-CN',
        voiceId: 'alloy',
        speed: 1,
        text: '测试文本'
      }
    : operation === 'speech-to-text' ?
      {
        kind: 'audio' as const,
        operation,
        providerInstanceId,
        providerRevision: 1,
        modelId: 'fixture-asr',
        language: null,
        input: {
          id: '10000000-0000-4000-8000-000000000011',
          mediaType: 'audio/wav' as const,
          bytes: 76,
          durationMs: 1_000,
          sha256: 'a'.repeat(64),
          expiresAt: '2026-11-20T01:00:00.000Z'
        }
      }
    : {
        kind: 'video' as const,
        operation,
        providerInstanceId,
        providerRevision: 1,
        modelId: 'fixture-video',
        prompt: '测试视频',
        parameters: { ratio: '16:9' as const, durationSeconds: 5, resolution: '768P' as const }
      };
  const result =
    operation === 'text-to-speech' ?
      ({
        kind: 'audio',
        mediaType: 'audio/wav',
        format: 'wav',
        durationMs: 1,
        sampleRate: 32_000,
        channels: 1,
        bytes: 108,
        sha256: 'b'.repeat(64)
      } satisfies AudioResultManifest)
    : operation === 'speech-to-text' ?
      ({
        kind: 'transcript',
        text: '测试转写',
        language: 'zh-CN',
        detectedLanguage: false,
        characters: 4,
        sha256: 'c'.repeat(64)
      } satisfies TranscriptResult)
    : ({
        kind: 'video',
        mediaType: 'video/mp4',
        format: 'mp4',
        codec: 'h264',
        width: 320,
        height: 180,
        durationMs: 1_000,
        bytes: 128,
        sha256: 'd'.repeat(64)
      } satisfies VideoResultManifest);
  return {
    task: {
      id: taskId,
      request,
      status: 'completed' as const,
      ...timestamps,
      delivery: { status: 'available' as const, expiresAt: null, acknowledgedAt: null },
      failure: null,
      providerRequestId: 'provider-request-01',
      result
    } as AudioGenerationJobSummary | AsrGenerationJobSummary | VideoGenerationJobSummary,
    result,
    blob: new Blob([operation === 'speech-to-text' ? JSON.stringify(result) : 'fixture'], {
      type:
        operation === 'speech-to-text' ? 'application/json'
        : operation === 'text-to-video' ? 'video/mp4'
        : 'audio/wav'
    })
  };
}

describe('多模态媒体独立页面配置', () => {
  afterEach(() => {
    TestBed.resetTestingModule();
    vi.restoreAllMocks();
  });

  it.each([
    ['text-to-speech', 'TTS 配音'],
    ['speech-to-text', 'ASR 转写'],
    ['text-to-music', '生成音乐'],
    ['text-to-video', '生成视频']
  ] as const)('%s 页面锁定对应能力并隐藏跨能力切换', async (operation, label) => {
    vi.spyOn(MediaGeneration.prototype, 'loadCapabilities').mockResolvedValue();
    const fixture = TestBed.createComponent(MediaGeneration);
    fixture.componentRef.setInput('client', { authorization: vi.fn(async () => access) } as unknown as ProductClient);
    fixture.componentRef.setInput('initialOperation', operation);
    fixture.componentRef.setInput('showOperationTabs', false);
    fixture.detectChanges();
    await fixture.whenStable();

    expect(fixture.componentInstance.operation()).toBe(operation);
    expect(fixture.componentInstance.operationLabel()).toBe(label);
    expect(fixture.nativeElement.querySelector('.media-modes')).toBeNull();
  });

  it('区分 ASR 目录读取失败和没有开放，两种状态都不能上传', async () => {
    const fetcher = vi
      .spyOn(globalThis, 'fetch')
      .mockRejectedValueOnce(new TypeError('Failed to fetch'))
      .mockResolvedValueOnce(Response.json({ revision: 1, capabilities: [] }));
    const fixture = TestBed.createComponent(MediaGeneration);
    fixture.componentRef.setInput('client', {} as ProductClient);
    fixture.componentRef.setInput('initialOperation', 'speech-to-text');
    fixture.detectChanges();
    await fixture.whenStable();
    await vi.waitFor(() => expect(fixture.componentInstance.capabilityBusy()).toBe(false));
    fixture.detectChanges();
    expect(fixture.nativeElement.textContent).toContain('目录读取失败');
    expect(fixture.nativeElement.querySelector('input[type=file]').disabled).toBe(true);
    const retry = Array.from(fixture.nativeElement.querySelectorAll('button') as NodeListOf<HTMLButtonElement>).find(
      button => button.textContent.trim() === '重新读取'
    );
    expect(retry).toBeDefined();
    retry?.click();
    await vi.waitFor(() => expect(fixture.componentInstance.capabilityBusy()).toBe(false));
    fixture.detectChanges();
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(fixture.nativeElement.textContent).toContain('平台还没有开放「ASR 转写」');
    expect(fixture.nativeElement.textContent).toContain('请联系管理员');
    expect(fixture.nativeElement.textContent).not.toContain('目录读取失败');
    expect(fixture.nativeElement.querySelector('input[type=file]')).toBeNull();
  });

  describe('平台没有开放的能力', () => {
    it.each([
      ['独立部署的人自己管后台', false, '需要时请联系管理员，在后台「媒体平台」添加这项能力后重新读取。'],
      ['联合部署也给普通用户用，不提管理员和后台', true, '这项功能还没有开放，可以稍后再来看。']
    ])('说明怎么办：%s', async (_name, joint, advice) => {
      const { fixture, element, loaded } = await visit('text-to-music', [
        async () => Response.json({ revision: 1, capabilities: [] })
      ]);
      fixture.componentRef.setInput('appSessionRequired', joint);
      await loaded();
      const notice = element.querySelector('.media-closed [role=status]')!;
      expect(notice.querySelector('h2')!.textContent).toBe('平台还没有开放「生成音乐」');
      expect(notice.querySelector('p')!.textContent.trim()).toBe(advice);
    });

    /** 打开 `operation` 这一页，按顺序用 `answers` 回答每次读取。 */
    async function visit(
      operation: (typeof musicCatalog)['capabilities'][number]['operation'],
      answers: readonly (() => Promise<Response>)[],
      knownClosed = false
    ) {
      const fetcher = vi.spyOn(globalThis, 'fetch');
      for (const answer of answers) fetcher.mockImplementationOnce(answer);
      const fixture = TestBed.createComponent(MediaGeneration);
      const read = vi.fn();
      fixture.componentInstance.catalogRead.subscribe(read);
      fixture.componentRef.setInput('client', {} as ProductClient);
      fixture.componentRef.setInput('initialOperation', operation);
      fixture.componentRef.setInput('knownClosed', knownClosed);
      fixture.detectChanges();
      const element = fixture.nativeElement as HTMLElement;
      const loaded = async () => {
        await vi.waitFor(() => expect(fixture.componentInstance.capabilityBusy()).toBe(false));
        fixture.detectChanges();
      };
      return { fixture, page: fixture.componentInstance, element, loaded, read };
    }
    const form = (element: HTMLElement) => element.querySelector('.media-form');

    it.each([
      ['目录是空的', () => Response.json({ revision: 1, capabilities: [] })],
      ['目录里只有别的能力', () => Response.json(asrCatalog)],
      ['平台还没有这个接口', () => new Response('Not Found', { status: 404 })]
    ])('%s：说明没有开放，不显示点不动的表单', async (_name, answer) => {
      for (const [operation, label] of [
        ['text-to-speech', 'TTS 配音'],
        ['text-to-music', '生成音乐'],
        ['text-to-video', '生成视频']
      ] as const) {
        const r = await visit(operation, [async () => answer()]);
        await r.loaded();
        expect(r.element.querySelector('[role=status]')?.textContent).toContain(`平台还没有开放「${label}」`);
        expect(r.element.textContent).not.toContain('请检查网络');
        expect(form(r.element)).toBeNull();
        expect(r.read).toHaveBeenCalledOnce();
        r.fixture.destroy();
      }
    });

    it.each([
      ['断网', () => Promise.reject(new TypeError('Failed to fetch'))],
      ['服务器出错', async () => new Response(null, { status: 503 })],
      ['内容无效', async () => Response.json({ version: 1 })]
    ])('%s：不当成没有开放，仍提示检查网络', async (_name, answer) => {
      const r = await visit('text-to-video', [answer]);
      await r.loaded();
      expect(r.element.querySelector('[role=alert]')?.textContent).toContain('请检查网络后重新读取');
      expect(r.element.textContent).not.toContain('还没有开放');
      expect(form(r.element)).not.toBeNull();
      expect(r.read).not.toHaveBeenCalled();
    });

    it('管理员开放以后，重新读取就能用', async () => {
      const r = await visit('speech-to-text', [
        async () => Response.json({ revision: 1, capabilities: [] }),
        async () => Response.json(asrCatalog)
      ]);
      await r.loaded();
      expect(form(r.element)).toBeNull();
      r.element.querySelector<HTMLButtonElement>('.media-closed button')!.click();
      r.fixture.detectChanges();
      // 读的时候不闪出表单，按钮也还在，焦点不会丢
      expect(form(r.element)).toBeNull();
      expect(r.element.querySelector('.media-closed button')?.textContent?.trim()).toBe('正在读取…');
      await r.loaded();
      expect(r.element.querySelector('.media-closed, [role=alert]')).toBeNull();
      expect(r.element.querySelector<HTMLInputElement>('input[type=file]')?.disabled).toBe(false);
      expect(r.read).toHaveBeenLastCalledWith(asrCatalog);
    });

    it('外层已经知道没有开放时，读的过程中不闪出表单；这次读不到就照网络问题说', async () => {
      let fail!: (error: Error) => void;
      const r = await visit('text-to-video', [() => new Promise((_, reject) => (fail = reject))], true);
      expect(form(r.element)).toBeNull();
      expect(r.element.textContent).toContain('还没有开放');
      fail(new TypeError('Failed to fetch'));
      await r.loaded();
      expect(r.element.textContent).toContain('请检查网络后重新读取');
      expect(r.element.textContent).not.toContain('还没有开放');
    });
  });

  it('非法 WAV 提示重新导出，合法 WAV 按内容验证并保留上传前选择的语言', async () => {
    vi.spyOn(MediaGeneration.prototype, 'loadCapabilities').mockResolvedValue();
    const fixture = TestBed.createComponent(MediaGeneration);
    fixture.componentRef.setInput('client', {
      authorization: vi.fn(async () => access),
      send
    } as unknown as ProductClient);
    fixture.componentRef.setInput('initialOperation', 'speech-to-text');
    fixture.detectChanges();
    await fixture.whenStable();
    const page = fixture.componentInstance;
    page.capabilities.set(asrCatalog);
    page.language.set('zh-CN');
    const wav = new Uint8Array(108);
    const selectClip = () => {
      const file = new NodeFile([wav], 'clip.wav', { type: 'audio/x-wav' });
      return page.selectFile({ target: { files: [file], value: '' } } as unknown as Event);
    };
    const upload = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      Response.json({
        id: taskId,
        mediaType: 'audio/wav',
        bytes: wav.length,
        durationMs: 1,
        sha256: 'a'.repeat(64),
        expiresAt: new Date(Date.now() + 60000).toISOString()
      })
    );
    await selectClip();
    expect(page.error()).toContain('PCM WAV');
    expect(upload).not.toHaveBeenCalled();
    const header = new DataView(wav.buffer);
    wav.set(new TextEncoder().encode('RIFF'));
    wav.set(new TextEncoder().encode('WAVEfmt '), 8);
    wav.set(new TextEncoder().encode('data'), 36);
    header.setUint32(16, 16, true);
    header.setUint16(20, 1, true);
    header.setUint16(22, 1, true);
    header.setUint32(24, 32000, true);
    header.setUint32(28, 64000, true);
    header.setUint16(32, 2, true);
    header.setUint16(34, 16, true);
    header.setUint32(40, 64, true);
    await selectClip();
    expect(page.error()).toContain('WAV');
    expect(upload).not.toHaveBeenCalled();
    header.setUint32(4, 100, true);
    await selectClip();
    expect(page.error()).toBe('');
    expect(page.inputName()).toBe('clip.wav');
    expect(page.language()).toBe('zh-CN');
    expect(upload).toHaveBeenCalledOnce();
  });

  it('ASR 上传引用变化后会重新计算提交状态', async () => {
    vi.spyOn(MediaGeneration.prototype, 'loadCapabilities').mockResolvedValue();
    const fixture = TestBed.createComponent(MediaGeneration);
    const { store } = storeStub();
    fixture.componentRef.setInput('client', { authorization: vi.fn(async () => access) } as unknown as ProductClient);
    fixture.componentRef.setInput('store', store);
    fixture.componentRef.setInput('authReady', true);
    fixture.componentRef.setInput('initialOperation', 'speech-to-text');
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.componentInstance.capabilities.set(asrCatalog);

    const component = fixture.componentInstance as unknown as {
      inputReference: WritableSignal<AudioInputReference | null>;
    };
    expect(fixture.componentInstance.canSubmit()).toBe(false);
    component.inputReference.set({
      id: '10000000-0000-4000-8000-000000000011',
      mediaType: 'audio/wav',
      bytes: 76,
      durationMs: 1_000,
      sha256: 'a'.repeat(64),
      expiresAt: '2026-11-20T01:00:00.000Z'
    });
    expect(fixture.componentInstance.canSubmit()).toBe(true);
  });

  /** 打开页面，提交一律被拒；`catalogs` 是每次读目录依次得到的，读完就没有了。 */
  async function openRefused(operation: MediaCapability['operation'], catalogs: MediaCapabilityCatalog[]) {
    // 参数不对的在记下任务以前就拒绝，平台上没有这个任务
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) =>
      String(input).endsWith('/api/media/capabilities') ?
        Response.json(catalogs.shift())
      : new Response(null, { status: init?.method === 'DELETE' ? 404 : 400 })
    );
    const { store } = storeStub();
    const submissions = {
      createMediaSubmission: vi.fn(async () => ({ key: 'submission', idempotencyKey: taskId, firstSentAt: null })),
      markMediaSubmissionSent: vi.fn(async () => undefined),
      confirmMediaSubmission: vi.fn(async () => undefined)
    };
    const fixture = TestBed.createComponent(MediaGeneration);
    fixture.componentRef.setInput('client', {
      authorization: vi.fn(async () => access),
      credits: vi.fn(async () => ({ account: { available: 10 } })),
      send
    } as unknown as ProductClient);
    fixture.componentRef.setInput('store', Object.assign(store, submissions));
    fixture.componentRef.setInput('authReady', true);
    fixture.componentRef.setInput('initialOperation', operation);
    fixture.detectChanges();
    const page = fixture.componentInstance;
    await vi.waitFor(() => expect(page.selectedCapability()?.providerRevision).toBe(1));
    return page;
  }
  const capability = <T extends object>(providerRevision: number, value: T) => ({
    revision: providerRevision,
    capabilities: [{ providerInstanceId, providerRevision, label: 'Fixture', modelId: 'fixture', credits: 1, ...value }]
  });

  it.each([
    ['换过', 2, '这项能力刚刚更新过，已经换成最新的，请再提交一次；本次未扣积分。'],
    ['没换', 1, '平台拒绝本次接单（HTTP 400），请核对参数；本次未扣积分。']
  ])('提交被拒时能力%s，提示和页面用的修订号对得上，填好的内容还在', async (_case, revision, message) => {
    const catalog = (providerRevision: number) =>
      capability(providerRevision, {
        kind: 'audio',
        operation: 'text-to-music',
        input: { textMaxLength: 1000 },
        parameters: { durationsSeconds: [5, 10], instrumental: [true] },
        output: { mediaTypes: ['audio/wav'], maxBytes: 32 * 1024 * 1024, maxDurationMs: 300_000 }
      } as const) as MediaCapabilityCatalog;
    const catalogs = [catalog(1), catalog(revision)];
    const page = await openRefused('text-to-music', catalogs);
    page.text.set('一段轻快的钢琴');
    page.musicDuration.set(10);

    await page.submit();
    expect(page.error()).toBe(message);
    expect(page.selectedCapability()?.providerRevision).toBe(revision);
    expect([page.text(), page.musicDuration()]).toEqual(['一段轻快的钢琴', 10]);
    expect(page.canSubmit()).toBe(true);
    expect(catalogs).toEqual([]);
  });

  it('更新后的朗读少了选着的声音和语速：换成还有的并说明换了哪几项，语言和文字不动', async () => {
    const catalog = (providerRevision: number, voices: { id: string; label: string }[], speeds: number[]) =>
      capability(providerRevision, {
        kind: 'audio',
        operation: 'text-to-speech',
        input: { textMaxLength: AUDIO_TEXT_MAX_LENGTH },
        parameters: { languages: ['zh-CN', 'en-US'], voices, speeds },
        output: { mediaTypes: ['audio/wav'], maxBytes: AUDIO_WAV_MAX_BYTES, maxDurationMs: AUDIO_DURATION_MAX_MS }
      } as const) as MediaCapabilityCatalog;
    const [female, male] = [
      { id: 'female', label: '女声' },
      { id: 'male', label: '男声' }
    ];
    const page = await openRefused('text-to-speech', [
      catalog(1, [female, male], [1, 1.5]),
      catalog(2, [female], [1, 2])
    ]);
    page.text.set('你好');
    page.language.set('en-US');
    page.voiceId.set('male');
    page.speed.set(1.5);

    await page.submit();
    expect([page.text(), page.language(), page.voiceId(), page.speed()]).toEqual(['你好', 'en-US', 'female', 1]);
    expect(page.error()).toBe(
      '这项能力刚刚更新过，已经换成最新的。原来选的没有了，声音改成了「女声」、语速改成了「1x」，请核对后再提交；本次未扣积分。'
    );
  });

  it('更新后的转写不再支持选着的语言：换回自动识别，上传的音频不动', async () => {
    const catalog = (providerRevision: number, languages: string[]) => {
      const [item] = asrCatalog.capabilities;
      return { revision: 1, capabilities: [{ ...item, providerRevision, parameters: { languages } }] };
    };
    const page = await openRefused('speech-to-text', [catalog(1, ['zh-CN', 'en-US']), catalog(2, ['zh-CN'])]);
    const { inputReference } = page as unknown as { inputReference: WritableSignal<AudioInputReference | null> };
    const input = {
      id: '10000000-0000-4000-8000-000000000011',
      mediaType: 'audio/wav',
      bytes: 76,
      durationMs: 1_000,
      sha256: 'a'.repeat(64),
      expiresAt: new Date(Date.now() + 3_600_000).toISOString()
    } as const;
    inputReference.set(input);
    page.language.set('en-US');

    await page.submit();
    expect([page.language(), inputReference()]).toEqual(['', input]);
    expect(page.error()).toContain('语言改成了「自动识别」');
  });

  it('提交后换到别的页面再收到拒绝：不按原来那项能力改这一页选着的', async () => {
    const speech = (providerRevision: number) =>
      capability(providerRevision, {
        kind: 'audio',
        operation: 'text-to-speech',
        input: { textMaxLength: AUDIO_TEXT_MAX_LENGTH },
        parameters: { languages: ['zh-CN'], voices: [{ id: 'female', label: '女声' }], speeds: [1] },
        output: { mediaTypes: ['audio/wav'], maxBytes: AUDIO_WAV_MAX_BYTES, maxDurationMs: AUDIO_DURATION_MAX_MS }
      } as const).capabilities[0];
    const catalog = (providerRevision: number) =>
      ({ revision: 1, capabilities: [speech(providerRevision), ...asrCatalog.capabilities] }) as MediaCapabilityCatalog;
    const page = await openRefused('text-to-speech', [catalog(1), catalog(2)]);
    page.text.set('你好');
    page.language.set('zh-CN');
    page.voiceId.set('female');

    const submitted = page.submit();
    await vi.waitFor(() => expect(page.busy()).toBe(true));
    page.operation.set('speech-to-text');
    page.language.set('');
    await submitted;
    expect(page.language()).toBe('');
    expect(page.error()).toBe('「TTS 配音」：这项能力刚刚更新过，已经换成最新的，请再提交一次；本次未扣积分。');
  });
});

describe('多模态媒体保存重试', () => {
  afterEach(() => {
    TestBed.resetTestingModule();
    vi.restoreAllMocks();
  });

  it.each([
    ['text-to-speech', 'saveMediaResult'],
    ['speech-to-text', 'saveTranscript'],
    ['text-to-video', 'saveMediaResult']
  ] as const)('%s 重试只写本机并确认一次', async (operation, method) => {
    vi.spyOn(MediaGeneration.prototype, 'loadCapabilities').mockResolvedValue();
    const fixture = TestBed.createComponent(MediaGeneration);
    const { store, savePreferences } = storeStub();
    const client = { authorization: vi.fn(async () => access) } as unknown as ProductClient;
    fixture.componentRef.setInput('client', client);
    fixture.componentRef.setInput('store', store);
    fixture.componentRef.setInput('workspaceKey', 'fixture-workspace');
    fixture.componentRef.setInput('authReady', true);
    fixture.detectChanges();

    const current = mediaTask(operation);
    expect(() => validateGenerationJobSummary(current.task)).not.toThrow();
    fixture.componentInstance.task.set(current.task as never);
    fixture.componentInstance.resultTask.set(current.task as never);
    fixture.componentInstance.result.set(current.result as never);
    Object.assign(fixture.componentInstance, {
      resultBlob: current.blob,
      settlement: { confirm: vi.fn(async () => undefined), discard: vi.fn(async () => undefined) }
    });

    await fixture.componentInstance.retrySave();

    expect(fixture.componentInstance.error()).toBe('');
    const saveCall = method === 'saveTranscript' ? store.saveTranscript : store.saveMediaResult;
    expect(saveCall).toHaveBeenCalledOnce();
    expect(store.markMediaSubmissionHandled).toHaveBeenCalledOnce();
    expect(savePreferences).toHaveBeenCalled();
    const taskJournal = JSON.parse((await store.preference('tasks-v1'))?.payload ?? '[]') as Array<
      Record<string, unknown>
    >;
    expect(taskJournal[0]?.['providerRequestId']).toBe('provider-request-01');
    expect(fixture.componentInstance.saved()).toBe(true);
    expect(fixture.componentInstance.error()).toBe('');
  });
});

describe('联合部署：媒体任务等账号核对完，只由提交它的账号继续', () => {
  const accountA = access.userId;
  const accountB = '10000000-0000-4000-8000-000000000098';
  const refused = () => new relayApi.RelayContinuationFailure('请重新登录并恢复媒体权限后继续原任务。');
  const settle = async () => {
    for (let turn = 0; turn < 5; turn++) await new Promise(resolve => setTimeout(resolve));
  };
  afterEach(() => {
    TestBed.resetTestingModule();
    vi.restoreAllMocks();
  });

  /** 打开页面；`owner` 是记下的提交账号，`joint` 为假是独立部署。 */
  async function openPage(options: { owner?: string; account?: string | null; joint?: boolean; status?: string } = {}) {
    const { owner, account = null, joint = true, status = 'processing' } = options;
    vi.spyOn(MediaGeneration.prototype, 'loadCapabilities').mockResolvedValue();
    const { task, result, blob } = mediaTask('text-to-speech');
    const { store } = storeStub();
    const waiting = {
      ...task,
      status,
      result: null,
      delivery: { status: 'pending', expiresAt: null, acknowledgedAt: null }
    };
    if (status === 'needs_review')
      Object.assign(waiting, {
        delivery: { status: 'unavailable', expiresAt: null, acknowledgedAt: null },
        failure: { category: 'dispatch_uncertain', retryable: true }
      });
    const ticket = { token: createRelayTaskToken(), accepted: true, kind: 'media' };
    await store.savePreferences([
      { key: 'tasks-v1', payload: JSON.stringify([{ ...waiting, channel: 'platform' }]), revision: null },
      { key: 'relay-tasks-v1', payload: JSON.stringify({ [taskId]: ticket }), revision: null },
      ...(owner ? [{ key: 'relay-owners-v1', payload: JSON.stringify({ [taskId]: owner }), revision: null }] : [])
    ]);
    const read = async (key: string) => JSON.parse((await store.preference(key))?.payload ?? '{}');
    const handled = new Set<string>();
    Object.assign(store, {
      collection: vi.fn(async () =>
        ((await read('tasks-v1')) as object[]).map(row => ({ payload: JSON.stringify(row) }))
      ),
      savePreference: vi.fn(async (key: string, payload: string, revision: number | null) =>
        store.savePreferences([{ key, payload, revision }])
      ),
      mediaSubmissions: vi.fn(async () => [
        { key: 'submission', idempotencyKey: taskId, firstSentAt: 'now', resultHandled: handled.has(taskId) }
      ]),
      markMediaSubmissionHandled: vi.fn(async (id: string) => void handled.add(id)),
      confirmMediaSubmission: vi.fn(async () => undefined)
    });
    const current = { account };
    const outcome = {
      kind: 'audio',
      blob,
      manifest: result,
      confirm: vi.fn(async () => undefined),
      discard: vi.fn(async () => undefined)
    } as unknown as relayApi.MediaRelayResult;
    const run = vi.spyOn(relayApi, 'runMediaRelayTask').mockResolvedValue(outcome);
    const remove = vi.spyOn(relayApi, 'deleteRelayTask').mockResolvedValue(true);
    const fixture = TestBed.createComponent(MediaGeneration);
    const set = (name: string, value: unknown) => fixture.componentRef.setInput(name, value);
    set('client', { authorization: vi.fn(async () => ({ ...access, userId: current.account })), send });
    set('store', store);
    set('workspaceKey', 'fixture-workspace');
    set('appSessionRequired', joint);
    const signedIn = { available: true, disconnected: false, joint, signedOut: false, refusal: '' };
    const show = async () => {
      fixture.detectChanges();
      await settle();
      fixture.detectChanges();
    };
    const signIn = async (next: string | null) => {
      current.account = next;
      set('relayAccount', next);
      set('authReady', next !== null);
      set('signInState', { ...signedIn, signedOut: next === null });
      await show();
    };
    /** 还没有核对完的账号，或者部署本身登录不了；`change` 是和「已登录」不一样的地方。 */
    const signInState = async (change: Partial<typeof signedIn>) => {
      set('relayAccount', null);
      set('authReady', !change.signedOut);
      set('signInState', { ...signedIn, ...change });
      await show();
    };
    /** 页面上的「记录已核查」：`null` 是没有这个按钮，不然是能不能点和它旁边写的原因。 */
    const reviewButton = () => {
      const element = fixture.nativeElement as HTMLElement;
      const [button, ...rest] = [...element.querySelectorAll('button')].filter(
        item => item.textContent?.trim() === '记录已核查'
      );
      expect(rest).toEqual([]);
      if (!button) return null;
      const reason = button.getAttribute('aria-describedby');
      return { enabled: !button.disabled, reason: reason && element.querySelector(`#${reason}`)!.textContent!.trim() };
    };
    return {
      fixture,
      page: fixture.componentInstance,
      text: () => fixture.nativeElement.textContent as string,
      signInState,
      reviewButton,
      /** 点页面上写着 `label` 的按钮。 */
      click: async (label: string) => {
        const buttons = [...(fixture.nativeElement as HTMLElement).querySelectorAll('button')];
        buttons.find(button => button.textContent?.trim() === label)!.click();
        await settle();
        fixture.detectChanges();
      },
      store,
      read,
      outcome,
      run,
      remove,
      set,
      signIn
    };
  }

  it('没核对完时保持原状、不报错，核对完接着取，令牌续期不重复取', async () => {
    const r = await openPage({ owner: accountA });
    await r.signIn(null);
    expect(r.run).not.toHaveBeenCalled();
    expect([r.page.task()?.status, r.page.error(), r.page.message()]).toEqual(['processing', '', '']);
    expect(r.text()).toContain('登录并通过验证后，会接着取回这个任务的结果。');
    await r.signIn(accountA);
    expect(r.run).toHaveBeenCalledOnce();
    expect(r.page.saved()).toBe(true);
    await r.signIn(accountA);
    expect(r.run).toHaveBeenCalledOnce();
  });

  it('账号还不能继续任务的原因和创作页说的一样', async () => {
    const r = await openPage({ owner: accountA });
    r.set('accountNotice', '没有此应用权限，请联系平台管理员。');
    await r.signIn(null);
    expect(r.text()).toContain('没有此应用权限，请联系平台管理员。');
    expect(r.text()).not.toContain('会接着取回这个任务的结果');
  });

  it('打开时账号已经核对完，只取一次', async () => {
    const r = await openPage({ owner: accountA });
    await r.signIn(accountA);
    expect(r.page.saved()).toBe(true);
    expect(r.run).toHaveBeenCalledOnce();
  });

  it('续接正在失败收尾时重新登录不会漏掉；一直被拒绝也不会自己反复请求', async () => {
    const r = await openPage({ owner: accountA });
    let fail!: (error: Error) => void;
    r.run.mockReturnValueOnce(new Promise((_resolve, reject) => (fail = reject)));
    r.run.mockRejectedValueOnce(refused());
    await r.signIn(accountA);
    await r.signIn(null);
    await r.signIn(accountA);
    expect(r.run).toHaveBeenCalledOnce();
    fail(refused());
    await settle();
    expect(r.run).toHaveBeenCalledTimes(2);
    expect(r.page.error()).toContain('请重新登录');
    await settle();
    expect(r.run).toHaveBeenCalledTimes(2);
    await r.signIn(null);
    await r.signIn(accountA);
    expect(r.run).toHaveBeenCalledTimes(3);
    expect([r.page.saved(), r.page.error()]).toEqual([true, '']);
  });

  it('换了账号不发请求，说明用原账号登录；换回来接着取', async () => {
    const r = await openPage({ owner: accountA });
    await r.signIn(accountB);
    expect(r.run).not.toHaveBeenCalled();
    expect(r.page.task()?.status).toBe('processing');
    expect(r.text()).toContain('这个任务由另一个账号提交，请用原账号登录后继续。');
    await r.signIn(accountA);
    expect(r.run).toHaveBeenCalledOnce();
  });

  it('取结果途中换了账号，剩下的请求不带新账号的令牌', async () => {
    const r = await openPage({ owner: accountA });
    r.run.mockReturnValue(new Promise(() => undefined));
    await r.signIn(accountA);
    const authorize = r.run.mock.calls[0][0].authorize!;
    await expect(authorize()).resolves.toBe('fixture-session');
    await r.signIn(accountB);
    await expect(authorize()).rejects.toThrow('这个任务由另一个账号提交');
  });

  it('另一个账号不能替原账号记录已核查', async () => {
    const r = await openPage({ owner: accountA, status: 'needs_review' });
    await r.signIn(accountB);
    expect(r.text()).toContain('这个任务由另一个账号提交，请用原账号登录后再核对。登录方式：平台统一登录。');
    expect(r.text()).not.toContain('记录已核查');
    await r.page.acknowledge();
    expect(r.page.task()?.acknowledged).toBeUndefined();
    expect(r.remove).not.toHaveBeenCalled();
    await r.signIn(accountA);
    expect(r.text()).toContain('记录已核查');
    await r.page.acknowledge();
    expect(r.page.task()?.acknowledged).toBe(true);
    expect(r.remove).toHaveBeenCalledOnce();
  });

  it.each([
    ['联合部署没有记下账号的旧任务由当前账号取', true, accountB],
    ['独立部署不等登录', false, null]
  ])('%s', async (_name, joint, account) => {
    const r = await openPage({ joint });
    await r.signIn(account);
    expect(r.run).toHaveBeenCalledOnce();
    expect(r.page.saved()).toBe(true);
  });

  it.each([
    ['联合部署', true],
    ['独立部署', false]
  ])('%s提交时记下的账号不进任务和令牌', async (_name, joint) => {
    const r = await openPage({ joint });
    await r.store.savePreferences([
      { key: 'tasks-v1', payload: '[]', revision: 1 },
      { key: 'relay-tasks-v1', payload: '{}', revision: 1 }
    ]);
    await r.signIn(accountA);
    fill(r, taskId);
    r.run.mockReturnValue(new Promise(() => undefined));
    void r.page.submit();
    await vi.waitFor(() => expect(r.run).toHaveBeenCalledOnce());
    const recorded = { [taskId]: accountA };
    expect(await r.read('relay-owners-v1')).toEqual(joint ? recorded : {});
    expect(await r.read('relay-submitters-v1')).toEqual(joint ? {} : recorded);
    expect(JSON.stringify([await r.read('tasks-v1'), await r.read('relay-tasks-v1')])).not.toContain(accountA);
  });

  /** 填好表单，下一次提交得到任务 `id`。 */
  function fill(r: Awaited<ReturnType<typeof openPage>>, id: string) {
    Object.assign(r.store, {
      createMediaSubmission: vi.fn(async () => ({ key: 'submission', idempotencyKey: id, firstSentAt: null })),
      markMediaSubmissionSent: vi.fn(async () => undefined),
      mediaSubmissions: vi.fn(async () => [
        { key: 'submission', idempotencyKey: id, firstSentAt: 'now' },
        { key: 'submission', idempotencyKey: taskId, firstSentAt: 'now' }
      ])
    });
    Object.assign(r.page.client(), { credits: vi.fn(async () => ({ account: { available: 10 } })) });
    r.page.capabilities.set({
      revision: 1,
      capabilities: [
        {
          providerInstanceId,
          providerRevision: 1,
          kind: 'audio',
          operation: 'text-to-speech',
          label: 'Fixture',
          modelId: 'fixture-tts',
          credits: 1,
          input: { textMaxLength: AUDIO_TEXT_MAX_LENGTH },
          parameters: { languages: ['zh-CN'], voices: [{ id: 'alloy', label: '女声' }], speeds: [1] },
          output: { mediaTypes: ['audio/wav'], maxBytes: AUDIO_WAV_MAX_BYTES, maxDurationMs: AUDIO_DURATION_MAX_MS }
        }
      ]
    } as MediaCapabilityCatalog);
    r.page.language.set('zh-CN');
    r.page.voiceId.set('alloy');
    r.page.text.set(`任务 ${id} 的文本`);
  }
  const nextId = '10000000-0000-4000-8000-000000000011';
  const taken = (r: Awaited<ReturnType<typeof openPage>>) => r.run.mock.calls.map(([options]) => options.id);

  it('正在核对该用哪一份副本时不提交，写的字留着，核对完就能提交', async () => {
    const r = await openPage({ owner: accountA });
    await r.signIn(accountA);
    fill(r, nextId);
    r.set('paused', true);
    expect(r.page.canSubmit()).toBe(false);
    await r.page.submit();
    expect(r.store.createMediaSubmission).not.toHaveBeenCalled();
    expect(r.page.text()).toBe(`任务 ${nextId} 的文本`);
    r.set('paused', false);
    await r.page.submit();
    expect(taken(r)).toEqual([taskId, nextId]);
  });

  it('选文件的窗口开着时开始核对，选好了也先不上传，说明原因', async () => {
    const r = await openPage({ owner: accountA });
    await r.signIn(accountA);
    const upload = vi.spyOn(globalThis, 'fetch');
    r.set('paused', true);
    const file = new NodeFile([new Uint8Array(76)], '录音.wav', { type: 'audio/wav' });
    await r.page.selectFile({ target: { files: [file], value: '' } } as unknown as Event);
    expect(upload).not.toHaveBeenCalled();
    expect(r.page.error()).toContain('正在核对本机工作区，请稍后再选择音频。');
    expect(r.page.inputBusy()).toBe(false);
  });

  it('确认窗口开着时开始核对，答了要提交也先不提交，说明原因', async () => {
    const r = await openPage({ owner: accountA });
    vi.mocked(r.store.saveMediaResult).mockRejectedValueOnce(new Error('空间不足'));
    await r.signIn(accountA);
    fill(r, nextId);
    vi.spyOn(window, 'confirm').mockImplementation(() => {
      r.set('paused', true);
      return true;
    });
    await r.page.submit();
    expect(r.store.createMediaSubmission).not.toHaveBeenCalled();
    expect(r.page.error()).toBe('正在核对本机工作区，请稍后再提交；本次未扣积分。');
  });

  it('点了提交、还在查积分时开始核对：不提交，说明原因', async () => {
    const r = await openPage({ owner: accountA });
    await r.signIn(accountA);
    fill(r, nextId);
    Object.assign(r.page.client(), {
      credits: vi.fn(async () => {
        r.set('paused', true);
        return { account: { available: 10 } };
      })
    });
    await r.page.submit();
    expect(r.store.createMediaSubmission).not.toHaveBeenCalled();
    expect(taken(r)).toEqual([taskId]);
    expect(r.page.error()).toBe('正在核对本机工作区，请稍后再提交；本次未扣积分。');
    expect(r.page.busy()).toBe(false);
  });

  it('不能提交是因为在核对时，按钮旁边说明', async () => {
    const r = await openPage({ owner: accountA });
    await r.signIn(accountA);
    fill(r, nextId);
    r.set('paused', true);
    await r.signIn(accountA);
    expect(r.text()).toContain('正在核对本机工作区，核对完就能提交。');
    r.set('paused', false);
    await r.signIn(accountA);
    expect(r.text()).not.toContain('正在核对本机工作区');
  });

  it('要先换副本才能提交时，说清先点哪里，不说正在核对', async () => {
    const reason = '请先点页面最上面的「现在换过去」，才能提交新的生成任务。';
    const r = await openPage({ owner: accountA });
    await r.signIn(accountA);
    fill(r, nextId);
    r.set('paused', true);
    r.set('switchReason', reason);
    await r.signIn(accountA);
    expect(r.text()).toContain(reason);
    expect(r.text()).not.toContain('正在核对本机工作区');
    r.set('paused', false);
    // 点了提交、还在查积分时才要换
    Object.assign(r.page.client(), {
      credits: vi.fn(async () => {
        r.set('paused', true);
        return { account: { available: 10 } };
      })
    });
    await r.page.submit();
    // 要先做什么写在按钮旁边；报错会留着，不能提一个以后可能没有了的按钮
    expect(r.page.error()).toBe('没有提交，本次未扣积分。');
    const file = new NodeFile([new Uint8Array(76)], '录音.wav', { type: 'audio/wav' });
    await r.page.selectFile({ target: { files: [file], value: '' } } as unknown as Event);
    expect(r.page.error()).toBe('「ASR 转写」：这段音频没有上传，请稍后再选一次。');
  });

  it('页面上有没取完的任务，照样说清要先换副本', async () => {
    const reason = '请先点页面最上面的「现在换过去」，才能提交新的生成任务。';
    const r = await openPage({ owner: accountA });
    r.set('accountNotice', '这个账号的本机副本还没有核对完');
    r.set('paused', true);
    r.set('switchReason', reason);
    await r.signIn(null);
    expect(r.text()).toContain('这个账号的本机副本还没有核对完');
    expect(r.text()).toContain(reason);
    // 平台不再开放：换过去也不能提交，只说这个任务
    r.page.capabilities.set({ revision: 2, capabilities: [] });
    await r.signIn(null);
    expect(r.text()).toContain('平台还没有开放「TTS 配音」');
    expect(r.text()).toContain('这个账号的本机副本还没有核对完');
    expect(r.text()).not.toContain(reason);
  });

  it('上一次的结果还在页面上，第二个任务等登录时要说明，登录后接着取', async () => {
    const r = await openPage({ owner: accountA });
    await r.signIn(accountA);
    expect(r.page.saved()).toBe(true);
    fill(r, nextId);
    r.run.mockRejectedValueOnce(refused());
    await r.page.submit();
    await r.signIn(null);
    expect(r.page.resultUrl()).not.toBeNull();
    expect(r.page.downloadName()).toBe(`audio-${taskId}.wav`);
    expect(r.text()).toContain('登录并通过验证后，会接着取回这个任务的结果。');
    await r.signIn(accountA);
    expect(taken(r)).toEqual([taskId, nextId, nextId]);
    expect([r.page.saved(), r.page.downloadName()]).toEqual([true, `audio-${nextId}.wav`]);
  });

  it('上一次的结果没保存成：提交前先问，不悄悄丢；等登录时还能把它存回自己的任务', async () => {
    const r = await openPage({ owner: accountA });
    vi.mocked(r.store.saveMediaResult).mockRejectedValueOnce(new Error('空间不足'));
    await r.signIn(accountA);
    expect([r.page.result() !== null, r.page.saved()]).toEqual([true, false]);
    fill(r, nextId);
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
    await r.page.submit();
    expect(confirm.mock.calls[0][0]).toContain('还没有保存到本机');
    expect(taken(r)).toEqual([taskId]);
    expect(r.page.result()).not.toBeNull();

    confirm.mockReturnValue(true);
    r.run.mockRejectedValueOnce(refused());
    await r.page.submit();
    expect(r.page.task()?.id).toBe(nextId);
    vi.mocked(r.store.saveMediaResult).mockClear();
    // 会话真的没了：文件能存下，向平台确认要等登录
    await r.signIn(null);
    vi.mocked(r.outcome.confirm).mockRejectedValueOnce(refused());
    await r.page.retrySave();
    await settle();
    expect(vi.mocked(r.store.saveMediaResult).mock.calls.map(([job]) => job.id)).toEqual([taskId]);
    expect([r.page.saved(), r.page.task()?.id, r.page.task()?.status]).toEqual([false, nextId, 'processing']);
    // 登录后两个都要存好：上一个的结果还在页面上，不用再取，再接着取这一个
    const calls = taken(r).length;
    await r.signIn(accountA);
    await settle();
    expect(taken(r).slice(calls)).toEqual([nextId]);
    expect(((await r.read('tasks-v1')) as { saved?: boolean }[]).map(row => row.saved)).toEqual([true, true]);
    expect([r.page.saved(), r.page.task()?.id]).toEqual([true, nextId]);
    expect(await r.read('relay-tasks-v1')).toEqual({});
  });

  it('把上一次的结果存好以后，接着取还没取完的那个', async () => {
    const r = await openPage({ owner: accountA });
    vi.mocked(r.store.saveMediaResult).mockRejectedValueOnce(new Error('空间不足'));
    await r.signIn(accountA);
    fill(r, nextId);
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    r.run.mockRejectedValueOnce(new relayApi.RelayContinuationFailure('网络中断。'));
    await r.page.submit();
    await r.page.retrySave();
    await settle();
    expect(taken(r)).toEqual([taskId, nextId, nextId]);
    expect([r.page.saved(), r.page.task()?.id]).toEqual([true, nextId]);
  });

  it.each(['下一个任务被拒绝', '下一个任务核对过了'])('%s以后，上一次没保存成的结果仍可以存下来', async reason => {
    const r = await openPage({ owner: accountA });
    vi.mocked(r.store.saveMediaResult).mockRejectedValueOnce(new Error('空间不足'));
    await r.signIn(accountA);
    fill(r, nextId);
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    Object.assign(r.page, { loadCapabilities: vi.fn(async () => undefined) });
    r.run.mockRejectedValueOnce(new ProviderFailure('平台没有接受这次请求。', reason === '下一个任务被拒绝'));
    await r.page.submit();
    if (reason === '下一个任务核对过了') {
      expect(r.page.task()?.status).toBe('needs_review');
      await r.page.acknowledge();
    }
    await r.page.retrySave();
    expect([r.page.saved(), r.page.error()]).toEqual([true, '']);
    expect(r.outcome.confirm).toHaveBeenCalledOnce();
  });

  it('上一次没保存成时又提交同样的内容：不问也不提交，说明怎么把它存下来', async () => {
    const r = await openPage({ owner: accountA });
    fill(r, taskId);
    r.page.text.set('测试文本');
    vi.mocked(r.store.saveMediaResult).mockRejectedValueOnce(new Error('空间不足'));
    await r.signIn(accountA);
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true);
    await r.page.submit();
    expect(confirm).not.toHaveBeenCalled();
    expect(taken(r)).toEqual([taskId]);
    expect(r.page.error()).toContain('「重试保存到本机」');
  });

  it('换到另一份本机副本以后，不再显示、也不会存进来上一份里的结果', async () => {
    const r = await openPage({ owner: accountA });
    vi.mocked(r.store.saveMediaResult).mockRejectedValueOnce(new Error('空间不足'));
    await r.signIn(accountA);
    expect(r.page.result()).not.toBeNull();
    r.page.inputName.set('speech.wav');
    const { store } = storeStub();
    Object.assign(store, { collection: vi.fn(async () => []) });
    r.set('store', store);
    r.set('workspaceKey', 'another-workspace');
    await r.signIn(accountB);
    expect([r.page.task(), r.page.result(), r.page.resultUrl(), r.page.error(), r.page.inputName()]).toEqual([
      null,
      null,
      null,
      '',
      ''
    ]);
    await r.page.retrySave();
    expect(store.saveMediaResult).not.toHaveBeenCalled();
  });

  it.each(['取到了', '失败了'])('正在生成时换到另一份本机副本：原来的任务%s也不写进新的那份', async outcome => {
    const r = await openPage({ joint: false });
    await r.store.savePreferences([
      { key: 'tasks-v1', payload: '[]', revision: 1 },
      { key: 'relay-tasks-v1', payload: '{}', revision: 1 }
    ]);
    await r.signIn(accountA);
    fill(r, taskId);
    let finish!: () => void;
    const waiting = new Promise<void>(resolve => (finish = resolve));
    r.run.mockImplementationOnce(async () => {
      await waiting;
      if (outcome === '失败了') throw new ProviderFailure('平台没有接受这次请求。', true);
      return r.outcome;
    });
    const submitting = r.page.submit();
    await vi.waitFor(() => expect(r.run).toHaveBeenCalledOnce());
    const { store, savePreferences } = storeStub();
    Object.assign(store, { collection: vi.fn(async () => []) });
    r.set('store', store);
    r.set('workspaceKey', 'another-workspace');
    await r.signIn(accountB);
    finish();
    await submitting;
    expect(savePreferences).not.toHaveBeenCalled();
    expect([r.page.task(), r.page.result(), r.page.error(), r.page.busy()]).toEqual([null, null, '', false]);
    // 原来那份里还是没取完的任务和它的令牌，换回去接着取
    expect((await r.read('tasks-v1'))[0]).toMatchObject({ id: taskId, status: 'processing' });
    expect(Object.keys(await r.read('relay-tasks-v1'))).toEqual([taskId]);
  });

  /** 换到另一份空的本机副本。 */
  async function changeCopy(r: Awaited<ReturnType<typeof openPage>>) {
    const next = storeStub();
    Object.assign(next.store, { collection: vi.fn(async () => []), savePreference: vi.fn() });
    r.set('store', next.store);
    r.set('workspaceKey', 'another-workspace');
    await r.signIn(accountB);
    return next;
  }

  it.each(['提交', '续接'])('%s后平台接单前换了本机副本：令牌不写进新的那份', async kind => {
    const r = await openPage({ joint: false });
    let accept!: () => Promise<void>;
    const finished = new Promise<never>(() => undefined);
    r.run.mockImplementationOnce(({ accepted }) => {
      accept = accepted as () => Promise<void>;
      return finished;
    });
    if (kind === '提交')
      await r.store.savePreferences([
        { key: 'tasks-v1', payload: '[]', revision: 1 },
        { key: 'relay-tasks-v1', payload: '{}', revision: 1 }
      ]);
    await r.signIn(accountA);
    if (kind === '提交') {
      fill(r, taskId);
      void r.page.submit();
    }
    await vi.waitFor(() => expect(r.run).toHaveBeenCalledOnce());
    const { savePreferences } = await changeCopy(r);
    await accept();
    expect(savePreferences).not.toHaveBeenCalled();
  });

  it.each(['自动保存', '重试保存'])('%s等平台确认时换了本机副本：新的那份不受影响，也不报错', async kind => {
    const r = await openPage({ joint: false });
    if (kind === '重试保存') vi.mocked(r.store.saveMediaResult).mockRejectedValueOnce(new Error('空间不足'));
    let confirmed!: () => void;
    vi.mocked(r.outcome.confirm).mockReturnValueOnce(new Promise(resolve => (confirmed = resolve)));
    await r.signIn(accountA);
    const retrying = kind === '重试保存' ? r.page.retrySave() : null;
    await vi.waitFor(() => expect(r.outcome.confirm).toHaveBeenCalledOnce());
    // 旧库换掉以后就锁上了
    vi.mocked(r.store.markMediaSubmissionHandled).mockRejectedValue(new Error('本地数据已锁定。'));
    const { savePreferences } = await changeCopy(r);
    confirmed();
    await retrying;
    await settle();
    expect(savePreferences).not.toHaveBeenCalled();
    expect([r.page.task(), r.page.saved(), r.page.error(), r.page.busy()]).toEqual([null, false, '', false]);
    expect(r.remove).not.toHaveBeenCalled();
  });

  it('正在存文件时换了本机副本：不在新的那份里记成已保存', async () => {
    const r = await openPage({ joint: false });
    let stored!: () => void;
    vi.mocked(r.store.saveMediaResult).mockReturnValueOnce(new Promise<never>(resolve => (stored = resolve as never)));
    await r.signIn(accountA);
    await vi.waitFor(() => expect(r.store.saveMediaResult).toHaveBeenCalledOnce());
    const { savePreferences } = await changeCopy(r);
    stored();
    await settle();
    expect(savePreferences).not.toHaveBeenCalled();
    expect([r.page.task(), r.page.saved(), r.page.error(), r.page.busy()]).toEqual([null, false, '', false]);
  });

  it.each([
    ['待核对', false, '请先核对原来的任务'],
    ['已记录核查', true, '改一下内容']
  ])('上一个没保存成，又提交和%s任务相同的内容：不问，说明原因', async (_name, reviewed, reason) => {
    const r = await openPage({ owner: accountA });
    vi.mocked(r.store.saveMediaResult).mockRejectedValueOnce(new Error('空间不足'));
    await r.signIn(accountA);
    fill(r, nextId);
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true);
    r.run.mockRejectedValueOnce(new ProviderFailure('平台没有回应。', false));
    await r.page.submit();
    if (reviewed) await r.page.acknowledge();
    confirm.mockClear();
    await r.page.submit();
    expect(confirm).not.toHaveBeenCalled();
    expect(r.page.error()).toContain(reason);
    expect(taken(r)).toEqual([taskId, nextId]);
  });

  it('同样的内容已经存好：说明要改一下才再生成', async () => {
    const r = await openPage({ owner: accountA });
    await r.signIn(accountA);
    fill(r, taskId);
    r.page.text.set('测试文本');
    await r.page.submit();
    expect(r.page.error()).toContain('已经生成并保存到本机');
    expect(taken(r)).toEqual([taskId]);
  });

  async function visit(r: Awaited<ReturnType<typeof openPage>>, ...operations: string[]) {
    for (const operation of operations) {
      r.set('initialOperation', operation);
      await r.signIn(accountA);
    }
  }
  /** 照 `task` 再写一条记录；有 `ticket` 的还能取回。 */
  async function addTask(r: Awaited<ReturnType<typeof openPage>>, task: object, ticket: boolean) {
    const [first] = (await r.read('tasks-v1')) as object[];
    const next = { ...first, ...task } as { id: string };
    const submissions = [taskId, next.id].map(id => ({
      key: `submission-${id}`,
      idempotencyKey: id,
      firstSentAt: 'now'
    }));
    vi.mocked(r.store.mediaSubmissions).mockResolvedValue(submissions as never);
    const tickets = ticket ? { [next.id]: { token: createRelayTaskToken(), accepted: true, kind: 'media' } } : {};
    await r.store.savePreferences([
      { key: 'tasks-v1', payload: JSON.stringify([next, first]), revision: 1 },
      {
        key: 'relay-tasks-v1',
        payload: JSON.stringify({ ...(await r.read('relay-tasks-v1')), ...tickets }),
        revision: 1
      }
    ]);
  }

  it('结果没存成又切走再切回来：接着取回那个结果', async () => {
    const r = await openPage({ owner: accountA });
    vi.mocked(r.store.saveMediaResult).mockRejectedValueOnce(new Error('空间不足'));
    await r.signIn(accountA);
    await visit(r, 'text-to-music');
    expect([r.page.result(), taken(r)]).toEqual([null, [taskId]]);
    await visit(r, 'text-to-speech');
    expect(taken(r)).toEqual([taskId, taskId]);
    expect([r.page.saved(), r.page.error()]).toEqual([true, '']);
  });

  it('等平台确认时切走再切回来：提交同样的内容，说明已经存好了', async () => {
    const r = await openPage({ owner: accountA });
    let confirmed!: () => void;
    vi.mocked(r.outcome.confirm).mockReturnValueOnce(new Promise(resolve => (confirmed = resolve)));
    await r.signIn(accountA);
    await visit(r, 'text-to-music');
    confirmed();
    await settle();
    expect(r.page.saved()).toBe(false);
    await visit(r, 'text-to-speech');
    fill(r, nextId);
    r.page.text.set('测试文本');
    await r.page.submit();
    expect(r.page.error()).toContain('已经生成并保存到本机');
    expect(taken(r)).toEqual([taskId]);
  });

  it('平台确认扣费以后才记成已保存，不然别处会先把平台上的任务删掉', async () => {
    const r = await openPage({ owner: accountA });
    const saved = async () => ((await r.read('tasks-v1')) as { saved?: boolean }[])[0].saved;
    vi.mocked(r.outcome.confirm).mockRejectedValueOnce(new relayApi.RelayContinuationFailure('暂不可确认。'));
    await r.signIn(accountA);
    expect(r.store.saveMediaResult).toHaveBeenCalledOnce();
    expect([await saved(), r.page.saved(), r.page.error()]).toEqual([undefined, false, '暂不可确认。']);
    expect(Object.keys(await r.read('relay-tasks-v1'))).toEqual([taskId]);
    await r.page.retrySave();
    expect([await saved(), r.page.saved(), r.page.error()]).toEqual([true, true, '']);
    expect(await r.read('relay-tasks-v1')).toEqual({});
  });

  it.each([
    ['拒绝了', true, 'failed', []],
    ['没有确定的结果', false, 'needs_review', [taskId]]
  ])('接着取的任务，平台说%s：照着改状态，不再停在「正在生成」', async (_name, rejected, status, tickets) => {
    const r = await openPage({ owner: accountA });
    r.run.mockRejectedValueOnce(new ProviderFailure('平台的说明。', rejected));
    await r.signIn(accountA);
    expect([r.page.task()?.status, r.page.error()]).toEqual([status, '平台的说明。']);
    expect(((await r.read('tasks-v1')) as { status: string }[])[0].status).toBe(status);
    expect(Object.keys(await r.read('relay-tasks-v1'))).toEqual(tickets);
    expect(vi.mocked(r.store.confirmMediaSubmission).mock.calls.map(([, job]) => job.status)).toEqual([status]);
    expect(r.store.markMediaSubmissionHandled).toHaveBeenCalledTimes(rejected ? 1 : 0);
  });

  it.each([
    ['待核对', {}],
    ['已核对', { acknowledged: true }]
  ])('%s的任务不挡住更早那个还能取回的', async (_name, reviewed) => {
    const r = await openPage({ owner: accountA });
    const delivery = { status: 'unavailable', expiresAt: null, acknowledgedAt: null };
    const failure = { category: 'dispatch_uncertain', retryable: true };
    await addTask(r, { id: nextId, status: 'needs_review', delivery, failure, ...reviewed }, false);
    await r.signIn(accountA);
    expect(taken(r)).toEqual([taskId]);
    expect(r.page.saved()).toBe(true);
  });

  it.each(['空闲', '正忙'])('%s时换到另一个媒体页：那一页没取完的任务接着取', async state => {
    const r = await openPage({ owner: accountA });
    const { request } = mediaTask('text-to-video').task;
    await addTask(r, { id: nextId, request }, true);
    vi.spyOn(r.store, 'saveMediaResult').mockResolvedValue(undefined as never);
    const { result, blob } = mediaTask('text-to-video');
    let finish!: () => void;
    if (state === '正忙') vi.mocked(r.outcome.confirm).mockReturnValueOnce(new Promise(resolve => (finish = resolve)));
    await r.signIn(accountA);
    expect(taken(r)).toEqual([taskId]);
    r.run.mockResolvedValue({ ...r.outcome, kind: 'video', manifest: result, blob } as relayApi.MediaRelayResult);
    await visit(r, 'text-to-video');
    if (state === '正忙') {
      expect(taken(r)).toEqual([taskId]);
      finish();
      await settle();
      await settle();
    }
    expect(taken(r)).toEqual([taskId, nextId]);
    expect([r.page.task()?.id, r.page.saved(), r.page.error()]).toEqual([nextId, true, '']);
  });

  it('提交后还在生成就换到另一个媒体页：生成完接着取那一页没取完的', async () => {
    const r = await openPage({ owner: accountA });
    const { task, result, blob } = mediaTask('text-to-video');
    await r.signIn(accountA);
    await addTask(r, { ...task, id: nextId, status: 'processing', result: null, saved: undefined }, true);
    const submitted = '10000000-0000-4000-8000-000000000012';
    fill(r, submitted);
    let finish!: (value: relayApi.MediaRelayResult) => void;
    r.run.mockReturnValueOnce(new Promise(resolve => (finish = resolve)));
    const submitting = r.page.submit();
    await vi.waitFor(() => expect(taken(r)).toEqual([taskId, submitted]));
    vi.mocked(r.store.mediaSubmissions).mockResolvedValue(
      [submitted, nextId].map(id => ({ key: `submission-${id}`, idempotencyKey: id, firstSentAt: 'now' })) as never
    );
    r.run.mockResolvedValue({ ...r.outcome, kind: 'video', manifest: result, blob } as relayApi.MediaRelayResult);
    await visit(r, 'text-to-video');
    finish(r.outcome);
    await submitting;
    await settle();
    expect(taken(r)).toEqual([taskId, submitted, nextId]);
    expect([r.page.task()?.id, r.page.saved(), r.page.error()]).toEqual([nextId, true, '']);
  });

  it('更早的结果已经过期：记成待核对，接着取后面那个还在的，原因留着', async () => {
    const r = await openPage({ owner: accountA, status: 'completed' });
    const { result } = mediaTask('text-to-speech');
    const [expired] = (await r.read('tasks-v1')) as object[];
    await r.store.savePreferences([
      { key: 'tasks-v1', payload: JSON.stringify([{ ...expired, result }]), revision: 1 }
    ]);
    await addTask(r, { id: nextId, status: 'processing', result: null }, true);
    r.run.mockRejectedValueOnce(new ProviderFailure('平台媒体任务已过期。', false));
    await r.signIn(accountA);
    await settle();
    expect(taken(r)).toEqual([taskId, nextId]);
    expect([r.page.task()?.id, r.page.saved(), r.page.error()]).toEqual([
      nextId,
      true,
      '另一个任务：平台媒体任务已过期。'
    ]);
    const first = async () =>
      ((await r.read('tasks-v1')) as { id: string; status: string; acknowledged?: boolean }[]).find(
        row => row.id === taskId
      );
    expect((await first())?.status).toBe('needs_review');
    await r.signIn(accountA);
    await r.click('记录已核查');
    expect((await first())?.acknowledged).toBe(true);
    expect([r.page.task()?.id, r.page.saved(), r.page.error()]).toEqual([nextId, true, '']);
    expect(Object.keys(await r.read('relay-tasks-v1'))).toEqual([]);
  });

  describe.each([
    ['联合部署', true],
    ['独立部署', false]
  ])('%s', (_deployment, joint) => {
    /** 提交以后取结果时断了网。 */
    async function interrupted() {
      const r = await openPage({ owner: joint ? accountA : undefined, joint });
      await r.signIn(accountA);
      fill(r, nextId);
      r.run.mockRejectedValueOnce(new TypeError('network error'));
      await r.page.submit();
      expect([r.page.task()?.status, r.page.statusLabel(), r.page.error()]).toEqual([
        'processing',
        '等待取回结果',
        '结果还没有取完，刷新页面后会接着取回，不会重复扣积分。'
      ]);
      expect(Object.keys(await r.read('relay-tasks-v1'))).toEqual([nextId]);
      return r;
    }

    it('提交后取结果时断了网：任务和令牌留着，说明刷新后接着取；切走再切回来就取到，不再说没取完', async () => {
      const r = await interrupted();
      await visit(r, 'text-to-music');
      expect(r.page.error()).toContain('「TTS 配音」：结果还没有取完');
      await visit(r, 'text-to-speech');
      expect(taken(r)).toEqual([taskId, nextId, nextId]);
      expect([r.page.saved(), r.page.error()]).toEqual([true, '']);
    });

    it('没取完时又提交同样的内容：接着取原来的，不另外提交', async () => {
      const r = await interrupted();
      await r.page.submit();
      await settle();
      expect(taken(r)).toEqual([taskId, nextId, nextId]);
      expect(r.store.createMediaSubmission).toHaveBeenCalledOnce();
      expect([r.page.saved(), r.page.error()]).toEqual([true, '']);
    });

    it('配音还在生成就换到视频页，后来说不准结果：写明是配音的，在这一页就能核对，视频照样接着取', async () => {
      const r = await openPage({ owner: joint ? accountA : undefined, joint });
      const { request, ...video } = mediaTask('text-to-video').task;
      const videoId = '10000000-0000-4000-8000-000000000012';
      await r.signIn(accountA);
      fill(r, nextId);
      let fail!: (error: Error) => void;
      r.run.mockReturnValueOnce(new Promise((_resolve, reject) => (fail = reject)));
      const submitting = r.page.submit();
      await vi.waitFor(() => expect(taken(r)).toEqual([taskId, nextId]));
      await addTask(r, { ...video, id: videoId, request, status: 'processing', result: null, saved: undefined }, true);
      vi.mocked(r.store.mediaSubmissions).mockResolvedValue(
        [nextId, videoId].map(id => ({ key: `submission-${id}`, idempotencyKey: id, firstSentAt: 'now' })) as never
      );
      const { result, blob } = mediaTask('text-to-video');
      r.run.mockResolvedValue({ ...r.outcome, kind: 'video', manifest: result, blob } as relayApi.MediaRelayResult);
      await visit(r, 'text-to-video');
      expect(r.text()).toContain('「TTS 配音」的任务还在处理');
      fail(new ProviderFailure('平台没有回应。', false));
      await submitting;
      await settle();
      await r.signIn(accountA);
      expect(taken(r)).toEqual([taskId, nextId, videoId]);
      expect([r.page.task()?.id, r.page.saved(), r.page.error()]).toEqual([
        videoId,
        true,
        '「TTS 配音」：平台没有回应。'
      ]);
      await r.click('记录已核查');
      const rows = (await r.read('tasks-v1')) as { id: string; acknowledged?: boolean }[];
      expect(rows.find(row => row.id === nextId)?.acknowledged).toBe(true);
      expect([r.page.task()?.id, r.page.error()]).toEqual([videoId, '']);
      expect(r.text()).not.toContain('记录已核查');
    });
  });

  describe.each([
    ['联合部署', true, '登录方式：平台统一登录。'],
    ['独立部署', false, '登录方式：邮箱和密码。']
  ])('%s：「记录已核查」只有提交任务的本人能用', (_deployment, joint, method) => {
    type Page = Awaited<ReturnType<typeof openPage>>;
    const recordKey = joint ? 'relay-owners-v1' : 'relay-submitters-v1';
    const deployed = { joint };
    /** 打开一个等人核对的配音任务；`owner` 是记下的提交账号，以前的版本没有。 */
    async function openReview(owner?: string) {
      const r = await openPage({ joint, status: 'needs_review' });
      if (owner)
        await r.store.savePreferences([
          { key: recordKey, payload: JSON.stringify({ [taskId]: owner }), revision: null }
        ]);
      return r;
    }
    /** 任务、令牌、提交记录和平台上的任务都没动。 */
    async function untouched(r: Page) {
      await r.page.acknowledge();
      expect((await rows(r))[0].acknowledged).toBeUndefined();
      expect(Object.keys(await r.read('relay-tasks-v1'))).toEqual([taskId]);
      expect(r.store.markMediaSubmissionHandled).not.toHaveBeenCalled();
      expect(r.remove).not.toHaveBeenCalled();
    }
    const rows = async (r: Page) =>
      (await r.read('tasks-v1')) as { id: string; status: string; acknowledged?: boolean }[];

    it('本人核对完就能记录，平台上的任务随后清掉', async () => {
      const r = await openReview(accountA);
      await r.signIn(accountA);
      expect(r.reviewButton()).toEqual({ enabled: true, reason: null });
      await r.click('记录已核查');
      expect((await rows(r))[0].acknowledged).toBe(true);
      expect(r.remove).toHaveBeenCalledOnce();
      expect([r.reviewButton(), await r.read('relay-tasks-v1')]).toEqual([null, {}]);
    });

    it('平台后来不再开放这项能力：填写的部分收起来，没核对的任务照样能核对', async () => {
      const r = await openReview(accountA);
      r.page.capabilities.set({ revision: 2, capabilities: [] });
      await r.signIn(accountA);
      expect(r.text()).toContain('平台还没有开放「TTS 配音」');
      expect(r.text()).not.toContain('生成媒体');
      expect(r.reviewButton()).toEqual({ enabled: true, reason: null });
      await r.click('记录已核查');
      expect((await rows(r))[0].acknowledged).toBe(true);
    });

    it('别人登录时没有按钮，说明怎么登录、不说原账号是谁；本人回来能记录', async () => {
      const r = await openReview(accountA);
      await r.signIn(accountB);
      await untouched(r);
      expect(r.reviewButton()).toBeNull();
      expect(r.text()).toContain(`这个任务由另一个账号提交，请用原账号登录后再核对。${method}`);
      // 自己没有要核对的，看过一次就停下
      const reads = vi.mocked(r.store.collection).mock.calls.length;
      await settle();
      expect(r.store.collection).toHaveBeenCalledTimes(reads);
      expect(r.text()).not.toContain(accountA);
      await r.signIn(accountA);
      expect(r.reviewButton()).toEqual({ enabled: true, reason: null });
    });

    it('没登录时按钮停用，说明用哪种方式登录；登录过的账号退出以后也一样', async () => {
      const r = await openReview(accountA);
      for (const before of [null, accountB, accountA]) {
        await r.signIn(before);
        await r.signIn(null);
        await untouched(r);
        expect(r.reviewButton()).toEqual({
          enabled: false,
          reason: `请用提交这个任务的账号登录，再记录核查。${method}`
        });
        expect(r.text()).not.toContain(accountA);
      }
    });

    it.each([
      ['还没核对完', '', '账号还没有核对完，核对完才能记录核查。'],
      ['被平台拒绝', '没有此应用权限，请联系平台管理员。', '没有此应用权限，请联系平台管理员。']
    ])('账号%s时按钮停用，写明原因；核对完就能记录', async (_state, refusal, reason) => {
      const r = await openReview(accountA);
      await r.signInState({ ...deployed, refusal });
      await untouched(r);
      expect(r.reviewButton()).toEqual({ enabled: false, reason });
      await r.signIn(accountA);
      expect(r.reviewButton()).toEqual({ enabled: true, reason: null });
    });

    it('旧任务没有记下账号：没登录不能记录，哪个账号核对完都能，不会一直留着', async () => {
      const r = await openReview();
      await r.signIn(null);
      await untouched(r);
      expect(r.reviewButton()?.enabled).toBe(false);
      await r.signIn(accountB);
      await r.click('记录已核查');
      expect((await rows(r))[0].acknowledged).toBe(true);
    });

    it('部署没有可用的账号服务：没记下账号的不用登录，记着账号的等服务恢复', async () => {
      const old = await openReview();
      await old.signInState({ available: false, signedOut: true });
      expect(old.reviewButton()).toEqual({ enabled: true, reason: null });
      TestBed.resetTestingModule();
      const r = await openReview(accountA);
      await r.signInState({ available: false, signedOut: true });
      await untouched(r);
      expect(r.reviewButton()).toEqual({
        enabled: false,
        reason: '账号服务还没有启用，恢复以后才能登录并记录核查。'
      });
    });

    it('在设置里断开了同步：说明从哪里登录', async () => {
      const r = await openReview(accountA);
      await r.signInState({ disconnected: true, signedOut: true });
      await untouched(r);
      expect(r.reviewButton()?.reason).toContain('「登录平台账号」');
      expect(r.reviewButton()?.reason).toContain(method);
    });

    it('提示写在另一个媒体页时，旁边的按钮也只有本人能点；别人看不到这条提示，本人回来还在', async () => {
      const r = await openPage({ joint });
      await r.signIn(accountA);
      fill(r, nextId);
      r.run.mockRejectedValueOnce(new ProviderFailure('平台没有回应。', false));
      await r.page.submit();
      await visit(r, 'text-to-music');
      const problem = '「TTS 配音」：平台没有回应。';
      expect([r.page.error(), r.reviewButton()]).toEqual([problem, { enabled: true, reason: null }]);
      r.remove.mockClear();

      await r.signIn(null);
      const task = r.page.reviewTask()!;
      expect(r.page.error()).toBe(problem);
      expect(r.reviewButton()).toEqual({ enabled: false, reason: `请用提交这个任务的账号登录，再记录核查。${method}` });
      await r.page.acknowledge(task);
      await r.signIn(accountB);
      await r.page.acknowledge(task);
      expect([r.page.error(), r.reviewButton()]).toEqual(['', null]);
      expect(r.remove).not.toHaveBeenCalled();

      await r.signIn(accountA);
      expect(r.page.error()).toBe(problem);
      await r.click('记录已核查');
      expect((await rows(r)).find(row => row.id === nextId)?.acknowledged).toBe(true);
    });

    it('两个账号都有要核对的任务：登录以后显示自己的', async () => {
      const r = await openReview(accountA);
      const [task] = (await r.read('tasks-v1')) as object[];
      await addTask(r, { ...task, id: nextId }, true);
      await r.store.savePreferences([
        { key: recordKey, payload: JSON.stringify({ [taskId]: accountA, [nextId]: accountB }), revision: null }
      ]);
      await r.signIn(null);
      for (const [account, id] of [
        [accountA, taskId],
        [accountB, nextId],
        [accountA, taskId]
      ]) {
        await r.signIn(account);
        expect([r.page.task()?.id, r.reviewButton()]).toEqual([id, { enabled: true, reason: null }]);
      }
      expect(r.run).not.toHaveBeenCalled();
    });

    it('提交和别人那个待核对的任务一样的内容：说明要改内容，不叫他去核对', async () => {
      const r = await openReview(accountA);
      await r.signIn(accountB);
      fill(r, nextId);
      r.page.text.set('测试文本');
      await r.page.submit();
      expect(r.run).not.toHaveBeenCalled();
      expect(r.page.error()).toBe(log.duplicateSubmission);
      expect(log.duplicateSubmission).not.toContain('核对');
    });

    it('已经登录才打开页面，别人要核对的任务更新：显示自己的', async () => {
      const r = await openReview(accountA);
      const [task] = (await r.read('tasks-v1')) as object[];
      await addTask(r, { ...task, id: nextId }, true);
      await r.store.savePreferences([
        { key: recordKey, payload: JSON.stringify({ [taskId]: accountA, [nextId]: accountB }), revision: null }
      ]);
      expect((await rows(r)).map(row => row.id)).toEqual([nextId, taskId]);
      await r.signIn(accountA);
      expect([r.page.task()?.id, r.reviewButton()]).toEqual([taskId, { enabled: true, reason: null }]);
    });

    it('页面打开以后，另一个标签页又记下一个别人的任务：换了账号不会当成没记下账号的旧任务', async () => {
      const r = await openReview(accountA);
      await r.signIn(accountA);
      const [task] = (await r.read('tasks-v1')) as object[];
      await addTask(r, { ...task, id: nextId }, true);
      await r.store.savePreferences([
        { key: recordKey, payload: JSON.stringify({ [taskId]: accountA, [nextId]: accountA }), revision: null }
      ]);
      await r.signIn(accountB);
      expect([r.reviewButton(), r.page.foreignTask()]).toEqual([null, true]);
    });
  });

  it('独立部署记下提交账号以后，不登录也照样接着取', async () => {
    const r = await openPage({ joint: false });
    await r.store.savePreferences([
      { key: 'relay-submitters-v1', payload: JSON.stringify({ [taskId]: accountA }), revision: null }
    ]);
    await r.signIn(null);
    expect(taken(r)).toEqual([taskId]);
    expect(r.run.mock.calls[0][0].authorize).toBeUndefined();
    expect(r.page.saved()).toBe(true);
  });

  it('独立部署取着别人的任务，结果说不准：不叫现在的账号去核对，本人回来再说', async () => {
    const r = await openPage({ joint: false });
    await r.store.savePreferences([
      { key: 'relay-submitters-v1', payload: JSON.stringify({ [taskId]: accountA }), revision: null }
    ]);
    r.run.mockRejectedValueOnce(new ProviderFailure('平台没有回应。', false));
    await r.signIn(accountB);
    expect([r.page.task()?.status, r.page.error(), r.reviewButton()]).toEqual(['needs_review', '', null]);
    expect(r.text()).toContain('另一个账号');
    await r.signIn(accountA);
    expect([r.page.error(), r.reviewButton()?.enabled]).toEqual(['平台没有回应。', true]);
  });

  it('独立部署先取着别人的任务，结果说不准：换成自己要核对的那个', async () => {
    const r = await openPage({ joint: false });
    const [task] = (await r.read('tasks-v1')) as object[];
    const delivery = { status: 'unavailable', expiresAt: null, acknowledgedAt: null };
    const failure = { category: 'dispatch_uncertain', retryable: true };
    await addTask(r, { ...task, id: nextId, status: 'needs_review', delivery, failure }, true);
    await r.store.savePreferences([
      {
        key: 'relay-submitters-v1',
        payload: JSON.stringify({ [taskId]: accountA, [nextId]: accountB }),
        revision: null
      }
    ]);
    r.run.mockRejectedValueOnce(new ProviderFailure('平台没有回应。', false));
    await r.signIn(accountB);
    await settle();
    expect(taken(r)).toEqual([taskId]);
    expect([r.page.task()?.id, r.page.error(), r.page.reviewTask()]).toEqual([nextId, '', null]);
  });

  it('独立部署核对完账号不会重新去取没取成的任务', async () => {
    const r = await openPage({ joint: false });
    r.run.mockRejectedValueOnce(new TypeError('network error'));
    await r.signIn(null);
    expect(taken(r)).toEqual([taskId]);
    await r.signIn(accountA);
    expect(taken(r)).toEqual([taskId]);
  });

  it('存好以后换到音乐页提交：正在处理的是音乐，不说成配音', async () => {
    const r = await openPage({ owner: accountA });
    await r.signIn(accountA);
    await visit(r, 'text-to-music');
    fill(r, nextId);
    r.page.capabilities.set(musicCatalog);
    r.page.musicDuration.set(30);
    r.page.musicInstrumental.set(true);
    let answer!: (value: never) => void;
    Object.assign(r.page.client(), { credits: vi.fn(() => new Promise(resolve => (answer = resolve))) });
    const submitting = r.page.submit();
    await r.signIn(accountA);
    expect(r.page.busy()).toBe(true);
    expect(r.text()).toContain('正在处理，请保持页面打开');
    expect(r.text()).not.toContain('「TTS 配音」');
    answer({ account: { available: 0 } } as never);
    await submitting;
    expect(r.page.error()).toContain('可用积分不足');
  });

  it('新提交的存好以后接着取更早没取完的：说明现在这个不是刚才提交的', async () => {
    const r = await openPage({ owner: accountA });
    r.run.mockRejectedValueOnce(new TypeError('network error'));
    await r.signIn(accountA);
    fill(r, nextId);
    await r.page.submit();
    await settle();
    await r.signIn(accountA);
    expect(taken(r)).toEqual([taskId, nextId, taskId]);
    expect([r.page.resultTask()?.id, r.page.saved()]).toEqual([taskId, true]);
    expect(r.text()).toContain('之前的结果');
    expect(r.text()).not.toContain('已生成结果');
    expect(r.text()).toContain('最近一次提交的已经生成并保存到本机。');
    await visit(r, 'text-to-music');
    expect(r.text()).not.toContain('最近一次提交的');
  });

  it('生成时换过页，存好以后显示的是更早的结果：说明刚提交的已经存好，同样的内容不再扣一次积分', async () => {
    const r = await openPage({ owner: accountA });
    r.run.mockRejectedValueOnce(new TypeError('network error'));
    await r.signIn(accountA);
    fill(r, nextId);
    let finish!: (value: relayApi.MediaRelayResult) => void;
    r.run.mockReturnValueOnce(new Promise(resolve => (finish = resolve)));
    const submitting = r.page.submit();
    await vi.waitFor(() => expect(taken(r)).toEqual([taskId, nextId]));
    await visit(r, 'text-to-music', 'text-to-speech');
    finish(r.outcome);
    await submitting;
    await settle();
    await r.signIn(accountA);
    expect([r.page.resultTask()?.id, r.page.saved()]).toEqual([taskId, true]);
    expect(r.text()).toContain('最近一次提交的已经生成并保存到本机。');
    fill(r, nextId);
    await r.page.submit();
    expect(r.store.createMediaSubmission).not.toHaveBeenCalled();
    expect(r.page.error()).toBe('同样的内容已经生成并保存到本机。要再生成一次，请改一下内容或选项。');
  });

  it('音乐页刚提交、还在核对积分就换回配音页：没在取的配音不写「正在生成」', async () => {
    const r = await openPage({ owner: accountA });
    r.run.mockRejectedValueOnce(new TypeError('network error'));
    await r.signIn(accountA);
    r.set('initialOperation', 'text-to-music');
    await r.signIn(accountA);
    fill(r, nextId);
    r.page.capabilities.set(musicCatalog);
    r.page.musicDuration.set(30);
    r.page.musicInstrumental.set(true);
    let answer!: (value: never) => void;
    Object.assign(r.page.client(), { credits: vi.fn(() => new Promise(resolve => (answer = resolve))) });
    const submitting = r.page.submit();
    await visit(r, 'text-to-speech');
    expect(r.text()).toContain('「生成音乐」的任务还在处理');
    expect(r.page.statusLabel()).toBe('等待取回结果');
    answer({ account: { available: 0 } } as never);
    await submitting;
  });

  describe('文件已经存进本机，只差记成已保存', () => {
    /** 文件存好以后停在 `moment`，再打开时平台上的任务已经过期。 */
    async function reopenExpired(moment: string, file: () => Promise<Blob>) {
      const r = await openPage({ owner: accountA });
      const write = vi.mocked(r.store.savePreferences).getMockImplementation()!;
      if (moment === '平台还没确认就断了网')
        vi.mocked(r.outcome.confirm).mockRejectedValueOnce(new TypeError('network error'));
      else
        vi.mocked(r.store.savePreferences).mockImplementation(async changes => {
          if (!changes.some(change => change.payload.includes('"saved":true'))) return write(changes);
          vi.mocked(r.store.savePreferences).mockImplementation(write);
          throw new Error('空间不足');
        });
      await r.signIn(accountA);
      expect(r.store.saveMediaResult).toHaveBeenCalledOnce();
      vi.mocked(r.store.assetBlob).mockImplementation(file);
      r.run.mockRejectedValue(new ProviderFailure('平台媒体任务已过期或不可读（HTTP 404）。', false));
      await visit(r, 'text-to-music', 'text-to-speech');
      await settle();
      return { ...r, row: async () => ((await r.read('tasks-v1')) as object[])[0] };
    }

    it.each(['平台还没确认就断了网', '写「已保存」没写成'])(
      '%s，过期以后再打开：算存好了，不要人核对，也不丢结果',
      async moment => {
        const r = await reopenExpired(moment, async () => new Blob(['fixture']));
        expect(await r.row()).toMatchObject({
          id: taskId,
          status: 'completed',
          saved: true,
          result: { kind: 'audio' }
        });
        expect((await r.store.mediaSubmissions()).map(item => item.resultHandled)).toEqual([true]);
        expect(await r.read('relay-tasks-v1')).toEqual({});
        expect([r.page.error(), r.page.statusLabel(), r.page.busy()]).toEqual(['', '已保存到本机', false]);
      }
    );

    it('本机的文件一时读不出来：保持原状，不记成待核查', async () => {
      const r = await reopenExpired('平台还没确认就断了网', async () => {
        throw new LocalMediaError('unavailable', '本地媒体暂不可读，未删除持久文件。');
      });
      expect(await r.row()).toMatchObject({ status: 'completed', result: { kind: 'audio' } });
      expect(r.page.error()).toBe('本地媒体暂不可读，未删除持久文件。');
      expect(Object.keys(await r.read('relay-tasks-v1'))).toEqual([taskId]);
    });

    it('本机没有文件：照旧记成待核查', async () => {
      const r = await reopenExpired('平台还没确认就断了网', async () => {
        throw new LocalMediaError('corrupt', '当前账号没有可读的本地媒体。');
      });
      expect(await r.row()).toMatchObject({ status: 'needs_review', result: null });
    });
  });

  it.each(['一直存不进本机', '一直取不到'])('前一个任务%s：后面还能取的照样取到，不会来回反复取', async reason => {
    const r = await openPage({ owner: accountA, status: 'completed' });
    const { result } = mediaTask('text-to-speech');
    const [first] = (await r.read('tasks-v1')) as object[];
    await r.store.savePreferences([{ key: 'tasks-v1', payload: JSON.stringify([{ ...first, result }]), revision: 1 }]);
    await addTask(r, { id: nextId, status: 'processing', result: null }, true);
    if (reason === '一直取不到')
      r.run.mockImplementation(async ({ id }) => {
        if (id === taskId) throw new relayApi.RelayContinuationFailure('媒体结果暂不可读取，请刷新继续原任务。');
        return r.outcome;
      });
    else
      vi.mocked(r.store.saveMediaResult).mockImplementation(async job => {
        if (job.id === taskId) throw new Error('空间不足');
        return undefined as never;
      });
    await r.signIn(accountA);
    await settle();
    await settle();
    // 没取到的，别的取完再回来试一次；取到了没存成的一直在页面上，不用再取
    expect(taken(r)).toEqual(reason === '一直取不到' ? [taskId, nextId, taskId] : [taskId, nextId]);
    const rows = (await r.read('tasks-v1')) as { id: string; saved?: boolean }[];
    expect(rows.find(row => row.id === nextId)?.saved).toBe(true);
    expect([r.page.task()?.id, r.page.saved() && r.page.resultTask()?.id === taskId, r.page.error()]).toEqual([
      taskId,
      false,
      reason === '一直取不到' ? '媒体结果暂不可读取，请刷新继续原任务。' : '空间不足'
    ]);
    if (reason === '一直取不到') return;
    await r.page.retrySave();
    await settle();
    expect(taken(r)).toHaveLength(2);
  });

  /** 前一个任务取到了、没存进本机，后面还有一个没取完的。 */
  async function openUnsaved() {
    const r = await openPage({ owner: accountA, status: 'completed' });
    const { result } = mediaTask('text-to-speech');
    const [first] = (await r.read('tasks-v1')) as object[];
    await r.store.savePreferences([{ key: 'tasks-v1', payload: JSON.stringify([{ ...first, result }]), revision: 1 }]);
    await addTask(r, { id: nextId, status: 'processing', result: null }, true);
    const savedIds = async () =>
      ((await r.read('tasks-v1')) as { id: string; saved?: boolean }[]).filter(row => row.saved).map(row => row.id);
    return { ...r, savedIds };
  }

  it('下载走和图片一样的保存：给出原文件，保存失败时写出原因', async () => {
    const r = await openPage({ owner: accountA });
    await r.signIn(accountA);
    const save = vi.spyOn(backend, 'interceptDownload').mockResolvedValue();
    const press = async () => {
      r.fixture.detectChanges();
      const link = [...(r.fixture.nativeElement as HTMLElement).querySelectorAll('a')].find(item => item.download)!;
      link.addEventListener('click', event => event.preventDefault());
      link.click();
      await settle();
      const [, url, name, source] = save.mock.lastCall!;
      expect(url).toBe(r.page.downloadUrl());
      return { name, blob: await source() };
    };
    expect(await press()).toEqual({ name: `audio-${taskId}.wav`, blob: r.outcome.blob });
    save.mockRejectedValueOnce(new Error('目标目录不可写'));
    await press();
    r.fixture.detectChanges();
    expect(r.text()).toContain('文件保存未完成，请重试；结果保留。原因：目标目录不可写');
    await press();
    r.fixture.detectChanges();
    expect(r.text()).not.toContain('文件保存未完成');

    // 转写给的是文字，不是平台回的 JSON
    const { task, result, blob } = mediaTask('speech-to-text');
    const received = { kind: 'transcript', manifest: result, blob } as unknown as relayApi.MediaRelayResult;
    (r.page as unknown as { setResult(task: object, value: object): void }).setResult(task, received);
    r.fixture.detectChanges();
    const transcript = await press();
    expect([transcript.name, transcript.blob.type]).toEqual([`transcript-${taskId}.txt`, 'text/plain;charset=utf-8']);
  });

  it('空间满了，两个都存不进本机：先取到的一直能下载、能重试，不会被后面的顶掉', async () => {
    const r = await openUnsaved();
    const full = () => Promise.reject(new Error('空间不足'));
    vi.mocked(r.store.saveMediaResult).mockImplementation(full);
    let finish!: (value: relayApi.MediaRelayResult) => void;
    r.run.mockResolvedValueOnce(r.outcome).mockReturnValueOnce(new Promise(resolve => (finish = resolve)));
    await r.signIn(accountA);
    // 后面那个还在生成
    expect([taken(r), r.page.busy()]).toEqual([[taskId, nextId], true]);
    const url = r.page.downloadUrl();
    expect(url).not.toBeNull();
    expect(r.text()).toContain(`下载 audio-${taskId}.wav`);
    expect(r.text()).toContain('重试保存到本机');
    finish(r.outcome);
    await r.signIn(accountA);
    expect([r.page.busy(), r.page.resultTask()?.id, r.page.downloadUrl()]).toEqual([false, taskId, url]);
    expect([r.page.statusLabel(), r.page.error()]).toEqual(['结果待保存', '另一个任务：空间不足']);
    // 腾出空间以后重试：存好这个，再去取另一个
    vi.mocked(r.store.saveMediaResult).mockResolvedValue(undefined as never);
    await r.click('重试保存到本机');
    await settle();
    expect(taken(r)).toEqual([taskId, nextId, nextId]);
    expect((await r.savedIds()).sort()).toEqual([taskId, nextId]);
    expect([r.page.saved(), r.page.error()]).toEqual([true, '']);
  });

  it.each(['存不进本机', '平台说要重新登录'])(
    '结果%s的时候账号失效了，重新登录以后：不用点重试也接着存好，再取等着的那个',
    async reason => {
      const r = await openUnsaved();
      if (reason === '存不进本机') vi.mocked(r.store.saveMediaResult).mockRejectedValueOnce(new Error('空间不足'));
      else vi.mocked(r.outcome.confirm).mockRejectedValueOnce(refused());
      let finish!: (value: relayApi.MediaRelayResult) => void;
      r.run.mockReturnValueOnce(new Promise(resolve => (finish = resolve)));
      await r.signIn(accountA);
      await r.signIn(null);
      finish(r.outcome);
      await settle();
      expect([taken(r), r.page.saved()]).toEqual([[taskId], false]);
      await r.signIn(accountA);
      await settle();
      expect(taken(r)).toEqual([taskId, nextId]);
      expect((await r.savedIds()).sort()).toEqual([taskId, nextId]);
      expect([r.page.saved(), r.page.error()]).toEqual([true, '']);
    }
  );

  it('一个总存不进本机，一个上次没取到：新提交的存好以后，两个都再试一次', async () => {
    const r = await openUnsaved();
    const thirdId = '10000000-0000-4000-8000-000000000012';
    vi.mocked(r.store.saveMediaResult).mockImplementation(async job => {
      if (job.id === taskId) throw new Error('空间不足');
      return undefined as never;
    });
    r.run.mockResolvedValueOnce(r.outcome);
    r.run.mockRejectedValueOnce(new relayApi.RelayContinuationFailure('媒体结果暂不可读取，请刷新继续原任务。'));
    await r.signIn(accountA);
    await settle();
    expect(taken(r)).toEqual([taskId, nextId]);
    fill(r, thirdId);
    const submissions = [taskId, nextId, thirdId].map(id => ({ key: id, idempotencyKey: id, firstSentAt: 'now' }));
    vi.mocked(r.store.mediaSubmissions).mockResolvedValue(submissions as never);
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    await r.page.submit();
    await settle();
    await settle();
    expect(taken(r)).toEqual([taskId, nextId, thirdId, taskId, nextId]);
    expect((await r.savedIds()).sort()).toEqual([nextId, thirdId]);
    expect([r.page.resultTask()?.id, r.page.saved()]).toEqual([taskId, false]);
  });

  it('先后两个都没取到，新提交的存好以后：前一个存不进本机，也照样去取后一个', async () => {
    const r = await openPage({ owner: accountA });
    const thirdId = '10000000-0000-4000-8000-000000000012';
    const submissions = [taskId, nextId, thirdId].map(id => ({ key: id, idempotencyKey: id, firstSentAt: 'now' }));
    const unavailable = new relayApi.RelayContinuationFailure('媒体结果暂不可读取，请刷新继续原任务。');
    r.run.mockRejectedValueOnce(unavailable).mockRejectedValueOnce(unavailable);
    vi.mocked(r.store.saveMediaResult).mockImplementation(async job => {
      if (job.id === nextId) throw new Error('空间不足');
      return undefined as never;
    });
    await r.signIn(accountA);
    for (const id of [nextId, thirdId]) {
      fill(r, id);
      vi.mocked(r.store.mediaSubmissions).mockResolvedValue(submissions as never);
      r.page.text.set(`第 ${id} 段`);
      await r.page.submit();
      await settle();
    }
    await settle();
    expect(taken(r)).toEqual([taskId, nextId, thirdId, nextId, taskId]);
    const rows = (await r.read('tasks-v1')) as { id: string; saved?: boolean }[];
    expect(
      rows
        .filter(row => row.saved)
        .map(row => row.id)
        .sort()
    ).toEqual([taskId, thirdId]);
    expect([r.page.resultTask()?.id, r.page.saved()]).toEqual([nextId, false]);
  });

  it('同意换掉没保存成的结果，新的那个后来才取到、也存不进本机：显示新的，能下载', async () => {
    const r = await openPage({ owner: accountA });
    vi.mocked(r.store.saveMediaResult).mockRejectedValue(new Error('空间不足'));
    await r.signIn(accountA);
    fill(r, nextId);
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    r.run.mockRejectedValueOnce(new relayApi.RelayContinuationFailure('媒体结果暂不可读取，请刷新继续原任务。'));
    await r.page.submit();
    expect([r.page.task()?.id, r.page.resultTask()?.id]).toEqual([nextId, taskId]);
    // 再点一次「生成媒体」就是接着取它
    await r.page.submit();
    await settle();
    expect(taken(r)).toEqual([taskId, nextId, nextId]);
    expect([r.page.resultTask()?.id, r.page.task()?.id, r.page.error()]).toEqual([nextId, nextId, '空间不足']);
    expect(r.page.downloadUrl()).not.toBeNull();
  });

  it('结果一直没存成，过了 24 小时才重试：文件存好就算存好，不会一直说没有确认', async () => {
    const r = await openPage({ owner: accountA });
    vi.mocked(r.store.saveMediaResult).mockRejectedValueOnce(new Error('空间不足'));
    await r.signIn(accountA);
    vi.mocked(r.outcome.confirm).mockRejectedValue(
      new ProviderFailure('平台媒体结算尚未确认（HTTP 404）。请核对平台任务，系统不会自动重发。', false, 404)
    );
    await r.page.retrySave();
    await settle();
    expect([r.page.saved(), r.page.error(), r.page.statusLabel()]).toEqual([true, '', '已保存到本机']);
    expect((await r.store.mediaSubmissions()).map(item => item.resultHandled)).toEqual([true]);
    expect(await r.read('relay-tasks-v1')).toEqual({});
  });

  it('点了重试保存马上换页：照样向平台确认，记成已保存', async () => {
    const r = await openPage({ owner: accountA });
    vi.mocked(r.store.saveMediaResult).mockRejectedValueOnce(new Error('空间不足'));
    await r.signIn(accountA);
    expect(r.page.saved()).toBe(false);
    const retrying = r.page.retrySave();
    await visit(r, 'text-to-music');
    await retrying;
    await settle();
    expect(r.outcome.confirm).toHaveBeenCalledOnce();
    expect(((await r.read('tasks-v1')) as object[])[0]).toMatchObject({ id: taskId, saved: true });
    expect(r.page.error()).toBe('');
  });

  it('外层页面先把令牌清掉了：写冲突时再读一次，已经没有就算清好', async () => {
    const r = await openPage({ owner: accountA });
    vi.mocked(r.store.savePreference).mockImplementationOnce(async () => {
      await r.store.savePreferences([{ key: 'relay-tasks-v1', payload: '{}', revision: 1 }]);
      throw new LocalMediaError('conflict', '另一标签页已修改设置，请刷新后重试。');
    });
    await r.signIn(accountA);
    expect([r.page.saved(), r.page.message(), await r.read('relay-tasks-v1')]).toEqual([true, '', {}]);
  });

  it('排在前面的先取完，再取断过网的这个：取到以后不再说它没取完', async () => {
    const r = await openPage({ owner: accountA });
    vi.mocked(r.store.saveMediaResult).mockRejectedValueOnce(new Error('空间不足'));
    await r.signIn(accountA);
    fill(r, nextId);
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    r.run.mockRejectedValueOnce(new TypeError('network error'));
    await r.page.submit();
    await visit(r, 'text-to-music', 'text-to-speech');
    await settle();
    expect(taken(r)).toEqual([taskId, nextId, taskId, nextId]);
    expect([r.page.task()?.id, r.page.saved(), r.page.error()]).toEqual([nextId, true, '']);
  });

  it('已经核查过的内容又提交：说明不带到别的媒体页，那里也没有点了没用的按钮', async () => {
    const r = await openPage({ owner: accountA, status: 'needs_review' });
    await r.signIn(accountA);
    await r.page.acknowledge();
    fill(r, nextId);
    r.page.text.set('测试文本');
    await r.page.submit();
    expect(r.page.error()).toContain('已经记录核查');
    await visit(r, 'text-to-music');
    expect(r.page.error()).toBe('');
    expect(r.text()).not.toContain('记录已核查');
  });

  it('提交没成时接着取等着的任务：没成的原因还在', async () => {
    const r = await openPage({ owner: accountA });
    await r.signIn(null);
    r.set('authReady', true);
    fill(r, nextId);
    let answer!: (value: never) => void;
    Object.assign(r.page.client(), {
      authorization: vi.fn(async () => access),
      credits: vi.fn(() => new Promise(resolve => (answer = resolve)))
    });
    const submitting = r.page.submit();
    await r.signIn(accountA);
    answer({ account: { available: 0 } } as never);
    await submitting;
    await settle();
    expect(taken(r)).toEqual([taskId]);
    expect([r.page.saved(), r.page.error()]).toEqual([true, '可用积分不足，本次需要 1 积分。']);
  });

  it('配音的结果在音乐页出来：写明是配音的', async () => {
    const r = await openPage({ owner: accountA });
    let finish!: (value: relayApi.MediaRelayResult) => void;
    r.run.mockReturnValueOnce(new Promise(resolve => (finish = resolve)));
    await r.signIn(accountA);
    await visit(r, 'text-to-music');
    finish(r.outcome);
    await settle();
    await r.signIn(accountA);
    expect(r.page.saved()).toBe(true);
    expect(r.text()).toContain('「TTS 配音」的结果');
    expect(r.text()).not.toContain('已生成结果');
  });

  it('和任务无关的提示换到别的媒体页就不再显示', async () => {
    const r = await openPage({ owner: accountA });
    await r.signIn(accountA);
    fill(r, nextId);
    Object.assign(r.page.client(), { credits: vi.fn(async () => ({ account: { available: 0 } })) });
    await r.page.submit();
    expect(r.page.error()).toContain('可用积分不足');
    await visit(r, 'text-to-music');
    expect(r.page.error()).toBe('');
  });

  it.each(['新任务还在生成', '新任务已经存好'])('%s时账号才核对完：接着取等它的那个', async moment => {
    const r = await openPage({ owner: accountA });
    await r.signIn(null);
    r.set('authReady', true);
    fill(r, nextId);
    Object.assign(r.page.client(), { authorization: vi.fn(async () => access) });
    let finish!: (value: relayApi.MediaRelayResult) => void;
    r.run.mockReturnValueOnce(new Promise(resolve => (finish = resolve)));
    const submitting = r.page.submit();
    await vi.waitFor(() => expect(taken(r)).toEqual([nextId]));
    if (moment === '新任务还在生成') await r.signIn(accountA);
    finish(r.outcome);
    await submitting;
    await r.signIn(accountA);
    await settle();
    expect(taken(r)).toEqual([nextId, taskId]);
    expect([r.page.task()?.id, r.page.saved(), r.page.error()]).toEqual([taskId, true, '']);
  });

  it('存好以后换到别的媒体页：不显示上一页的任务状态，切回来还是「已保存到本机」', async () => {
    const r = await openPage({ owner: accountA });
    await r.signIn(accountA);
    expect(r.text()).toContain('已保存到本机');
    await visit(r, 'text-to-music');
    expect(r.text()).not.toMatch(/结果待保存|已保存到本机/);
    await visit(r, 'text-to-speech');
    expect(r.text()).toContain('已保存到本机');
    expect(r.text()).not.toContain('结果待保存');
  });

  describe('同一份副本开着两个标签页', () => {
    /** 再开一个标签页，本机数据是同一份。 */
    async function anotherTab(r: Awaited<ReturnType<typeof openPage>>) {
      const fixture = TestBed.createComponent(MediaGeneration);
      const inputs = {
        client: r.page.client(),
        store: r.store,
        workspaceKey: 'fixture-workspace',
        appSessionRequired: true,
        relayAccount: accountA,
        authReady: true
      };
      for (const [name, value] of Object.entries(inputs)) fixture.componentRef.setInput(name, value);
      fixture.detectChanges();
      await settle();
      return fixture.componentInstance;
    }

    it.each(['接着取', '新提交'])('%s的任务由一个标签页取，另一个等它处理完，不改它记下的结果', async kind => {
      const r = await openPage({ owner: accountA });
      if (kind === '新提交') {
        await r.signIn(accountA);
        fill(r, nextId);
      }
      let finish!: (value: relayApi.MediaRelayResult) => void;
      r.run.mockReturnValueOnce(new Promise(resolve => (finish = resolve)));
      // 平台上的任务清掉以后再来取，只会得到「已过期」
      r.run.mockRejectedValue(new ProviderFailure('平台媒体任务已过期。', false));
      const working = kind === '新提交' ? r.page.submit() : r.signIn(accountA);
      const id = kind === '新提交' ? nextId : taskId;
      await vi.waitFor(() => expect(taken(r).at(-1)).toBe(id));
      const calls = taken(r).length;
      const other = await anotherTab(r);
      expect([other.task()?.id, other.busy()]).toEqual([id, true]);
      finish(r.outcome);
      await working;
      await settle();
      expect(taken(r)).toHaveLength(calls);
      expect([r.page.saved(), other.task()?.saved, other.busy(), other.error()]).toEqual([true, true, false, '']);
      expect(((await r.read('tasks-v1')) as object[])[0]).toMatchObject({ id, status: 'completed', saved: true });
      expect(await r.read('relay-tasks-v1')).toEqual({});
    });

    it('没保存成的结果被另一个标签页存好了：再点重试保存，不重复存也不重复确认', async () => {
      const r = await openPage({ owner: accountA });
      vi.mocked(r.store.saveMediaResult).mockRejectedValueOnce(new Error('空间不足'));
      await r.signIn(accountA);
      expect(r.page.saved()).toBe(false);
      const other = await anotherTab(r);
      expect(other.saved()).toBe(true);
      vi.mocked(r.outcome.confirm).mockRejectedValue(new ProviderFailure('平台媒体结算尚未确认。', false));
      await r.page.retrySave();
      expect([r.page.saved(), r.page.error(), r.page.task()?.saved]).toEqual([true, '', true]);
      expect(r.outcome.confirm).toHaveBeenCalledOnce();
      expect(r.store.saveMediaResult).toHaveBeenCalledTimes(2);
    });

    it('没取完的被另一个标签页取好了：换页回来说明已经存好，同样的内容不再扣一次积分', async () => {
      const r = await openPage({ owner: accountA });
      r.run.mockRejectedValueOnce(new relayApi.RelayContinuationFailure('媒体结果暂不可读取，请刷新继续原任务。'));
      await r.signIn(accountA);
      expect(r.page.statusLabel()).toBe('等待取回结果');
      expect((await anotherTab(r)).saved()).toBe(true);
      await visit(r, 'text-to-music', 'text-to-speech');
      expect([r.page.statusLabel(), r.page.error()]).toEqual(['已保存到本机', '']);
      fill(r, nextId);
      r.page.text.set((r.page.task()!.request as { text: string }).text);
      await r.page.submit();
      expect(r.store.createMediaSubmission).not.toHaveBeenCalled();
      expect(r.page.error()).toBe('同样的内容已经生成并保存到本机。要再生成一次，请改一下内容或选项。');
    });
  });

  it('已经存好、只剩令牌没清掉的任务：不再去取，记录不变；旧版本没结掉的提交记录结掉', async () => {
    const r = await openPage({ owner: accountA, status: 'completed' });
    const { result } = mediaTask('text-to-speech');
    const [row] = (await r.read('tasks-v1')) as object[];
    const saved = { ...row, result, saved: true };
    await r.store.savePreferences([{ key: 'tasks-v1', payload: JSON.stringify([saved]), revision: 1 }]);
    const submission = {
      key: 'submission',
      idempotencyKey: taskId,
      firstSentAt: 'now',
      jobId: taskId,
      resultHandled: false
    };
    vi.mocked(r.store.mediaSubmissions).mockResolvedValue([submission] as never);
    await r.signIn(accountA);
    expect(r.run).not.toHaveBeenCalled();
    expect(((await r.read('tasks-v1')) as object[])[0]).toEqual(saved);
    expect(vi.mocked(r.store.markMediaSubmissionHandled).mock.calls[0]).toEqual([taskId]);
  });

  it.each([
    [
      '被拒绝',
      '已经记下任务',
      { status: 'failed', failure: { category: 'invalid_request', retryable: false } },
      taskId
    ],
    ['被拒绝', '还没记下任务', { status: 'failed', failure: { category: 'invalid_request', retryable: false } }, null],
    ['核查过', '已经记下任务', { acknowledged: true }, taskId]
  ])('任务%s，提交记录%s、没结掉就关了页面：再打开时结掉，同样的内容能再提交', async (_a, _b, change, jobId) => {
    const r = await openPage({ owner: accountA, status: 'needs_review' });
    const [row] = (await r.read('tasks-v1')) as object[];
    await r.store.savePreferences([{ key: 'tasks-v1', payload: JSON.stringify([{ ...row, ...change }]), revision: 1 }]);
    const { request } = mediaTask('text-to-speech').task as AudioGenerationJobSummary;
    const book: log.MediaSubmissionBook = { version: 1, submissions: [] };
    const submission = log.createMediaSubmission(book, request);
    Object.assign(submission, { idempotencyKey: taskId, firstSentAt: submission.createdAt, jobId });
    Object.assign(r.store, {
      mediaSubmissions: vi.fn(async () => structuredClone(book.submissions)),
      confirmMediaSubmission: vi.fn(async (key: string, job: log.MediaSubmissionJob) =>
        log.confirmMediaSubmission(book, key, job)
      ),
      markMediaSubmissionHandled: vi.fn(async (id: string) => log.markMediaSubmissionHandled(book, id))
    });
    await r.signIn(accountA);
    expect(book.submissions[0].resultHandled).toBe(true);
    expect(() => log.createMediaSubmission(book, request)).not.toThrow();
  });

  it('记录已核查时先结掉提交记录再写任务：停在中间还能再点一次', async () => {
    const r = await openPage({ owner: accountA, status: 'needs_review' });
    vi.mocked(r.store.mediaSubmissions).mockResolvedValue([
      { key: 'submission', idempotencyKey: taskId, firstSentAt: 'now', jobId: taskId, resultHandled: false }
    ] as never);
    await r.signIn(accountA);
    let acknowledged: unknown = 'none';
    vi.mocked(r.store.markMediaSubmissionHandled).mockImplementation(async () => {
      acknowledged = ((await r.read('tasks-v1')) as { acknowledged?: boolean }[])[0].acknowledged;
      return undefined as never;
    });
    await r.page.acknowledge();
    expect([acknowledged, r.page.task()?.acknowledged]).toEqual([undefined, true]);
  });

  describe('提交记录', () => {
    /** 提交记录用真的日志函数，读写都落在 `book` 里。 */
    async function openWithBook() {
      const r = await openPage({ owner: accountA });
      await r.signIn(accountA);
      fill(r, nextId);
      const book: log.MediaSubmissionBook = { version: 1, submissions: [] };
      Object.assign(r.store, {
        mediaSubmissions: vi.fn(async () => structuredClone(book.submissions)),
        createMediaSubmission: vi.fn(async (request: log.MediaSubmissionRequest) =>
          structuredClone(log.createMediaSubmission(book, request))
        ),
        markMediaSubmissionSent: vi.fn(async (key: string) => log.markMediaSubmissionSent(book, key)),
        confirmMediaSubmission: vi.fn(async (key: string, job: log.MediaSubmissionJob) =>
          log.confirmMediaSubmission(book, key, job)
        ),
        markMediaSubmissionHandled: vi.fn(async (id: string) => log.markMediaSubmissionHandled(book, id)),
        discardUnsentMediaSubmission: vi.fn(async (key: string) => log.discardUnsentMediaSubmission(book, key))
      });
      r.run.mockClear();
      const submit = async (text: string) => {
        r.page.text.set(text);
        await r.page.submit();
        return r.page.error();
      };
      return { ...r, book, submit };
    }

    it('任务写不进本机时请求没有发出去：不留提交记录，失败再多次也还能提交', async () => {
      const r = await openWithBook();
      const write = vi.mocked(r.store.savePreferences);
      for (let turn = 0; turn < 33; turn++) {
        write.mockRejectedValueOnce(new Error('另一标签页已修改设置，请刷新后重试。'));
        expect(await r.submit(`第 ${turn} 句`)).toBe('另一标签页已修改设置，请刷新后重试。');
      }
      expect([r.book.submissions, r.run.mock.calls.length, r.page.busy()]).toEqual([[], 0, false]);
      expect(await r.submit('第 0 句')).toBe('');
      expect(r.run).toHaveBeenCalledOnce();
      expect(r.page.saved()).toBe(true);
    });

    it('写任务失败，撤掉记录也失败：说明的还是原来的原因，同样的内容照样能再提交', async () => {
      const r = await openWithBook();
      vi.mocked(r.store.savePreferences).mockRejectedValueOnce(new Error('空间不足。'));
      vi.mocked(r.store.discardUnsentMediaSubmission).mockRejectedValueOnce(new Error('提交记录写入失败。'));
      expect(await r.submit('一句话')).toBe('空间不足。');
      expect(await r.submit('一句话')).toBe('');
      expect([r.run.mock.calls.length, r.page.saved(), r.book.submissions.length]).toEqual([1, true, 1]);
    });

    it.each(['核对积分', '写下提交记录'])('%s时离开了页面：不发请求，回来能提交同样的内容', async moment => {
      const r = await openWithBook();
      const { page, store } = r;
      let leave!: () => void;
      const left = new Promise<void>(resolve => (leave = resolve));
      const waiting = vi.fn();
      if (moment === '核对积分')
        Object.assign(page.client(), {
          credits: vi.fn(async () => {
            waiting();
            await left;
            return { account: { available: 10 } };
          })
        });
      else
        vi.mocked(store.createMediaSubmission).mockImplementationOnce(async request => {
          const submission = structuredClone(log.createMediaSubmission(r.book, request));
          waiting();
          await left;
          return submission;
        });
      const submitting = r.submit('一句话');
      await vi.waitFor(() => expect(waiting).toHaveBeenCalledOnce());
      TestBed.resetTestingModule();
      leave();
      await submitting;
      expect(r.run).not.toHaveBeenCalled();
      expect(r.book.submissions.filter(item => item.firstSentAt !== null)).toEqual([]);
      if (moment === '核对积分') expect(r.book.submissions).toEqual([]);
      const { request } = mediaTask('text-to-speech').task as AudioGenerationJobSummary;
      expect(() => log.createMediaSubmission(r.book, { ...request, text: '一句话' })).not.toThrow();
    });

    it('点了生成以后又改了字：提交的是点的时候那份', async () => {
      const r = await openWithBook();
      vi.mocked(r.page.client().credits).mockImplementationOnce(async () => {
        r.page.text.set('后来改的');
        return { account: { available: 10 } } as never;
      });
      await r.submit('点的时候');
      expect(r.book.submissions.map(({ request }) => 'text' in request && request.text)).toEqual(['点的时候']);
    });

    it('先写好任务，再记成已发送，最后才发请求：没有发送时间就一定没发出去', async () => {
      const r = await openWithBook();
      const steps: unknown[] = [];
      const progress = async () => {
        const [{ firstSentAt, idempotencyKey }] = r.book.submissions;
        const written = ((await r.read('tasks-v1')) as { id: string }[]).some(row => row.id === idempotencyKey);
        return [written, firstSentAt !== null];
      };
      vi.mocked(r.store.markMediaSubmissionSent).mockImplementationOnce(async key => {
        steps.push(await progress());
        return log.markMediaSubmissionSent(r.book, key);
      });
      r.run.mockImplementationOnce(async () => {
        steps.push(await progress());
        return r.outcome;
      });
      await r.submit('一句话');
      expect(steps).toEqual([
        [true, false],
        [true, true]
      ]);
    });

    it('写好任务、还没发送就关掉了页面：再打开时记成失败，不会一直「正在生成」，同样的内容能再提交', async () => {
      const r = await openWithBook();
      vi.mocked(r.store.markMediaSubmissionSent).mockReturnValueOnce(new Promise<never>(() => undefined));
      void r.submit('一句话');
      await vi.waitFor(() => expect(r.store.markMediaSubmissionSent).toHaveBeenCalledOnce());
      TestBed.resetTestingModule();
      freeLocks();
      const [{ idempotencyKey: id }] = r.book.submissions;
      // 平台没见过它，封存标识以后说没有接单
      r.run.mockRejectedValueOnce(new ProviderFailure('请求尚未接单，可以重新生成。', true));
      const fixture = TestBed.createComponent(MediaGeneration);
      const inputs = { client: r.page.client(), store: r.store, workspaceKey: 'fixture-workspace' };
      for (const [name, value] of Object.entries({
        ...inputs,
        appSessionRequired: true,
        relayAccount: accountA,
        authReady: true
      }))
        fixture.componentRef.setInput(name, value);
      fixture.detectChanges();
      await settle();
      const page = fixture.componentInstance;
      expect(taken(r)).toEqual([id]);
      expect([page.task()?.status, page.error(), page.message()]).toEqual([
        'failed',
        '请求尚未接单，可以重新生成。',
        ''
      ]);
      expect([r.book.submissions, await r.read('relay-tasks-v1')]).toEqual([[], {}]);
    });

    it('还没发送时记录被另一个标签页换掉了：不发请求，任务记成失败', async () => {
      const r = await openWithBook();
      vi.mocked(r.store.markMediaSubmissionSent).mockImplementationOnce(async key => {
        log.createMediaSubmission(r.book, r.book.submissions[0].request);
        return log.markMediaSubmissionSent(r.book, key);
      });
      expect(await r.submit('一句话')).toContain('媒体意图已变化');
      expect(r.run).not.toHaveBeenCalled();
      expect([r.page.task()?.status, r.page.busy(), r.book.submissions.length]).toEqual(['failed', false, 1]);
    });

    it('平台拒绝时先结掉提交记录再写失败：中途关掉页面，下次还会接着处理', async () => {
      const r = await openPage({ owner: accountA });
      let status = '';
      vi.mocked(r.store.markMediaSubmissionHandled).mockImplementation(async () => {
        status ||= ((await r.read('tasks-v1')) as { status: string }[])[0].status;
        return undefined as never;
      });
      r.run.mockRejectedValueOnce(new ProviderFailure('平台拒绝了。', true));
      await r.signIn(accountA);
      expect(status).toBe('processing');
      expect(r.page.task()?.status).toBe('failed');
    });
  });

  describe('上传的音频', () => {
    const { request } = mediaTask('speech-to-text').task as AsrGenerationJobSummary;
    const used = '上传的音频已经用掉，请重新上传后再提交。';
    const uploaded = (r: Awaited<ReturnType<typeof openPage>>) =>
      (r.page as unknown as { inputReference: WritableSignal<AudioInputReference | null> }).inputReference;
    /** 转写页，上传好了 `input`。 */
    async function openAsr(input: Partial<AudioInputReference>, task: object = {}) {
      const r = await openPage({ owner: accountA });
      const [first] = (await r.read('tasks-v1')) as object[];
      await r.store.savePreferences([
        { key: 'tasks-v1', payload: JSON.stringify([{ ...first, request, ...task }]), revision: 1 }
      ]);
      const { result, blob } = mediaTask('speech-to-text');
      r.run.mockResolvedValue({
        ...r.outcome,
        kind: 'transcript',
        manifest: result,
        blob
      } as unknown as relayApi.MediaRelayResult);
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => new Response(null, { status: 204 }))
      );
      r.set('initialOperation', 'speech-to-text');
      const reference = { ...request.input, expiresAt: new Date(Date.now() + 3_600_000).toISOString(), ...input };
      uploaded(r).set(reference);
      r.page.inputName.set('录音.wav');
      r.page.inputMessage.set('已上传 录音.wav');
      return r;
    }
    afterEach(() => {
      vi.unstubAllGlobals();
    });

    it.each([
      ['还是它', request.input.id, null, ''],
      ['已经换成新的', '10000000-0000-4000-8000-000000000021', '10000000-0000-4000-8000-000000000021', '录音.wav']
    ])('转写存好以后清掉它用的音频，页面上%s时：', async (_name, id, left, name) => {
      const r = await openAsr({ id });
      await r.signIn(accountA);
      expect(r.page.saved()).toBe(true);
      expect([uploaded(r)()?.id ?? null, r.page.inputName()]).toEqual([left, name]);
      expect(r.page.inputMessage()).toBe(name && '已上传 录音.wav');
    });

    it.each([
      ['接单以后拒绝', true, true, null, used],
      ['接单以后没有确定的结果', true, false, null, used],
      ['没有接单', false, true, request.input.id, '已上传 录音.wav']
    ])('平台%s：音频还在不在，页面说的和平台一样', async (_name, accepted, rejected, left, message) => {
      const r = await openAsr({});
      r.remove.mockResolvedValue(accepted);
      await r.store.savePreferences([
        {
          key: 'relay-tasks-v1',
          payload: JSON.stringify({ [taskId]: { token: createRelayTaskToken(), accepted, kind: 'media' } }),
          revision: 1
        }
      ]);
      r.run.mockRejectedValueOnce(new ProviderFailure('平台的说明。', rejected));
      await r.signIn(accountA);
      expect([uploaded(r)()?.id ?? null, r.page.inputMessage()]).toEqual([left, message]);
    });

    it.each([
      ['记下了任务、没预占成积分', async () => true, null, used],
      ['没有记下任务', async () => false, request.input.id, '已上传 录音.wav'],
      ['拒绝以后断了网，不知道有没有记下任务', () => Promise.reject(new TypeError('network error')), null, used]
    ])('提交被拒，平台%s：记下过任务的，音频已经跟着删了，请人重新上传', async (_name, removed, left, message) => {
      await refuse(removed, left, message);
    });

    it('提交被拒，外层页面看到「失败」也会去删平台上的任务：先问平台再写，不当成没记下过', async () => {
      const failed = async (r: Awaited<ReturnType<typeof openPage>>) =>
        ((await r.read('tasks-v1')) as { id: string; status: string }[]).some(
          row => row.id === nextId && row.status === 'failed'
        );
      const r = await refuse(async page => !(await failed(page)), null, used);
      expect(await failed(r)).toBe(true);
      expect(r.remove.mock.calls.filter(([id]) => id === nextId)).toHaveLength(1);
      expect(Object.keys(await r.read('relay-tasks-v1'))).toEqual([taskId]);
    });

    /** 转写提交被平台拒绝，`removed` 是平台上有没有这个任务可删。 */
    async function refuse(
      removed: (r: Awaited<ReturnType<typeof openPage>>) => Promise<boolean>,
      left: string | null,
      message: string
    ) {
      const r = await openAsr({}, { status: 'failed', failure: { category: 'invalid_request', retryable: false } });
      await r.signIn(accountA);
      fill(r, nextId);
      r.page.capabilities.set(asrCatalog);
      r.page.language.set('');
      r.remove.mockImplementation(() => removed(r));
      r.run.mockRejectedValueOnce(new ProviderFailure('平台的说明。', true));
      await r.page.submit();
      expect([uploaded(r)()?.id ?? null, r.page.inputMessage()]).toEqual([left, message]);
      return r;
    }

    it('上传的说明只在转写页显示', async () => {
      const r = await openAsr({});
      await r.signIn(accountA);
      uploaded(r).set(request.input);
      r.page.inputMessage.set('已上传 录音.wav');
      await r.signIn(accountA);
      expect(r.text()).toContain('已上传 录音.wav');
      await visit(r, 'text-to-speech');
      expect(r.text()).not.toContain('已上传 录音.wav');
      await visit(r, 'speech-to-text');
      expect(r.text()).toContain('已上传 录音.wav');
    });

    it('上传和清理临时音频时没有权限被拒：告诉页面再核对账号', async () => {
      const r = await openAsr({});
      await r.signIn(accountA);
      const denied = vi.fn();
      r.set('client', new ProductClient(async () => access, denied));
      r.page.capabilities.set(asrCatalog);
      Object.assign(r.page, { wavDurationMs: vi.fn(async () => 1000) });
      vi.mocked(fetch).mockImplementation(async () => new Response('{}', { status: 403 }));
      const file = new NodeFile([new Uint8Array(76)], '录音.wav', { type: 'audio/wav' });
      await r.page.selectFile({ target: { files: [file], value: '' } } as unknown as Event);
      expect(r.page.error()).toBe('音频上传失败，请检查格式后重试。');
      expect(denied).toHaveBeenCalledOnce();
      const clean = Reflect.get(r.page, 'deleteInputIfHandled') as (used: object) => Promise<void>;
      await clean.call(r.page, request);
      expect(denied).toHaveBeenCalledTimes(2);
    });

    it('上传到一半换了本机副本：传完也不放进新的那份', async () => {
      const r = await openAsr({});
      await r.signIn(accountA);
      r.page.capabilities.set(asrCatalog);
      Object.assign(r.page, { wavDurationMs: vi.fn(async () => 1000) });
      let upload!: (value: Response) => void;
      vi.mocked(fetch).mockReturnValueOnce(new Promise(resolve => (upload = resolve)));
      const file = new NodeFile([new Uint8Array(76)], '上一个人的.wav', { type: 'audio/wav' });
      const uploading = r.page.selectFile({ target: { files: [file], value: '' } } as unknown as Event);
      await vi.waitFor(() => expect(fetch).toHaveBeenCalledWith(expect.stringContaining('inputs'), expect.anything()));
      await changeCopy(r);
      upload(Response.json(request.input));
      await uploading;
      expect([uploaded(r)(), r.page.inputName(), r.page.inputMessage(), r.page.error(), r.page.inputBusy()]).toEqual([
        null,
        '',
        '',
        '',
        false
      ]);
    });

    it('选好音频、还没开始上传时开始核对：不上传，说明原因', async () => {
      const r = await openAsr({}, { status: 'processing' });
      await r.signIn(accountA);
      r.page.capabilities.set(asrCatalog);
      Object.assign(r.page, {
        wavDurationMs: vi.fn(async () => {
          r.set('paused', true);
          return 1000;
        })
      });
      vi.mocked(fetch).mockClear();
      const file = new NodeFile([new Uint8Array(76)], '录音.wav', { type: 'audio/wav' });
      await r.page.selectFile({ target: { files: [file], value: '' } } as unknown as Event);
      expect(fetch).not.toHaveBeenCalled();
      expect([r.page.error(), r.page.inputBusy()]).toEqual(['正在核对本机工作区，请稍后再选择音频。', false]);
    });

    it('上传以后放过期了：不提交，请人重新上传；按过了多久算，不看这台设备的时间准不准', async () => {
      const r = await openAsr({}, { status: 'processing' });
      await r.signIn(accountA);
      r.page.capabilities.set(asrCatalog);
      Object.assign(r.page, { wavDurationMs: vi.fn(async () => 1000) });
      const create = vi.fn(async () => {
        throw new Error('到这里就是要提交了。');
      });
      Object.assign(r.store, { createMediaSubmission: create });
      Object.assign(r.page.client(), { credits: vi.fn(async () => ({ account: { available: 10 } })) });
      // 设备的时间比服务器快：刚上传，有效期看起来就已经过了
      const expiresAt = new Date(Date.now() - 1000).toISOString();
      vi.mocked(fetch).mockResolvedValueOnce(Response.json({ ...request.input, expiresAt }));
      const file = new NodeFile([new Uint8Array(76)], '录音.wav', { type: 'audio/wav' });
      await r.page.selectFile({ target: { files: [file], value: '' } } as unknown as Event);
      expect([r.page.error(), r.page.canSubmit()]).toEqual(['', true]);
      await r.page.submit();
      expect([create.mock.calls.length, r.page.error()]).toEqual([1, '到这里就是要提交了。']);
      const now = Date.now();
      vi.spyOn(Date, 'now').mockReturnValue(now + 10 * 60 * 1000);
      await r.page.submit();
      expect(create).toHaveBeenCalledOnce();
      expect([r.page.error(), uploaded(r)()]).toEqual(['上传的音频已过期，请重新上传。', null]);
    });
  });

  it('换了本机副本就不再等原来那个任务，新的那份马上能生成', async () => {
    const r = await openPage({ joint: false });
    r.run.mockImplementationOnce(
      ({ signal }) =>
        new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(new Error('已停止。'))))
    );
    await r.signIn(accountA);
    expect(r.page.busy()).toBe(true);
    await changeCopy(r);
    expect([r.page.busy(), r.page.error(), r.page.task()]).toEqual([false, '', null]);
    expect(Object.keys(await r.read('relay-tasks-v1'))).toEqual([taskId]);
  });

  it('任务记录满了先去掉没有令牌的，没取完的生图任务不会被挤掉', async () => {
    const r = await openPage({ owner: accountA });
    await r.signIn(accountA);
    fill(r, nextId);
    const [done] = (await r.read('tasks-v1')) as object[];
    const old = Array.from({ length: 99 }, (_, index) => ({
      ...done,
      id: `20000000-0000-4000-8000-${String(index).padStart(12, '0')}`
    }));
    const image = '30000000-0000-4000-8000-000000000001';
    await r.store.savePreferences([
      { key: 'tasks-v1', payload: JSON.stringify([...old, { ...done, id: image }]), revision: 1 },
      {
        key: 'relay-tasks-v1',
        payload: JSON.stringify({ [image]: { token: createRelayTaskToken(), accepted: true, protocol: 'openai' } }),
        revision: 1
      }
    ]);
    await r.page.submit();
    const ids = ((await r.read('tasks-v1')) as { id: string }[]).map(item => item.id);
    expect([ids.length, ids[0], ids.includes(image), ids.includes(old[98].id)]).toEqual([100, nextId, true, false]);
  });

  it('第二个结果没保存成时不会沿用上一次的「已保存」', async () => {
    const r = await openPage({ owner: accountA });
    await r.signIn(accountA);
    fill(r, nextId);
    vi.mocked(r.store.saveMediaResult).mockRejectedValueOnce(new Error('空间不足'));
    await r.page.submit();
    expect([r.page.task()?.id, r.page.saved()]).toEqual([nextId, false]);
  });
});
