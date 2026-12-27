import { createRelayTaskToken, validateAudioJobRequest } from '@aiao-media/api-contracts';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import type { LocalMediaStore } from '../../local-data';
import { LocalMediaError } from '../../local-data/local-media-error';
import { spoken } from '../film/film-fixture';
import { ProviderFailure } from '../local-provider';
import * as relayApi from '../relay-task-client';
import type { ProductAuthorization } from '../supabase-auth';
import { MediaTaskRunner, type MediaTaskHost } from './media-task-runner';

const id = '10000000-0000-4000-8000-000000000010';
const access = { userId: 'user', session: { access_token: 'fixture' } } as unknown as ProductAuthorization;
const request = validateAudioJobRequest({
  kind: 'audio',
  operation: 'text-to-speech',
  providerInstanceId: '10000000-0000-4000-8000-000000000001',
  providerRevision: 1,
  modelId: 'fixture-tts',
  language: 'zh-CN',
  voiceId: 'alloy',
  speed: 1,
  text: '测试文本'
});

function rig(send: typeof fetch = () => Promise.reject(new Error('测试禁止真实网络'))) {
  const rows = new Map<string, { payload: string; revision: number }>();
  const write = (key: string, payload: string, revision: number | null) => {
    if ((rows.get(key)?.revision ?? null) !== revision) throw new LocalMediaError('conflict', '另一标签页已修改设置');
    rows.set(key, { payload, revision: (revision ?? 0) + 1 });
  };
  const store = {
    preference: vi.fn(async (key: string) => rows.get(key) ?? null),
    collection: vi.fn(async (key: string) =>
      (JSON.parse(rows.get(`${key}-v1`)?.payload ?? '[]') as object[]).map(row => ({ payload: JSON.stringify(row) }))
    ),
    savePreference: vi.fn(async (key: string, payload: string, revision: number | null) =>
      write(key, payload, revision)
    ),
    savePreferences: vi.fn(async (changes: { key: string; payload: string; revision: number | null }[]) => {
      if (changes.some(({ key, revision }) => (rows.get(key)?.revision ?? null) !== revision))
        throw new LocalMediaError('conflict', '另一标签页已修改设置');
      for (const { key, payload, revision } of changes) write(key, payload, revision);
    }),
    mediaSubmissions: vi.fn(async () => [{ key: 'key', idempotencyKey: id }]),
    confirmMediaSubmission: vi.fn(async () => undefined),
    markMediaSubmissionSent: vi.fn(async () => undefined),
    saveMediaResult: vi.fn(async () => undefined),
    discardUnsentMediaSubmission: vi.fn(async () => undefined)
  };
  const host = {
    signal: new AbortController().signal,
    client: () => ({ send }),
    appSessionRequired: () => false,
    account: () => 'user',
    current: () => true,
    changed: vi.fn(),
    received: vi.fn(),
    settled: vi.fn(),
    saved: vi.fn(),
    failed: vi.fn(),
    notice: vi.fn(),
    released: vi.fn(),
    inputUsed: vi.fn(),
    releaseInput: vi.fn(async () => undefined)
  };
  const runner = new MediaTaskRunner(host as unknown as MediaTaskHost);
  const generate = (signal = new AbortController().signal) =>
    runner.generate(store as unknown as LocalMediaStore, request, { key: 'key', idempotencyKey: id }, access, signal);
  return { rows, write, store, host, runner, generate };
}

describe('音视频任务的提交和续接', () => {
  beforeEach(() => {
    vi.spyOn(relayApi, 'deleteRelayTask').mockResolvedValue(true);
  });
  afterEach(() => vi.restoreAllMocks());

  it('记任务时别的页面刚好清了令牌：照最新的再写一次，不丢掉对方的改动', async () => {
    const { rows, write, store, generate } = rig();
    const old = { token: createRelayTaskToken(), accepted: true, kind: 'media' };
    write('relay-tasks-v1', JSON.stringify({ '10000000-0000-4000-8000-000000000011': old }), null);
    store.savePreferences.mockImplementationOnce(async () => {
      write('relay-tasks-v1', '{}', 1);
      throw new LocalMediaError('conflict', '另一标签页已修改设置');
    });
    const run = vi.spyOn(relayApi, 'runMediaRelayTask').mockRejectedValue(new TypeError('Failed to fetch'));
    await generate();
    expect(run).toHaveBeenCalledOnce();
    expect(Object.keys(JSON.parse(rows.get('relay-tasks-v1')!.payload))).toEqual([id]);
    expect(JSON.parse(rows.get('tasks-v1')!.payload)).toHaveLength(1);
  });

  it('提交、续接和删除任务都走页面给的入口：没有权限被拒时，页面才会再核对账号', async () => {
    vi.mocked(relayApi.deleteRelayTask).mockRestore();
    vi.stubGlobal('navigator', { locks: { request: async (...rest: unknown[]) => (rest.at(-1) as () => unknown)() } });
    onTestFinished(() => void vi.unstubAllGlobals());
    const send = vi.fn<typeof fetch>(async () => new Response('{}', { status: 403 }));
    const direct = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('没有走页面给的入口'));
    const sent = () => send.mock.calls.map(([url, init]) => `${init?.method ?? 'GET'} ${String(url)}`);
    const path = `/api/relay/tasks/${id}`;

    const submitted = rig(send);
    expect(await submitted.generate()).toBe('refused');
    expect(sent()).toEqual([`PUT ${path}`, `DELETE ${path}`]);

    send.mockClear();
    const resumed = rig(send);
    const ticket = { token: createRelayTaskToken(), accepted: true, kind: 'media' };
    const saved = JSON.parse(submitted.rows.get('tasks-v1')!.payload) as object[];
    resumed.write('tasks-v1', JSON.stringify(saved.map(task => ({ ...task, status: 'processing' }))), null);
    resumed.write('relay-tasks-v1', JSON.stringify({ [id]: ticket }), null);
    const store = resumed.store as unknown as LocalMediaStore;
    await resumed.runner.continueStored(store, id, new AbortController().signal);
    expect(sent()[0]).toBe(`GET ${path}?wait=25`);
    expect(direct).not.toHaveBeenCalled();
  });

  it('不是冲突的写入失败不重试，也不发请求', async () => {
    const { store, generate } = rig();
    store.savePreferences.mockRejectedValue(new LocalMediaError('write_failed', '空间不足'));
    const run = vi.spyOn(relayApi, 'runMediaRelayTask');
    await expect(generate()).rejects.toThrow('空间不足');
    expect(store.savePreferences).toHaveBeenCalledOnce();
    expect(store.discardUnsentMediaSubmission).toHaveBeenCalledWith('key');
    expect(run).not.toHaveBeenCalled();
  });

  it('分清平台没有接单，和接单以后拒绝', async () => {
    const run = vi.spyOn(relayApi, 'runMediaRelayTask');
    run.mockRejectedValueOnce(new ProviderFailure('积分不足', true));
    expect(await rig().generate()).toBe('refused');
    run.mockImplementationOnce(async ({ accepted }) => {
      await accepted();
      throw new ProviderFailure('平台拒绝本次媒体任务，预占积分将释放。', true);
    });
    expect(await rig().generate()).toBe('rejected');
    run.mockRejectedValueOnce(new ProviderFailure('没有确定结果', false));
    expect(await rig().generate()).toBeNull();
  });

  it('存好以后等确认时被叫停：不说没做成，记录和令牌留着，以后接着取', async () => {
    const { rows, store, host, generate } = rig();
    const stop = new AbortController();
    vi.spyOn(relayApi, 'runMediaRelayTask').mockImplementation(async ({ accepted }) => {
      await accepted();
      return {
        kind: 'audio',
        blob: new Blob(['fixture'], { type: 'audio/mpeg' }),
        manifest: spoken('测试文本'),
        confirm: async () => {
          stop.abort();
          throw stop.signal.reason;
        }
      } as never;
    });
    await generate(stop.signal);
    expect(store.saveMediaResult).toHaveBeenCalledOnce();
    expect(host.failed).not.toHaveBeenCalled();
    expect(host.saved).not.toHaveBeenCalled();
    expect(JSON.parse(rows.get('tasks-v1')!.payload)).toMatchObject([{ id, status: 'completed' }]);
    expect(JSON.parse(rows.get('relay-tasks-v1')!.payload)).toMatchObject({ [id]: { accepted: true } });
  });
});
