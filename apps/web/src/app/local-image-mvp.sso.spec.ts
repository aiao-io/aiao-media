import { createRelayTaskToken, MediaAccessRefused } from '@aiao-media/api-contracts';
import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { webcrypto } from 'node:crypto';
import type { EventEmitter } from 'node:events';
import { BehaviorSubject, NEVER, Subject } from 'rxjs';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi, type MockInstance } from 'vitest';
import { LocalMediaStore } from '../local-data/index';
import { ProductSyncStore, type ProductSyncResult } from '../local-data/product-sync-store';
import {
  WorkspaceRegistry,
  type WorkspaceProfile,
  type WorkspaceRegistryState
} from '../local-data/workspace-registry';
import { WorkspaceRegistryStore } from '../local-data/workspace-registry-store';
import { FilmExportRunning } from './film/film-export-running';
import * as localBackup from './local-backup';
import { LocalImageMvp } from './local-image-mvp';
import { ProviderFailure } from './local-provider';
import { ProductClient } from './product-client';
import { ProductWorkspaceController } from './product-workspace';
import { plainPrompt } from './prompts/prompt-state';
import * as relayApi from './relay-task-client';
import { SupabaseAuthClient, type SupabaseAuthPort, type SupabaseAuthState } from './supabase-auth';
import { cacheFixtureCatalog } from './template-catalog.fixture';
import { WorkspaceSession } from './workspace-session';

const copyExport = vi.hoisted(() => ({ exportCopy: vi.fn() }));
vi.mock('./previous-copy', () => copyExport);
const initialize = LocalImageMvp.prototype.ngOnInit;
const local = '10000000-0000-4000-8000-000000000001';
const second = '10000000-0000-4000-8000-000000000002';
const accountA = '10000000-0000-4000-8000-00000000000a';
const accountB = '10000000-0000-4000-8000-00000000000b';
const taskId = '10000000-0000-4000-8000-000000000031';
const remoteId = '10000000-0000-4000-8000-000000000041';
const origin = 'https://identity.example.test';
const previousOrigin = 'https://old.example.test';
const deployment = {
  mode: 'platform-sso',
  appId: 'aiao-media',
  url: origin,
  anonKey: 'sb_publishable_fixture',
  loginUrl: 'https://login.example.test/',
  exchangeUrl: 'https://api.example.test/v1/apps/aiao-media/exchange',
  oauthClientId: '00000000-0000-4000-8000-000000000001',
  redirectUris: ['https://media.example.test/auth/callback', 'https://media.example.test/admin/auth/callback']
};
const task = {
  id: taskId,
  channel: 'platform',
  request: {
    kind: 'image',
    operation: 'text-to-image',
    providerInstanceId: '00000000-0000-4000-8000-000000000000',
    providerRevision: 1,
    modelId: 'standard',
    prompt: '测试图片',
    aspectRatio: 'square'
  },
  status: 'processing',
  createdAt: '2026-12-20T00:00:00Z',
  updatedAt: '2026-12-20T00:00:00Z',
  delivery: { status: 'pending', expiresAt: null, acknowledgedAt: null },
  failure: null
};
const png = () => new Blob(['png'], { type: 'image/png' });
const checking: SupabaseAuthState = { status: 'checking', user: null, message: '' };
const signedOut: SupabaseAuthState = { status: 'signed-out', user: null, message: '' };
const offline: SupabaseAuthState = { status: 'unverified', user: null, message: '账号会话尚未验证，请联网后重试。' };
const noAccess = '没有此应用权限，请联系平台管理员。';
const refused: SupabaseAuthState = { status: 'unverified', user: null, message: noAccess, refused: true };
const signedIn = (id: string): SupabaseAuthState => ({ status: 'signed-in', user: { id, email: null }, message: '' });
/** 等已经排队的异步步骤跑完，用来确认「没有再发生什么」。 */
const settle = async () => {
  for (let turn = 0; turn < 5; turn++)
    await (vi.isFakeTimers() ? vi.advanceTimersByTimeAsync(0) : new Promise(resolve => setTimeout(resolve)));
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

function memoryStore() {
  const preferences = new Map<string, { payload: string; revision: number }>();
  const put = (key: string, value: unknown) =>
    preferences.set(key, { payload: JSON.stringify(value), revision: (preferences.get(key)?.revision ?? 0) + 1 });
  const read = (key: string) => JSON.parse(preferences.get(key)?.payload ?? '{}');
  const savePreferences = vi.fn(async (changes: Parameters<LocalMediaStore['savePreferences']>[0]) =>
    changes.map(change => {
      put(change.key, JSON.parse(change.payload));
      return preferences.get(change.key)!.revision;
    })
  );
  const store = {
    preference: vi.fn(async (key: string) => preferences.get(key) ?? null),
    preferences: vi.fn(async (prefix: string) =>
      [...preferences].filter(([key]) => key.startsWith(prefix)).map(([key, row]) => ({ key, ...row }))
    ),
    ensurePreference: vi.fn(async (key: string, payload: string) => {
      if (!preferences.has(key)) preferences.set(key, { payload, revision: 1 });
      return preferences.get(key)!;
    }),
    savePreferences,
    savePreference: vi.fn(
      async (key: string, payload: string, revision: number | null) =>
        (await savePreferences([{ key, payload, revision }]))[0]
    ),
    collection: vi.fn(async () =>
      (JSON.parse(preferences.get('tasks-v1')?.payload ?? '[]') as { id: string }[]).map(row => ({
        sourceId: row.id,
        payload: JSON.stringify(row)
      }))
    ),
    preference$: vi.fn(() => NEVER),
    studioDraft: vi.fn(async () => null),
    studioDraft$: vi.fn(() => NEVER),
    saveStudioDraft: vi.fn(
      async (state: Parameters<LocalMediaStore['saveStudioDraft']>[0], revision: number | null) => ({
        state,
        revision: (revision ?? 0) + 1
      })
    ),
    works$: vi.fn(() => new BehaviorSubject([])),
    list: vi.fn(async () => []),
    workCount$: vi.fn(() => new BehaviorSubject(0)),
    syncedWorks$: vi.fn(() => NEVER),
    saveResult: vi.fn(async () => undefined),
    close: vi.fn(async () => undefined),
    activateDevTools: vi.fn(),
    release: vi.fn()
  };
  return { store, put, read };
}
type Memory = ReturnType<typeof memoryStore>;

/** 没取完结果的任务：任务、设备令牌，以及提交它的账号（之前的版本没有这一项）。 */
function waitingTask(memory: Memory, owner?: string, change: object = {}) {
  memory.put('tasks-v1', [{ ...task, ...change }]);
  memory.put('relay-tasks-v1', { [taskId]: { token: createRelayTaskToken(), accepted: true, protocol: 'openai' } });
  if (owner) memory.put('relay-owners-v1', { [taskId]: owner });
}

const account = (userId: string, projectOrigin: string, id: string, initialized = true): WorkspaceProfile => ({
  id,
  account: { userId, projectOrigin },
  binding: {
    version: 1,
    state: 'active',
    requestId: '10000000-0000-4000-8000-000000000051',
    remoteWorkspaceId: remoteId,
    mode: 'create',
    initialized
  }
});
/** 登录过、没启用过同步的副本。 */
const unsynced = (userId: string, projectOrigin: string, id: string): WorkspaceProfile => ({
  id,
  account: { userId, projectOrigin },
  binding: null
});
const unbound = (id: string): WorkspaceProfile => ({ id, account: null, binding: null });

interface Page {
  state?: SupabaseAuthState;
  profiles?: WorkspaceProfile[];
  config?: object | null;
  prepare?: (memory: Memory, other: Memory) => void;
  /** 给了账号服务就真的核对登录；没给时用 `state` 和 `publish` 直接指定登录状态。 */
  port?: SupabaseAuthPort;
}

/** 真的打开一次页面：只有账号服务、本机数据库和网络是假的。 */
async function open({ state = checking, profiles = [unbound(local)], config = deployment, prepare, port }: Page = {}) {
  vi.stubGlobal('__AIAO_SUPABASE_CONFIG__', config);
  const memory = memoryStore();
  const other = memoryStore();
  prepare?.(memory, other);
  let current = state;
  let listener: (state: SupabaseAuthState) => void = () => undefined;
  const restore = vi.spyOn(SupabaseAuthClient.prototype, 'restore');
  const authorize = vi.spyOn(SupabaseAuthClient.prototype, 'authorizeProduct');
  if (port) {
    const client = SupabaseAuthClient.prototype as unknown as { port(): Promise<SupabaseAuthPort> };
    vi.spyOn(client, 'port').mockResolvedValue(port);
  } else {
    restore.mockResolvedValue();
    vi.spyOn(SupabaseAuthClient.prototype, 'subscribe').mockImplementation(next => {
      listener = next;
      next(current);
      return () => undefined;
    });
    authorize.mockImplementation(async () => {
      if (!current.user) throw new MediaAccessRefused('请先验证当前账号。');
      return {
        config: { url: origin, anonKey: 'sb_publishable_fixture' },
        userId: current.user.id,
        session: { access_token: `token-${current.user.id}` }
      } as never;
    });
  }
  let row = {
    payload: JSON.stringify({ version: 1, generation: 0, selectedId: profiles[0].id, profiles }),
    revision: 1
  };
  const metadata = {
    rootOf: async () => local,
    read: async () => row,
    write: async (_id: string, payload: string) => {
      row = { payload, revision: row.revision + 1 };
    },
    watch: () => new Subject(),
    close: async () => undefined
  };
  vi.spyOn(WorkspaceRegistryStore, 'open').mockResolvedValue(metadata as unknown as WorkspaceRegistryStore);
  const openStore = vi
    .spyOn(LocalMediaStore, 'open')
    .mockImplementation(async id => (id === profiles[0].id ? memory : other).store as unknown as LocalMediaStore);
  const fixture = TestBed.createComponent(LocalImageMvp);
  fixture.changeDetectorRef.detach();
  const component = fixture.componentInstance;
  initialize.call(component);
  await vi.waitFor(() => expect(component.localStatus()).toBe('ready'));
  await settle();
  return {
    component,
    memory,
    other,
    metadata,
    openStore,
    authorize,
    restore,
    registry: () => JSON.parse(row.payload) as WorkspaceRegistryState,
    publish: async (next: SupabaseAuthState) => {
      current = next;
      listener(next);
      await settle();
    }
  };
}

/** 可以生图：有积分、有模型，也写好了提示词。 */
function ready(r: Awaited<ReturnType<typeof open>>) {
  vi.spyOn(ProductClient.prototype, 'credits').mockResolvedValue({
    account: { balance: 10, reserved: 0, available: 10 },
    entries: []
  });
  r.component.models.set([{ id: 'standard', name: '平台生图', credits: 3, protocol: 'openai' }]);
  r.component.modelId.set('standard');
  r.component.editorReady.set(true);
  r.component.modelBusy.set(false);
  r.component.promptState.set(plainPrompt('测试图片'));
}

let run: MockInstance<typeof relayApi.runRelayTask>;
let remove: MockInstance<typeof relayApi.deleteRelayTask>;

beforeEach(() => {
  TestBed.overrideComponent(LocalImageMvp, { set: { template: '', imports: [] } });
  vi.spyOn(LocalImageMvp.prototype, 'ngOnInit').mockImplementation(() => undefined);
  vi.stubGlobal('crypto', webcrypto);
  localStorage.clear();
  sessionStorage.clear();
  cacheFixtureCatalog();
  history.replaceState(null, '', '/');
  vi.stubGlobal(
    'fetch',
    vi.fn(() => Promise.reject(new Error('测试禁止真实网络')))
  );
  vi.stubGlobal('navigator', {
    userAgent: navigator.userAgent,
    locks: {
      // 浏览器放开锁以后才通知请求方，比回调结束晚
      request: vi.fn(async (name: string, ...rest: unknown[]) => {
        const result = await (rest.at(-1) as (lock: object) => unknown)({ name, mode: 'exclusive' });
        if (name.startsWith('aiao-local-generation-')) await settle();
        return result;
      })
    }
  });
  vi.stubGlobal('scrollTo', vi.fn());
  vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:result');
  vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);
  run = vi.spyOn(relayApi, 'runRelayTask').mockImplementation(async () => png());
  remove = vi.spyOn(relayApi, 'deleteRelayTask').mockResolvedValue(true);
});
afterEach(() => {
  TestBed.resetTestingModule();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('账号核对期间接着写', () => {
  const unsaved = '当前输入尚未保存，请先处理草稿冲突或重试保存。';
  /** 让目录的下一次写入停住：这时第一次检查点已经做完，还没换副本。 */
  function holdSelection(r: Awaited<ReturnType<typeof open>>) {
    const gate = deferred<void>();
    const write = r.metadata.write;
    const held = vi.spyOn(r.metadata, 'write').mockImplementationOnce(async (id, payload) => {
      await gate.promise;
      await write(id, payload);
    });
    return { held, release: () => gate.resolve() };
  }
  const drafts = (memory: Memory) => memory.store.saveStudioDraft.mock.calls.map(([state]) => state);
  /** 本机副本没有账号，这个账号另有一份：登录后要换过去。 */
  const twoCopies = () => [unbound(local), unsynced(accountA, origin, second)];

  it('令牌续期后还是同一份副本：不收起页面，核对期间打的字照常存进这一份', async () => {
    const r = await open({ state: signedIn(accountA), profiles: [unsynced(accountA, origin, local)] });
    const gate = deferred<void>();
    vi.mocked(navigator.locks.request).mockImplementation((async (name: string, ...rest: unknown[]) => {
      if (name === 'aiao-local-profile-v1') await gate.promise;
      return (rest.at(-1) as (lock: object) => unknown)({ name, mode: 'exclusive' });
    }) as never);
    await r.publish(signedIn(accountA));
    expect(r.component.workspaceChecking()).toBe(true);
    expect(r.component.workspaceSwitching()).toBe(false);
    // 核对完之前不能提交任务，也不说成有任务没处理完
    expect([r.component.inFlight(), r.component.taskBusy()]).toEqual([true, false]);
    r.component.onPromptChanged(plainPrompt('核对期间写的'));
    gate.resolve();
    await vi.waitFor(() => expect(r.component.workspaceChecking()).toBe(false));
    expect(r.component.promptState()).toEqual(plainPrompt('核对期间写的'));
    await vi.waitFor(() => expect(drafts(r.memory)).toEqual([expect.objectContaining(plainPrompt('核对期间写的'))]));
    expect(r.openStore).toHaveBeenCalledOnce();
  });

  it('换了账号，马上不再显示上一个账号的积分', async () => {
    const credits = vi.spyOn(ProductClient.prototype, 'credits').mockResolvedValue({
      account: { balance: 10, reserved: 0, available: 10 },
      entries: []
    });
    const r = await open({ state: signedIn(accountA), profiles: [unsynced(accountA, origin, local)] });
    await vi.waitFor(() => expect(r.component.creditAccount()?.available).toBe(10));
    credits.mockReturnValue(new Promise(() => undefined));
    // 只是续期，留着
    await r.publish(signedIn(accountA));
    expect(r.component.creditAccount()?.available).toBe(10);
    await r.publish(signedIn(accountB));
    expect(r.component.creditAccount()).toBeNull();
  });

  it('要换成账号自己的副本：核对期间打的字存回原来那份，不带进新的', async () => {
    const r = await open({ state: signedOut, profiles: twoCopies() });
    const selection = holdSelection(r);
    await r.publish(signedIn(accountA));
    expect(selection.held).toHaveBeenCalledOnce();
    r.component.onPromptChanged(plainPrompt('登录前这份里的字'));
    selection.release();
    await vi.waitFor(() => expect(r.registry().selectedId).toBe(second));
    await vi.waitFor(() => expect(r.component.workspaceChecking()).toBe(false));
    expect(drafts(r.memory).at(-1)).toMatchObject(plainPrompt('登录前这份里的字'));
    expect(drafts(r.other)).toEqual([]);
    expect(r.component.promptState()).toEqual(plainPrompt(''));
    expect([r.component.workspaceSwitching(), r.component.storageMessage()]).toEqual([false, '']);
  });

  it('换副本前先让输入法结束选字，再收起页面，最后保存', async () => {
    const r = await open({ state: signedOut, profiles: twoCopies() });
    const steps: string[] = [];
    Object.assign(r.component, {
      promptInput: () => ({
        finishTyping: () => {
          steps.push(`选字结束，页面${r.component.workspaceSwitching() ? '已' : '未'}收起`);
          r.component.onPromptChanged(plainPrompt('选到一半的字'));
        },
        forgetFocus: () => steps.push('换好了，不再找回焦点')
      })
    });
    r.memory.store.saveStudioDraft.mockImplementation(async state => {
      steps.push(`保存，页面${r.component.workspaceSwitching() ? '已' : '未'}收起`);
      return { state, revision: 1 };
    });
    await r.publish(signedIn(accountA));
    await vi.waitFor(() => expect(r.component.workspaceChecking()).toBe(false));
    expect(steps).toEqual(['选字结束，页面未收起', '保存，页面已收起', '换好了，不再找回焦点']);
    expect(drafts(r.memory)).toEqual([expect.objectContaining(plainPrompt('选到一半的字'))]);
    expect(drafts(r.other)).toEqual([]);
  });

  it('新的那份读完草稿才让人写，不会用刚打的几个字盖掉存着的草稿', async () => {
    const r = await open({ state: signedOut, profiles: twoCopies() });
    const reading = deferred<null>();
    r.other.store.studioDraft.mockReturnValueOnce(reading.promise);
    await r.publish(signedIn(accountA));
    await vi.waitFor(() => expect(r.other.store.studioDraft).toHaveBeenCalled());
    expect([r.component.workspaceSwitching(), r.component.inFlight()]).toEqual([true, true]);
    reading.resolve(null);
    await vi.waitFor(() => expect(r.component.workspaceSwitching()).toBe(false));
  });

  it('正在换副本时，从图片查看器复用提示词不生效并说明原因，查看器也已经关掉', async () => {
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    const r = await open({ state: signedOut, profiles: twoCopies() });
    const work = { jobId: 'fixture', prompt: '作品里的提示词' } as never;
    r.component.viewer.set(work);
    const opening = deferred<void>();
    r.openStore.mockImplementationOnce(async () => {
      await opening.promise;
      return r.other.store as unknown as LocalMediaStore;
    });
    await r.publish(signedIn(accountA));
    await vi.waitFor(() => expect(r.openStore).toHaveBeenCalledTimes(2));
    expect([r.component.workspaceSwitching(), r.component.viewer()]).toEqual([true, null]);
    await r.component.reuseWork(work);
    expect(r.component.toast()).toBe('正在切换本机工作区，请稍后再试。');
    expect(r.component.promptState()).toEqual(plainPrompt(''));
    opening.resolve();
    await vi.waitFor(() => expect(r.component.workspaceSwitching()).toBe(false));
    expect([drafts(r.memory), drafts(r.other)]).toEqual([[], []]);
  });

  it('确认窗口开着时核对完了，还是同一份，点了确定就照做', async () => {
    const r = await open({ state: signedIn(accountA), profiles: [unsynced(accountA, origin, local)] });
    r.component.onPromptChanged(plainPrompt('原来的草稿'));
    r.component.workspaceChecking.set(true);
    vi.spyOn(window, 'confirm').mockImplementation(() => {
      r.component.workspaceChecking.set(false);
      return true;
    });
    await r.component.newImage();
    expect(r.component.promptState()).toEqual(plainPrompt(''));
    expect(r.component.toast()).toBe('');
  });

  it.each([
    ['复用提示词', (page: LocalImageMvp) => page.reuseWork({ prompt: '作品里的提示词' } as never)],
    ['开始新的创作', (page: LocalImageMvp) => page.newImage()]
  ])('存着的草稿还没读出来时，%s先不做并说明，不会直接盖掉它', async (_name, act) => {
    const r = await open();
    r.component.localStatus.set('opening');
    await act(r.component);
    expect(r.component.toast()).toBe('正在读取本机草稿，请稍后再试。');
    await settle();
    expect(drafts(r.memory)).toEqual([]);
  });

  it('刚登录、还没定下来用哪一份副本时，媒体任务先不能提交', async () => {
    const r = await open({ state: signedOut, profiles: twoCopies() });
    expect(r.component.mediaPaused()).toBe(false);
    // 模型列表还没读完，核对要等它
    r.component.modelBusy.set(true);
    await r.publish(signedIn(accountA));
    expect([r.component.workspaceChecking(), r.component.mediaPaused()]).toEqual([false, true]);
    r.component.modelBusy.set(false);
    await r.publish(signedIn(accountA));
    await vi.waitFor(() => expect(r.registry().selectedId).toBe(second));
    await vi.waitFor(() => expect(r.component.mediaPaused()).toBe(false));
  });

  it('本机数据没能完整打开、不会再核对时，不一直挡着媒体任务', async () => {
    const r = await open({ state: signedOut });
    Object.assign(r.component, { workspaceSession: undefined });
    r.component.localStatus.set('unavailable');
    await r.publish(signedIn(accountA));
    expect(r.component.mediaPaused()).toBe(false);
  });

  it('核对没走完也不会一直挡着媒体任务', async () => {
    const r = await open({ state: signedOut, profiles: twoCopies() });
    r.memory.store.saveStudioDraft.mockRejectedValue(new Error('磁盘已满'));
    r.component.onPromptChanged(plainPrompt('存不进去的字'));
    await r.publish(signedIn(accountA));
    await vi.waitFor(() => expect(r.component.storageMessage()).toBe(unsaved));
    expect(r.component.mediaPaused()).toBe(false);
  });

  it('主区收着、核对还没开始时也有说明，已经有别的说明就不重复', async () => {
    const r = await open({
      state: signedOut,
      profiles: [unsynced(accountB, origin, local), unsynced(accountA, origin, second)]
    });
    r.component.modelBusy.set(true);
    await r.publish(signedIn(accountA));
    expect([r.component.identityBlocked(), r.component.workspaceChecking()]).toEqual([true, false]);
    expect(r.component.switchNotice()).toBe(true);
    r.component.storageMessage.set('存不进去');
    expect(r.component.switchNotice()).toBe(false);
  });

  it('选参考图片时正好在核对：说明原因，不说成图片格式不对', async () => {
    const r = await open();
    const model = { supportsImageEditing: true };
    Object.assign(r.component, { selectedModel: () => model });
    const pick = () => {
      const file = new File([new Uint8Array(8)], '参考.png', { type: 'image/png' });
      return r.component.readReferenceFile({ target: { files: [file], value: '' } } as unknown as Event);
    };
    const waiting = '正在核对本机工作区，请稍后再选择图片。';
    r.component.workspaceChecking.set(true);
    await pick();
    expect(r.component.referenceMessage()).toBe(waiting);
    r.component.workspaceChecking.set(false);
    r.component.referenceMessage.set('');
    vi.stubGlobal('createImageBitmap', async () => {
      r.component.workspaceChecking.set(true);
      return { width: 8, height: 8, close: () => undefined };
    });
    await pick();
    expect([r.component.referenceMessage(), r.component.referenceImage()]).toEqual([waiting, null]);
  });

  it('打开着的是别人的副本时主区一直收着，核对期间就说明正在切换', async () => {
    const r = await open({
      state: signedOut,
      profiles: [unsynced(accountB, origin, local), unsynced(accountA, origin, second)]
    });
    const selection = holdSelection(r);
    await r.publish(signedIn(accountA));
    expect([r.component.identityBlocked(), r.component.workspaceSwitching()]).toEqual([true, false]);
    expect(r.component.switchNotice()).toBe(true);
    selection.release();
    await vi.waitFor(() => expect(r.component.workspaceChecking()).toBe(false));
    expect([r.component.identityBlocked(), r.component.switchNotice()]).toEqual([false, false]);
  });

  it.each([
    ['复用提示词', (page: LocalImageMvp) => page.reuseWork({ prompt: '作品里的提示词' } as never), '作品里的提示词'],
    ['开始新的创作', (page: LocalImageMvp) => page.newImage(), '']
  ])('核对期间%s照常生效，不会只跳到创作页', async (_name, act, text) => {
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    const r = await open({ state: signedOut, profiles: twoCopies() });
    r.component.onPromptChanged(plainPrompt('原来的草稿'));
    const selection = holdSelection(r);
    await r.publish(signedIn(accountA));
    expect(r.component.workspaceChecking()).toBe(true);
    await act(r.component);
    expect([r.component.view(), r.component.promptState()]).toEqual(['studio', plainPrompt(text)]);
    selection.release();
    await vi.waitFor(() => expect(r.component.workspaceChecking()).toBe(false));
    expect(drafts(r.memory).at(-1)).toMatchObject(plainPrompt(text));
    expect(drafts(r.other)).toEqual([]);
  });

  it.each([
    ['保存失败', new Error('磁盘已满'), 'failed'],
    ['另一个窗口也改了草稿', { code: 'conflict' }, 'conflict']
  ])('核对期间打的字%s时不换副本，说明原因，字还在页面上', async (_name, error, status) => {
    const r = await open({ state: signedOut, profiles: twoCopies() });
    const selection = holdSelection(r);
    await r.publish(signedIn(accountA));
    r.memory.store.saveStudioDraft.mockRejectedValue(error);
    r.component.onPromptChanged(plainPrompt('存不进去的字'));
    selection.release();
    await vi.waitFor(() => expect(r.component.storageMessage()).toBe(unsaved));
    expect(r.component.draftStatus()).toBe(status);
    expect(r.component.promptState()).toEqual(plainPrompt('存不进去的字'));
    expect([r.component.workspaceChecking(), r.component.workspaceSwitching()]).toEqual([false, false]);
    expect(r.openStore).toHaveBeenCalledOnce();
    expect(drafts(r.other)).toEqual([]);
  });

  it('关掉页面组件前先写完最后的输入，再关本机数据库', async () => {
    const r = await open();
    const gate = deferred<void>();
    r.memory.store.saveStudioDraft.mockImplementationOnce(async state => {
      await gate.promise;
      return { state, revision: 1 };
    });
    r.component.onPromptChanged(plainPrompt('最后一句'));
    r.component.ngOnDestroy();
    await settle();
    expect(drafts(r.memory)).toEqual([expect.objectContaining(plainPrompt('最后一句'))]);
    expect(r.memory.store.close).not.toHaveBeenCalled();
    gate.resolve();
    await vi.waitFor(() => expect(r.memory.store.close).toHaveBeenCalledOnce());
  });
});

describe('联合部署：账号核对完再接着取结果', () => {
  it('刷新页面时先等账号核对完，等待期间仍是「正在生成」，没有报错', async () => {
    const r = await open({ prepare: memory => waitingTask(memory, accountA) });
    expect(run).not.toHaveBeenCalled();
    expect(r.component.job()?.status).toBe('processing');
    expect([r.component.error(), r.component.storageMessage(), r.component.relayNotice()]).toEqual(['', '', '']);
    await r.publish(signedIn(accountA));
    expect(run).toHaveBeenCalledOnce();
    await vi.waitFor(() => expect(r.component.saved()).toBe(true));
    await vi.waitFor(() => expect(r.memory.read('relay-tasks-v1')).toEqual({}));
  });

  it('登录先核对完、本机数据后打开，也只续接一次', async () => {
    const r = await open({ state: signedIn(accountA), prepare: memory => waitingTask(memory, accountA) });
    await vi.waitFor(() => expect(r.component.saved()).toBe(true));
    expect(run).toHaveBeenCalledOnce();
  });

  it('从统一登录跳回来时先换会话，换好再续接', async () => {
    history.replaceState(null, '', '/auth/callback?code=fixture');
    const exchange = deferred<void>();
    vi.spyOn(SupabaseAuthClient.prototype, 'completePlatformLogin').mockReturnValue(exchange.promise);
    const r = await open({ state: signedOut, prepare: memory => waitingTask(memory, accountA) });
    expect(run).not.toHaveBeenCalled();
    expect([r.component.error(), r.component.relayNotice()]).toEqual(['', '']);
    await r.publish(signedIn(accountA));
    exchange.resolve();
    await vi.waitFor(() => expect(r.component.saved()).toBe(true));
    expect(run).toHaveBeenCalledOnce();
  });

  it('没登录时说明要登录，在另一个标签页登录后自动接着取', async () => {
    const r = await open({ state: signedOut, prepare: memory => waitingTask(memory, accountA) });
    expect(run).not.toHaveBeenCalled();
    expect(r.component.relayNotice()).toBe('请登录后继续这个任务。');
    await r.publish(signedIn(accountA));
    expect(run).toHaveBeenCalledOnce();
    expect(r.component.relayNotice()).toBe('');
  });

  it('核对没通过时说明在等什么，通过后接着取', async () => {
    const r = await open({ prepare: memory => waitingTask(memory, accountA) });
    await r.publish(offline);
    expect(run).not.toHaveBeenCalled();
    expect(r.component.relayNotice()).toBe('账号还没有通过验证，验证后会接着取回结果。');
    await r.publish(checking);
    await r.publish(signedIn(accountA));
    expect(run).toHaveBeenCalledOnce();
  });

  it('平台不让用时直接说原因，不说会接着取回结果', async () => {
    const r = await open({ prepare: memory => waitingTask(memory, accountA) });
    await r.publish(refused);
    expect(r.component.relayNotice()).toBe(noAccess);
    r.component.authMessage.set('');
    expect(r.component.relayNotice()).toBe(noAccess);
    await r.publish(signedOut);
    expect(r.component.relayNotice()).toBe('请登录后继续这个任务。');
  });

  it('平台一时连不上时隔一会儿自己再核对，恢复后接着取，然后不再核对', async () => {
    const r = await open({ prepare: memory => waitingTask(memory, accountA) });
    vi.useFakeTimers();
    r.restore.mockClear();
    await r.publish(offline);
    expect(r.restore).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1000);
    expect(r.restore).toHaveBeenCalledOnce();
    // 自己重试时提示不闪
    await r.publish(checking);
    expect(r.component.relayNotice()).toBe('账号还没有通过验证，验证后会接着取回结果。');
    await r.publish(offline);
    await vi.advanceTimersByTimeAsync(1000);
    expect(r.restore).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1000);
    expect(r.restore).toHaveBeenCalledTimes(2);
    // 账号窗口可能开着：自己重试时说明和按钮要一直在
    r.component.recheckAuth();
    expect(r.restore.mock.calls).toEqual([[true], [true], [true]]);
    r.restore.mockClear();
    await r.publish(signedIn(accountA));
    expect(run).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(60000);
    expect(r.restore).not.toHaveBeenCalled();
  });

  it.each([
    ['图片', {}],
    ['媒体', { request: { kind: 'audio', operation: 'text-to-speech' } }]
  ])('账号先核对失败、本机数据后打开，有%s任务在等也会自己再核对', async (_name, change) => {
    vi.useFakeTimers();
    const r = await open({ state: offline, prepare: memory => waitingTask(memory, accountA, change) });
    r.restore.mockClear();
    await vi.advanceTimersByTimeAsync(1000);
    expect(r.restore).toHaveBeenCalledOnce();
  });

  it.each<[string, SupabaseAuthState | null, Page]>([
    ['平台明确拒绝', refused, { prepare: memory => waitingTask(memory, accountA) }],
    ['已经退出', signedOut, { prepare: memory => waitingTask(memory, accountA) }],
    ['没有在等的任务', null, {}],
    ['页面关掉了', null, { prepare: memory => waitingTask(memory, accountA) }],
    [
      '独立部署',
      null,
      { config: { url: origin, anonKey: 'sb_publishable_fixture' }, prepare: memory => waitingTask(memory, accountA) }
    ]
  ])('%s时不会自己反复核对', async (name, next, page) => {
    const r = await open(page);
    vi.useFakeTimers();
    r.restore.mockClear();
    await r.publish(offline);
    if (next) await r.publish(next);
    if (name === '页面关掉了') TestBed.resetTestingModule();
    await vi.advanceTimersByTimeAsync(60000);
    expect(r.restore).not.toHaveBeenCalled();
  });

  it('登录后要切到这个账号的副本时，先切换再续接那里的任务', async () => {
    const r = await open({
      profiles: [account(accountB, origin, local), account(accountA, origin, second)],
      prepare: (memory, other) => {
        waitingTask(memory);
        waitingTask(other, accountA);
      }
    });
    run.mockImplementation(async () => {
      expect(r.component.currentProfileId()).toBe(second);
      return png();
    });
    await r.publish(signedIn(accountA));
    await vi.waitFor(() => expect(r.component.saved()).toBe(true));
    expect(run).toHaveBeenCalledOnce();
    expect(r.other.store.saveResult).toHaveBeenCalledOnce();
    expect(r.memory.store.saveResult).not.toHaveBeenCalled();
  });

  it('令牌续期会再发布一次同一个账号，不重复续接，也不打断正在取的结果', async () => {
    const result = deferred<Blob>();
    run.mockReturnValue(result.promise);
    const r = await open({ state: signedIn(accountA), prepare: memory => waitingTask(memory, accountA) });
    await r.publish(signedIn(accountA));
    expect(run).toHaveBeenCalledOnce();
    result.resolve(png());
    await vi.waitFor(() => expect(r.component.saved()).toBe(true));
    await r.publish(signedIn(accountA));
    expect(run).toHaveBeenCalledOnce();
  });

  it('续接正在失败收尾时重新登录，这次登录不会漏掉', async () => {
    const first = deferred<Blob>();
    run.mockReturnValueOnce(first.promise);
    const r = await open({ state: signedIn(accountA), prepare: memory => waitingTask(memory, accountA) });
    await r.publish(signedOut);
    await r.publish(signedIn(accountA));
    expect(run).toHaveBeenCalledOnce();
    first.reject(new relayApi.RelayContinuationFailure('请重新登录并恢复媒体权限后继续原任务。'));
    await vi.waitFor(() => expect(r.component.saved()).toBe(true));
    expect(run).toHaveBeenCalledTimes(2);
    expect(r.component.error()).toBe('');
  });

  it('服务端一直拒绝时每登录一次只试一次，不会自己反复请求', async () => {
    run.mockRejectedValue(new relayApi.RelayContinuationFailure('请重新登录并恢复媒体权限后继续原任务。'));
    const r = await open({ state: signedIn(accountA), prepare: memory => waitingTask(memory, accountA) });
    await settle();
    expect(run).toHaveBeenCalledOnce();
    expect(r.component.error()).toContain('请重新登录');
    await r.publish(signedIn(accountA));
    expect(run).toHaveBeenCalledOnce();
    await r.publish(signedOut);
    await r.publish(signedIn(accountA));
    await settle();
    expect(run).toHaveBeenCalledTimes(2);
    expect(r.component.job()?.status).toBe('processing');
  });

  it('取结果时先不同步：同步中不能保存图片，取完再恢复同步', async () => {
    const result = deferred<Blob>();
    run.mockReturnValue(result.promise);
    const sync = vi.spyOn(ProductWorkspaceController.prototype, 'resume').mockResolvedValue();
    const r = await open({
      profiles: [account(accountA, origin, local)],
      prepare: memory => waitingTask(memory, accountA)
    });
    await r.publish(signedIn(accountA));
    expect(run).toHaveBeenCalledOnce();
    expect(sync).not.toHaveBeenCalled();
    result.resolve(png());
    await vi.waitFor(() => expect(r.component.saved()).toBe(true));
    await vi.waitFor(() => expect(sync).toHaveBeenCalledOnce());
  });

  it('独立部署不等登录，打开就续接', async () => {
    const r = await open({
      state: signedOut,
      config: { url: origin, anonKey: 'sb_publishable_fixture' },
      prepare: memory => waitingTask(memory)
    });
    await vi.waitFor(() => expect(r.component.saved()).toBe(true));
    expect(run).toHaveBeenCalledOnce();
    expect(run.mock.calls[0][0].authorize).toBeUndefined();
  });
});

describe('联合部署：任务只由提交它的账号继续', () => {
  it.each([
    ['联合部署', deployment, true],
    ['独立部署', { url: origin, anonKey: 'sb_publishable_fixture' }, false]
  ])('%s提交时记下的账号不进任务和令牌', async (_name, config, joint) => {
    const result = deferred<Blob>();
    run.mockReturnValue(result.promise);
    const r = await open({ state: signedIn(accountA), config });
    ready(r);
    const generating = r.component.generate();
    await vi.waitFor(() => expect(run).toHaveBeenCalledOnce());
    const [id] = Object.keys(r.memory.read('relay-tasks-v1'));
    // 独立部署取结果不用带账号，单独记一份，只用来判断谁能解除锁定
    expect(r.memory.read('relay-owners-v1')).toEqual(joint ? { [id]: accountA } : {});
    expect(r.memory.read('relay-submitters-v1')).toEqual(joint ? {} : { [id]: accountA });
    expect(JSON.stringify([r.memory.read('tasks-v1'), r.memory.read('relay-tasks-v1')])).not.toContain(accountA);
    result.resolve(png());
    await generating;
  });

  it('换了账号：不发请求，任务保持原状并说明用原账号登录；换回来接着取', async () => {
    const r = await open({ state: signedIn(accountB), prepare: memory => waitingTask(memory, accountA) });
    expect(run).not.toHaveBeenCalled();
    expect(r.component.job()?.status).toBe('processing');
    expect(r.component.relayNotice()).toBe('这个任务由另一个账号提交，请用原账号登录后继续。');
    expect(r.memory.read('tasks-v1')[0].status).toBe('processing');
    await r.publish(signedOut);
    await r.publish(signedIn(accountA));
    await vi.waitFor(() => expect(r.component.saved()).toBe(true));
    expect(run).toHaveBeenCalledOnce();
  });

  it('取结果途中换了账号，剩下的请求不带新账号的令牌', async () => {
    const result = deferred<Blob>();
    run.mockReturnValue(result.promise);
    const r = await open({ state: signedIn(accountA), prepare: memory => waitingTask(memory, accountA) });
    const authorize = run.mock.calls[0][0].authorize!;
    await expect(authorize()).resolves.toBe(`token-${accountA}`);
    await r.publish(signedIn(accountB));
    await expect(authorize()).rejects.toThrow('这个任务由另一个账号提交');
  });

  it('已经结束的任务也只由原账号清理服务端记录', async () => {
    const r = await open({
      state: signedIn(accountB),
      prepare: memory => waitingTask(memory, accountA, { status: 'completed', saved: true })
    });
    expect(remove).not.toHaveBeenCalled();
    expect(Object.keys(r.memory.read('relay-tasks-v1'))).toEqual([taskId]);
    await r.publish(signedIn(accountA));
    await vi.waitFor(() => expect(r.memory.read('relay-tasks-v1')).toEqual({}));
    expect(remove).toHaveBeenCalledOnce();
  });

  it.each(['processing', 'completed', 'needs_review'])(
    '别的账号留下的任务（%s）只说明，不挡住自己生图；它的记录和令牌都不动，原账号回来接着处理',
    async status => {
      const r = await open({
        state: signedIn(accountB),
        prepare: memory => waitingTask(memory, accountA, { status })
      });
      ready(r);
      const [left] = r.memory.read('tasks-v1');
      const ticket = r.memory.read('relay-tasks-v1')[taskId];
      expect(r.component.relayNotice()).toBe(
        status === 'needs_review' ?
          '这个任务由另一个账号提交，请用原账号登录后再核对。登录方式：平台统一登录。'
        : '这个任务由另一个账号提交，请用原账号登录后继续。'
      );
      expect([r.component.inFlight(), r.component.working(), r.component.uncertain()]).toEqual([false, false, false]);
      expect(r.component.canGenerate()).toBe(true);

      await r.component.generate();
      expect(run).toHaveBeenCalledOnce();
      expect(run.mock.calls[0][0].id).not.toBe(taskId);
      expect(r.component.saved()).toBe(true);
      expect(r.memory.read('tasks-v1')).toContainEqual(left);
      expect(r.memory.read('relay-tasks-v1')[taskId]).toEqual(ticket);
      expect(remove.mock.calls.map(([id]) => id)).not.toContain(taskId);

      await r.publish(signedOut);
      await r.publish(signedIn(accountA));
      if (status === 'needs_review') return expect(r.component.uncertain()).toBe(true);
      await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(2));
      expect(run.mock.calls[1][0].id).toBe(taskId);
    }
  );

  it('两个账号都有没取完的任务时，先接着取自己的', async () => {
    const own = { ...task, id: second };
    const r = await open({
      state: signedIn(accountB),
      prepare: memory => {
        const ticket = () => ({ token: createRelayTaskToken(), accepted: true, protocol: 'openai' });
        memory.put('tasks-v1', [task, own]);
        memory.put('relay-tasks-v1', { [taskId]: ticket(), [second]: ticket() });
        memory.put('relay-owners-v1', { [taskId]: accountA, [second]: accountB });
      }
    });
    await vi.waitFor(() => expect(r.component.saved()).toBe(true));
    expect(run.mock.calls.map(([options]) => options.id)).toEqual([second]);
    expect(r.component.job()?.id).toBe(second);
  });

  it('自己的结果还在页面上时，不会换成别的账号的任务', async () => {
    const r = await open({ state: signedIn(accountB), prepare: memory => waitingTask(memory, accountA) });
    ready(r);
    await r.component.generate();
    const mine = r.component.job()?.id;
    await r.publish(signedOut);
    await r.publish(signedIn(accountB));
    expect(r.component.resultUrl()).toBe('blob:result');
    expect(r.component.job()?.id).toBe(mine);
  });

  it('自己这次出错时先说自己的原因；原账号留下的提示不会带给下一个账号', async () => {
    const r = await open({ state: signedIn(accountA), prepare: memory => waitingTask(memory, accountA) });
    r.component.job.set(null);
    r.component.error.set('请重新登录并恢复媒体权限后继续原任务。');
    r.component.saved.set(true);
    r.memory.put('tasks-v1', [task]);
    r.memory.put('relay-tasks-v1', {
      [taskId]: { token: createRelayTaskToken(), accepted: true, protocol: 'openai' }
    });
    r.memory.put('relay-owners-v1', { [taskId]: accountA });
    r.component.resultUrl.set(null);
    await r.publish(signedOut);
    await r.publish(signedIn(accountB));
    expect([r.component.relayNotice(), r.component.error()]).toEqual([
      '这个任务由另一个账号提交，请用原账号登录后继续。',
      ''
    ]);
    ready(r);
    r.authorize.mockRejectedValue(new Error('账号服务暂不可用，请重试。'));
    vi.mocked(ProductClient.prototype.credits).mockRejectedValue(new Error('账号服务暂不可用，请重试。'));
    await r.component.generate();
    expect(r.component.error()).toBe('账号服务暂不可用，请重试。');
    expect(r.component.relayNotice()).toBe('');
  });

  it('自己的任务失败以后，原因留在页面上，不会换成别的账号的任务', async () => {
    const r = await open({ state: signedIn(accountB), prepare: memory => waitingTask(memory, accountA) });
    ready(r);
    run.mockRejectedValueOnce(new ProviderFailure('平台拒绝了这次请求。', true));
    await r.component.generate();
    const mine = r.component.job()?.id;
    expect([r.component.job()?.status, mine === taskId]).toEqual(['failed', false]);
    await r.publish(signedOut);
    await r.publish(signedIn(accountB));
    expect([r.component.job()?.id, r.component.job()?.status, r.component.panelError()]).toEqual([
      mine,
      'failed',
      true
    ]);
  });

  it('导出备份时不带别的账号没取完的任务，不然导入以后要核对一个自己没提交过的任务', async () => {
    const done = { ...task, id: second, status: 'completed', saved: true };
    const r = await open({
      state: signedIn(accountB),
      prepare: memory => {
        waitingTask(memory, accountA);
        memory.put('tasks-v1', [task, done]);
      }
    });
    const pack = vi.spyOn(localBackup, 'createLocalBackup').mockResolvedValue(new Blob(['zip']));
    await r.component.exportBackup();
    expect(pack.mock.calls[0][3].map(item => item.id)).toEqual([second]);
  });

  it('任务记录满了先去掉没有令牌的：别的账号没取完的任务不会被挤掉', async () => {
    const r = await open({ state: signedIn(accountB), prepare: memory => waitingTask(memory, accountA) });
    ready(r);
    const old = Array.from({ length: 99 }, (_, index) => ({
      ...task,
      id: `20000000-0000-4000-8000-${String(index).padStart(12, '0')}`,
      status: 'completed',
      saved: true
    }));
    r.memory.put('tasks-v1', [...old, task]);
    await r.component.generate();
    const ids = (r.memory.read('tasks-v1') as { id: string }[]).map(item => item.id);
    expect([ids.length, ids.includes(taskId), ids.includes(old[98].id)]).toEqual([100, true, false]);
  });

  it('没有记下账号的旧任务照旧由当前账号续接', async () => {
    const r = await open({ state: signedIn(accountB), prepare: memory => waitingTask(memory) });
    await vi.waitFor(() => expect(r.component.saved()).toBe(true));
    expect(run).toHaveBeenCalledOnce();
  });

  it('断开平台账号以后，记着账号的任务不会不带账号就发请求', async () => {
    localStorage.setItem('aiao-media-sync-target-v1', JSON.stringify({ kind: 'disconnected' }));
    const r = await open({ prepare: memory => waitingTask(memory, accountA) });
    expect(run).not.toHaveBeenCalled();
    expect(r.component.job()?.status).toBe('processing');
    expect(r.component.relayNotice()).toBe('请登录后继续这个任务。');
  });
});

const selfHosted = { url: origin, anonKey: 'sb_publishable_fixture' };
describe.each([
  ['联合部署', deployment, 'relay-owners-v1', '平台统一登录'],
  ['邮箱登录的部署', selfHosted, 'relay-submitters-v1', '邮箱']
])('%s：「已核对，解除本机锁定」只有提交任务的本人能用', (_name, config, recordKey, method) => {
  const review =
    (owner?: string, change: object = {}) =>
    (memory: Memory) => {
      waitingTask(memory, undefined, { status: 'needs_review', ...change });
      if (owner) memory.put(recordKey, { [taskId]: owner });
    };
  const asked = () => vi.spyOn(window, 'confirm').mockReturnValue(true);
  /** 任务、令牌和平台上的记录都没动。 */
  const untouched = (r: Awaited<ReturnType<typeof open>>) => {
    expect(r.memory.read('tasks-v1')[0].acknowledged).toBeUndefined();
    expect(Object.keys(r.memory.read('relay-tasks-v1'))).toEqual([taskId]);
    expect(remove).not.toHaveBeenCalled();
  };

  it('本人核对完就能解除，平台上的任务记录随后清掉', async () => {
    const confirm = asked();
    const r = await open({ state: signedIn(accountA), config, prepare: review(accountA) });
    expect([r.component.uncertain(), r.component.unlockNotice()]).toEqual([true, '']);
    await r.component.acknowledgeUnknown();
    expect(confirm).toHaveBeenCalledOnce();
    expect([r.component.uncertain(), r.component.job()]).toEqual([false, null]);
    expect(r.memory.read('tasks-v1')[0].acknowledged).toBe(true);
    await vi.waitFor(() => expect(remove).toHaveBeenCalledOnce());
  });

  it('别人登录时不能替本人解除，说明怎么登录、不说原账号是谁，也不挡住别人；本人回来仍要核对', async () => {
    const confirm = asked();
    const r = await open({ state: signedIn(accountB), config, prepare: review(accountA) });
    await r.component.acknowledgeUnknown();
    expect(confirm).not.toHaveBeenCalled();
    untouched(r);
    expect(r.component.unlockNotice()).toContain(method);
    expect(r.component.relayNotice()).toBe(r.component.unlockNotice());
    expect(r.component.unlockNotice()).not.toContain(accountA);
    expect([r.component.uncertain(), r.component.inFlight()]).toEqual([false, false]);
    // 没人登录、或者还不知道是谁时，又要先核对才能导入和切换工作区
    for (const state of [signedOut, signedIn(accountB), offline]) {
      await r.publish(state);
      const locked = state.status !== 'signed-in';
      expect([r.component.uncertain(), r.component.inFlight()]).toEqual([locked, locked]);
    }
    expect(r.component.job()?.id).toBe(taskId);
    await r.publish(signedIn(accountA));
    expect([r.component.uncertain(), r.component.unlockNotice()]).toEqual([true, '']);
    await r.component.acknowledgeUnknown();
    expect(r.memory.read('tasks-v1')[0].acknowledged).toBe(true);
  });

  it('没登录时不能解除，说明用哪种方式登录', async () => {
    const confirm = asked();
    const r = await open({ state: signedOut, config, prepare: review(accountA) });
    await r.component.acknowledgeUnknown();
    expect(confirm).not.toHaveBeenCalled();
    untouched(r);
    expect(r.component.uncertain()).toBe(true);
    expect(r.component.unlockNotice()).toContain(method);
    expect(r.component.unlockNotice()).not.toContain(accountA);
  });

  it.each([
    ['正在验证会话', checking, '还没有核对完'],
    ['还没通过验证', offline, '还没有核对完'],
    ['平台不让用', refused, noAccess]
  ])('账号%s时不能解除，核对完才行', async (_state, state, text) => {
    const confirm = asked();
    const r = await open({ state, config, prepare: review(accountA) });
    await r.component.acknowledgeUnknown();
    expect(confirm).not.toHaveBeenCalled();
    untouched(r);
    expect(r.component.unlockNotice()).toContain(text);
    await r.publish(signedIn(accountA));
    expect(r.component.unlockNotice()).toBe('');
  });

  it('已经登录、本机副本还没核对完时也不能解除', async () => {
    const confirm = asked();
    const r = await open({ state: signedOut, config, prepare: review(accountA) });
    const read = r.metadata.read;
    const slow = deferred<void>();
    r.metadata.read = async () => {
      await slow.promise;
      return read();
    };
    await r.publish(signedIn(accountA));
    await r.component.acknowledgeUnknown();
    expect(confirm).not.toHaveBeenCalled();
    untouched(r);
    expect(r.component.unlockNotice()).toContain('还没有核对完');
    slow.resolve();
    await vi.waitFor(() => expect(r.component.unlockNotice()).toBe(''));
  });

  it.each([
    ['换了账号', [signedIn(accountB)]],
    ['同一个账号又重新核对', [checking, signedIn(accountA)]]
  ])('确认窗口开着时%s，点了确定也不解除', async (_change, states) => {
    const r = await open({ state: signedIn(accountA), config, prepare: review(accountA) });
    vi.spyOn(window, 'confirm').mockImplementation(() => {
      for (const state of states) void r.publish(state);
      return true;
    });
    await r.component.acknowledgeUnknown();
    await settle();
    untouched(r);
  });

  it('以前的任务没有记下账号：没登录时不能解除，任何核对完的账号都能，不会一直锁着', async () => {
    const confirm = asked();
    const r = await open({ state: signedOut, config, prepare: review() });
    await r.component.acknowledgeUnknown();
    expect(confirm).not.toHaveBeenCalled();
    untouched(r);
    expect(r.component.unlockNotice()).toContain(method);
    await r.publish(signedIn(accountB));
    expect(r.component.unlockNotice()).toBe('');
    await r.component.acknowledgeUnknown();
    expect(r.memory.read('tasks-v1')[0].acknowledged).toBe(true);
  });

  it.each(['direct', 'proxy'])('更早那种用自己供应商的任务（%s）和平台账号无关，不用登录', async channel => {
    asked();
    const r = await open({ state: signedOut, config, prepare: review(undefined, { channel }) });
    expect([r.component.uncertain(), r.component.unlockNotice()]).toEqual([true, '']);
    await r.component.acknowledgeUnknown();
    expect(r.component.uncertain()).toBe(false);
  });

  it('断开同步以后说明从哪里登录、用哪种方式，不能不登录就解除', async () => {
    localStorage.setItem('aiao-media-sync-target-v1', JSON.stringify({ kind: 'disconnected' }));
    const confirm = asked();
    const r = await open({ config, prepare: review(accountA) });
    await r.component.acknowledgeUnknown();
    expect(confirm).not.toHaveBeenCalled();
    untouched(r);
    expect(r.component.unlockNotice()).toContain('登录平台账号');
    expect(r.component.unlockNotice()).toContain(method);
  });

  it('没登录、任务还锁着也能导出备份，说明没核对的任务不在里面；导入和切换工作区仍要先核对', async () => {
    const done = { ...task, id: second, status: 'completed', saved: true };
    const r = await open({
      state: signedOut,
      config,
      prepare: memory => {
        review(accountA)(memory);
        memory.put('tasks-v1', [...memory.read('tasks-v1'), done]);
      }
    });
    const pack = vi.spyOn(localBackup, 'createLocalBackup').mockResolvedValue(new Blob(['zip']));
    const unpack = vi.spyOn(localBackup, 'readLocalBackup');
    expect([r.component.exportBlocked(), r.component.inFlight()]).toEqual([false, true]);
    await r.component.exportBackup();
    expect(pack.mock.calls[0][3].map(item => item.id)).toEqual([second]);
    expect(r.component.dataMessage()).toContain('没有核对的任务不在备份里');
    untouched(r);
    expect(r.component.uncertain()).toBe(true);

    const input = document.createElement('input');
    input.type = 'file';
    Object.defineProperty(input, 'files', { value: [new File(['zip'], 'backup.zip')] });
    await r.component.importBackup({ target: input } as unknown as Event);
    expect(unpack).not.toHaveBeenCalled();
    const confirm = asked();
    localStorage.setItem('aiao-local-previous-profile-v1', second);
    await r.component.restoreBackupWorkspace(second);
    expect(confirm).not.toHaveBeenCalled();
    // 解除以后同一步会走到确认，说明上面是锁挡住的
    r.component.uncertain.set(false);
    confirm.mockReturnValue(false);
    await r.component.restoreBackupWorkspace(second);
    expect(confirm).toHaveBeenCalledOnce();
  });
});

it('独立部署取结果途中换了人登录：结果没能确认时不挡住新的账号，本人回来再核对', async () => {
  const result = deferred<Blob>();
  run.mockReturnValue(result.promise);
  const r = await open({
    state: signedOut,
    config: selfHosted,
    prepare: memory => {
      waitingTask(memory);
      memory.put('relay-submitters-v1', { [taskId]: accountA });
    }
  });
  expect(run).toHaveBeenCalledOnce();
  await r.publish(signedIn(accountB));
  result.reject(new ProviderFailure('代理没有拿到确定结果', false));
  await vi.waitFor(() => expect(r.component.job()?.status).toBe('needs_review'));
  await settle();
  expect([r.component.uncertain(), r.component.inFlight()]).toEqual([false, false]);
  expect(r.component.unlockNotice()).toContain('另一个账号');
  expect(r.component.relayNotice()).toBe(r.component.unlockNotice());
  await r.publish(signedOut);
  await r.publish(signedIn(accountA));
  expect([r.component.uncertain(), r.component.unlockNotice()]).toEqual([true, '']);
});

it('独立部署另一个标签页关掉以后，这里接着取别人的任务：结果没能确认时不锁住现在的账号，也不叫他去核对', async () => {
  run.mockRejectedValue(new ProviderFailure('代理没有拿到确定结果', false));
  const held = deferred<void>();
  const request = vi.mocked(navigator.locks.request).getMockImplementation()!;
  vi.mocked(navigator.locks.request).mockImplementation(async (name: string, ...rest: unknown[]) => {
    if (name.startsWith('aiao-local-generation-')) await held.promise;
    return (request as (...args: unknown[]) => unknown)(name, ...rest) as never;
  });
  const r = await open({
    state: signedIn(accountB),
    config: selfHosted,
    prepare: memory => {
      waitingTask(memory);
      memory.put('relay-submitters-v1', { [taskId]: accountA });
    }
  });
  expect([r.component.relayAccount(), run.mock.calls.length]).toEqual([accountB, 0]);
  held.resolve();
  await vi.waitFor(() => expect(r.component.job()?.status).toBe('needs_review'));
  await settle();
  expect([r.component.uncertain(), r.component.error()]).toEqual([false, '']);
  expect(r.component.relayNotice()).toContain('另一个账号');
});

it('没登录时才存好的图片不挡着要核对的任务', async () => {
  const r = await open({
    state: signedOut,
    config: selfHosted,
    prepare: memory => {
      waitingTask(memory, undefined, { status: 'needs_review' });
      memory.put('relay-submitters-v1', { [taskId]: accountA });
    }
  });
  const read = () => (r.component as unknown as { readTasks(): Promise<void> }).readTasks();
  r.component.resultUrl.set('blob:result');
  await read();
  expect(r.component.resultUrl()).toBe('blob:result');
  r.component.saved.set(true);
  await read();
  expect([r.component.job()?.id, r.component.resultUrl(), r.component.uncertain()]).toEqual([taskId, null, true]);
});

it('独立部署核对完账号只重新看锁：不接着取没取完的，不和同步抢', async () => {
  run.mockRejectedValue(new relayApi.RelayContinuationFailure('平台任务暂不可读，请稍后刷新。'));
  const r = await open({ state: signedOut, config: selfHosted, prepare: memory => waitingTask(memory) });
  expect(run).toHaveBeenCalledOnce();
  await r.publish(signedIn(accountA));
  expect(run).toHaveBeenCalledOnce();
  expect([r.component.job()?.status, r.component.uncertain()]).toEqual(['processing', false]);
});

it('独立部署里别人的图片存好以后，本人回来先看到要核对的任务', async () => {
  const r = await open({
    state: signedIn(accountB),
    config: selfHosted,
    prepare: memory => {
      waitingTask(memory, undefined, { status: 'needs_review' });
      memory.put('relay-submitters-v1', { [taskId]: accountA });
    }
  });
  r.component.job.set({ ...task, id: second, status: 'completed', saved: true } as never);
  r.component.resultUrl.set('blob:result');
  r.component.saved.set(true);
  await r.publish(signedOut);
  await r.publish(signedIn(accountA));
  expect([r.component.job()?.id, r.component.resultUrl(), r.component.uncertain()]).toEqual([taskId, null, true]);
});

it.each([
  ['没记下账号的任务不用登录就能解除，不会一直锁着', undefined, ''],
  ['记着账号的任务等账号服务恢复', accountA, '账号服务']
])('没有账号服务的部署里，%s', async (_name, owner, text) => {
  vi.spyOn(window, 'confirm').mockReturnValue(true);
  const r = await open({
    config: null,
    prepare: memory => {
      waitingTask(memory, undefined, { status: 'needs_review' });
      if (owner) memory.put('relay-submitters-v1', { [taskId]: owner });
    }
  });
  expect(r.component.unlockNotice()).toContain(text);
  await r.component.acknowledgeUnknown();
  expect(r.component.uncertain()).toBe(!!owner);
});

describe('联合部署：去统一登录再回来', () => {
  const text = '要配音的文字';
  let confirm: MockInstance<typeof window.confirm>;
  let finish: MockInstance<SupabaseAuthClient['completePlatformLogin']>;
  beforeEach(() => {
    confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
    // jsdom 不能真的离开页面，用地址后面的 # 看有没有去
    vi.spyOn(SupabaseAuthClient.prototype, 'startPlatformLogin').mockResolvedValue('#left');
    finish = vi.spyOn(SupabaseAuthClient.prototype, 'completePlatformLogin').mockResolvedValue();
  });
  const left = () => location.hash === '#left';
  const kept = () => Object.keys(sessionStorage).filter(key => key.startsWith('aiao-media-return'));
  const visit = (address: string) => {
    history.replaceState(null, '', address);
    return open({ state: signedOut });
  };

  it.each([
    ['登录成功', undefined],
    ['登录失败', '统一登录已过期，请重试。']
  ])('%s都回到原来的页面，媒体页里的文字还在', async (_name, failure) => {
    const before = await visit('/tts');
    before.component.mediaText.set(text);
    await before.component.beginPlatformLogin();
    expect([left(), confirm.mock.calls.length]).toEqual([true, 0]);
    if (failure) finish.mockRejectedValue(new Error(failure));
    const { component } = await visit('/auth/callback?code=fixture&state=fixture');
    expect(finish).toHaveBeenCalledOnce();
    expect([location.pathname, location.search, component.view()]).toEqual(['/tts', '', 'tts']);
    expect([component.mediaText(), component.authMessage()]).toEqual([text, failure ?? '']);
    expect([component.authOpen(), kept()]).toEqual([true, []]);
    // 只用一次，之后刷新不会再冒出来
    expect((await visit('/tts')).component.mediaText()).toBe('');
  });

  it('设置页回到原来那一栏', async () => {
    await (await visit('/providers#sync')).component.beginPlatformLogin();
    const { component } = await visit('/auth/callback?code=fixture');
    expect([location.pathname + location.hash, component.view(), component.settingsTab()]).toEqual([
      '/providers#sync',
      'providers',
      'sync'
    ]);
  });

  it('没登录就退回来，文字也还在', async () => {
    const before = await visit('/music');
    before.component.mediaText.set(text);
    await before.component.beginPlatformLogin();
    expect((await visit('/music')).component.mediaText()).toBe(text);
  });

  it.each(['//evil.example.test/', '/admin/', 'constructor', '/auth/callback'])(
    '记下的地址 %s 不是用户端页面时回首页',
    async path => {
      await (await visit('/tts')).component.beginPlatformLogin();
      const [key] = kept();
      sessionStorage.setItem(key, JSON.stringify({ ...JSON.parse(sessionStorage.getItem(key)!), path }));
      const { component } = await visit('/auth/callback?code=fixture');
      expect([location.pathname, component.view()]).toEqual(['/', 'discover']);
    }
  );

  it('存不下来的内容先说清楚：不去就什么都不变，确认了再去', async () => {
    const { component } = await visit('/asr');
    component.referenceImage.set(new File(['png'], 'reference.png', { type: 'image/png' }));
    component.mediaAudio.set('speech.wav');
    component.draftStatus.set('conflict');
    await component.beginPlatformLogin();
    expect(confirm.mock.calls).toEqual([
      ['前往统一登录会离开这个页面，选好的参考图、上传的音频、没有保存成功的生图草稿不会保留。仍要前往吗？']
    ]);
    expect([left(), kept(), component.authBusy()]).toEqual([false, [], false]);
    confirm.mockReturnValue(true);
    await component.beginPlatformLogin();
    expect(left()).toBe(true);
  });

  it.each<[string, SupabaseAuthState, string]>([
    [
      '核对过了',
      { ...signedIn(accountB), user: { id: accountB, email: 'b@example.test' } },
      '别的标签页已经换了账号，现在登录的是 b@example.test，没有退出。'
    ],
    ['没有邮箱', signedIn(accountB), `别的标签页已经换了账号，现在登录的是 ${accountB}，没有退出。`],
    ['一时没核对成', offline, '别的标签页已经换了账号，那个账号没有退出。']
  ])('点退出时别的标签页已经换了账号（%s）：说明现在登录的是谁，不说已经退出', async (_name, next, message) => {
    const r = await open({ state: signedIn(accountA) });
    const notify = vi.spyOn(r.component as unknown as { notify(text: string): void }, 'notify');
    vi.spyOn(SupabaseAuthClient.prototype, 'signOut').mockImplementation(async () => {
      await r.publish(signedOut);
      await r.publish(next);
      return true;
    });
    await r.component.signOut();
    expect(r.component.authUser()).toEqual(next.user);
    expect(r.component.authMessage()).toBe(message);
    expect(notify.mock.calls).toEqual([[message]]);
  });

  it('退出以后换个人登录，看不到上一个人没提交的文字', async () => {
    history.replaceState(null, '', '/tts');
    const r = await open({ state: signedIn(accountA) });
    vi.spyOn(SupabaseAuthClient.prototype, 'signOut').mockImplementation(async () => {
      await r.publish(signedOut);
      return false;
    });
    r.component.mediaText.set(text);
    await r.component.signOut();
    expect(r.component.authMessage()).toBe('已退出账号。本机数据保留在当前浏览器。');
    expect(r.component.mediaText()).toBe('');
    r.component.mediaText.set('没登录时写的');
    await r.publish(signedIn(accountB));
    expect(r.component.mediaText()).toBe('没登录时写的');
  });

  it.each([
    ['换个人', accountB, ''],
    ['自己', accountA, text]
  ])('会话失效以后%s登录，不离开页面', async (_name, next, left) => {
    history.replaceState(null, '', '/tts');
    const r = await open({ state: signedIn(accountA) });
    r.component.mediaText.set(text);
    await r.publish(offline);
    await r.publish(signedOut);
    expect(r.component.mediaText()).toBe(text);
    await r.publish(signedIn(next));
    expect(r.component.mediaText()).toBe(left);
  });

  it.each([
    ['换个人', accountB, ''],
    ['自己', accountA, text]
  ])('会话失效以后%s去统一登录再回来', async (_name, next, left) => {
    history.replaceState(null, '', '/tts');
    const before = await open({ state: signedIn(accountA) });
    before.component.mediaText.set(text);
    await before.publish(signedOut);
    await before.component.beginPlatformLogin();
    const after = await visit('/auth/callback?code=fixture');
    await after.publish(signedIn(next));
    expect(after.component.mediaText()).toBe(left);
  });

  it('没登录时写的文字，去统一登录再回来还在', async () => {
    const before = await visit('/tts');
    before.component.mediaText.set(text);
    await before.component.beginPlatformLogin();
    const after = await visit('/auth/callback?code=fixture');
    await after.publish(signedIn(accountB));
    expect(after.component.mediaText()).toBe(text);
  });

  it('首页快捷输入里还没带走的文字和媒体页的一样：登录回来还在，只用一次', async () => {
    const before = await visit('/');
    before.component.quickText.set('雨后的山谷');
    before.component.mediaText.set(text);
    await before.component.beginPlatformLogin();
    expect([left(), confirm.mock.calls.length]).toEqual([true, 0]);
    const { component } = await visit('/auth/callback?code=fixture');
    expect([component.view(), component.quickText(), component.mediaText()]).toEqual(['discover', '雨后的山谷', text]);
    expect((await visit('/')).component.quickText()).toBe('');
  });

  it('上一版记下的内容里没有首页的文字，照样打开', async () => {
    sessionStorage.setItem('aiao-media-return-v1', JSON.stringify({ path: '/tts', hash: '', text, account: null }));
    const { component } = await visit('/auth/callback?code=fixture');
    expect([component.quickText(), component.mediaText()]).toEqual(['', text]);
  });

  it('首页快捷输入里的文字退出或换个人登录就清空，自己重新登录还在', async () => {
    history.replaceState(null, '', '/');
    const r = await open({ state: signedIn(accountA) });
    vi.spyOn(SupabaseAuthClient.prototype, 'signOut').mockImplementation(async () => {
      await r.publish(signedOut);
      return false;
    });
    r.component.quickText.set('雨后的山谷');
    await r.publish(signedOut);
    await r.publish(signedIn(accountA));
    expect(r.component.quickText()).toBe('雨后的山谷');
    await r.publish(signedOut);
    await r.publish(signedIn(accountB));
    expect(r.component.quickText()).toBe('');
    r.component.quickText.set('第二个人写的');
    await r.component.signOut();
    expect(r.component.quickText()).toBe('');
  });

  it('本机保存不可用时，写了一半的生图提示词也要先问', async () => {
    const { component } = await visit('/');
    component.draftStatus.set('inactive');
    await component.beginPlatformLogin();
    expect([confirm.mock.calls.length, left()]).toEqual([0, true]);
    location.hash = '';
    Object.assign(component, { studio: null });
    component.onPromptChanged(plainPrompt('写了一半的提示词'));
    component.draftStatus.set('inactive');
    await component.beginPlatformLogin();
    expect(confirm.mock.calls[0]?.[0]).toContain('没有保存成功的生图草稿不会保留');
    expect(left()).toBe(false);
  });

  it('没能去成统一登录：记下的文字当场清掉，以后刷新不会冒出来', async () => {
    const { component } = await visit('/tts');
    component.mediaText.set(text);
    vi.mocked(SupabaseAuthClient.prototype.startPlatformLogin).mockRejectedValueOnce(new Error('统一登录暂不可用。'));
    await component.beginPlatformLogin();
    expect([component.authMessage(), component.mediaText(), kept()]).toEqual(['统一登录暂不可用。', text, []]);
  });

  it.each(['浏览器不让读', '记下的内容坏了'])('%s时照样打开页面，从首页开始', async reason => {
    sessionStorage.setItem('aiao-media-return-v1', '{');
    const read = Storage.prototype.getItem;
    if (reason === '浏览器不让读')
      vi.spyOn(Storage.prototype, 'getItem').mockImplementation(function (this: Storage, key) {
        if (this === sessionStorage) throw new DOMException('blocked', 'SecurityError');
        return read.call(this, key);
      });
    const { component } = await visit('/auth/callback?code=fixture');
    expect([location.pathname, component.view(), component.mediaText()]).toEqual(['/', 'discover', '']);
    expect(finish).toHaveBeenCalledOnce();
  });

  it('浏览器不让暂存时，有文字才需要确认', async () => {
    const { component } = await visit('/tts');
    component.mediaText.set(text);
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('full', 'QuotaExceededError');
    });
    await component.beginPlatformLogin();
    expect(confirm.mock.calls[0][0]).toContain('媒体页里的文字不会保留');
    expect(left()).toBe(false);
    component.mediaText.set('');
    component.quickText.set('雨后的山谷');
    await component.beginPlatformLogin();
    expect(confirm.mock.calls[1][0]).toBe('前往统一登录会离开这个页面，首页写的文字不会保留。仍要前往吗？');
    expect(left()).toBe(false);
    component.quickText.set('');
    await component.beginPlatformLogin();
    expect([confirm.mock.calls.length, left()]).toEqual([2, true]);
  });
});

describe('联合部署：旧平台的本机副本', () => {
  const config = { ...deployment, previousDataOrigin: previousOrigin };
  const old = () => [account(accountA, previousOrigin, local)];
  let confirm: MockInstance<typeof window.confirm>;
  let remote: MockInstance<ProductClient['ownWorkspace']>;
  let focused: MockInstance<typeof document.hasFocus>;
  beforeEach(() => {
    confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
    focused = vi.spyOn(document, 'hasFocus').mockReturnValue(true);
    remote = vi
      .spyOn(ProductClient.prototype, 'ownWorkspace')
      .mockImplementation(async access => ({ id: remoteId, owner_id: access.userId }));
  });

  it('说了不接入，续期、刷新和重新登录都不再问', async () => {
    const r = await open({ config, profiles: old() });
    await r.publish(signedIn(accountA));
    expect(confirm).toHaveBeenCalledOnce();
    expect(confirm.mock.calls[0][0]).toContain('旧副本仍留在这台设备上');
    expect(r.component.currentProfileId()).not.toBe(local);
    await r.publish(signedIn(accountA));
    await r.publish(signedOut);
    await r.publish(signedIn(accountA));
    const again = await open({ config, profiles: r.registry().profiles, state: signedIn(accountA) });
    expect(confirm).toHaveBeenCalledOnce();
    expect(remote).toHaveBeenCalledOnce();
    expect(again.registry().profiles[0]).toMatchObject({ id: local, account: { projectOrigin: previousOrigin } });
  });

  it.each<[string, (r: Awaited<ReturnType<typeof open>>) => boolean]>([
    [
      '窗口没能打开',
      () => {
        throw new Error('blocked');
      }
    ],
    [
      '回答时状态已经变了',
      r => {
        r.component.targetKind.set('disconnected');
        return false;
      }
    ]
  ])('%s不算拒绝，下次还会问', async (_name, answer) => {
    const r = await open({ config, profiles: old() });
    confirm.mockImplementationOnce(() => answer(r));
    await r.publish(signedIn(accountA));
    r.component.targetKind.set('platform');
    await r.publish(signedIn(accountA));
    expect(confirm).toHaveBeenCalledTimes(2);
  });

  it('自动询问得到「不接入」以后留下说明：浏览器没弹出窗口时也会当成不接入', async () => {
    const r = await open({ config, profiles: old() });
    await r.publish(signedIn(accountA));
    expect(r.component.currentProfileId()).not.toBe(local);
    expect(r.component.storageMessage()).toContain('「接入旧副本」');
    expect(r.component.toast()).toBe(r.component.storageMessage());
    const again = await open({ config, profiles: r.registry().profiles, state: signedIn(accountA) });
    expect(again.component.storageMessage()).toBe('');
    confirm.mockReturnValue(true);
    await r.component.adoptPreviousWorkspace(local);
    expect(r.component.authMessage()).toContain('已接入旧副本');
    expect(r.component.storageMessage()).toBe('');
  });

  it('自动核对时对不上：说明旧副本还在、从哪里导出，只说一次；换个账号不会看到', async () => {
    remote.mockResolvedValue({ id: second, owner_id: accountA });
    const r = await open({ config, profiles: old() });
    await r.publish(signedIn(accountA));
    expect(confirm).not.toHaveBeenCalled();
    expect(r.component.currentProfileId()).not.toBe(local);
    expect(r.component.storageMessage()).toContain('可以在账号窗口里导出');
    expect(r.component.toast()).toBe(r.component.storageMessage());
    const again = await open({ config, profiles: r.registry().profiles, state: signedIn(accountA) });
    expect(again.component.storageMessage()).toBe('');
    const other = await open({ config, profiles: old(), state: signedIn(accountB) });
    expect(other.component.storageMessage()).toBe('');
  });

  it('说了不接入，但换副本没换成：说明不算说过，下次登录不再问，只说明', async () => {
    const r = await open({ config, profiles: old() });
    vi.spyOn(WorkspaceSession.prototype, 'select').mockRejectedValueOnce(new Error('草稿存在冲突。'));
    await r.publish(signedIn(accountA));
    expect(r.component.storageMessage()).toBe('草稿存在冲突。');
    await r.publish(signedIn(accountA));
    expect(confirm).toHaveBeenCalledOnce();
    expect(r.component.storageMessage()).toContain('「接入旧副本」');
    const again = await open({ config, profiles: r.registry().profiles, state: signedIn(accountA) });
    expect([confirm.mock.calls.length, again.component.storageMessage()]).toEqual([1, '']);
  });

  it('说明过以后，记下的和以前的版本一样：那时说过不接入的不会再说一遍', async () => {
    const r = await open({ config, profiles: old() });
    await r.publish(signedIn(accountA));
    const [declined] = Object.keys(localStorage).filter(key => key.startsWith('aiao-media-adoption-declined'));
    expect(localStorage.getItem(declined)).toBe('1');
  });

  it.each(['在别的标签页换了账号', '自己退出再换账号'])('%s：不再显示上一个账号的旧副本说明', async way => {
    remote.mockResolvedValueOnce({ id: second, owner_id: accountA });
    const r = await open({ config, profiles: old() });
    await r.publish(signedIn(accountA));
    expect(r.component.storageMessage()).toContain('可以在账号窗口里导出');
    if (way === '自己退出再换账号') await r.component.signOut();
    await r.publish(signedOut);
    await r.publish(signedIn(accountB));
    expect(r.component.storageMessage()).toBe('');
  });

  it('同一个账号重新核对：只说一次的说明还留着', async () => {
    remote.mockResolvedValue({ id: second, owner_id: accountA });
    const r = await open({ config, profiles: old() });
    await r.publish(signedIn(accountA));
    await r.publish(signedOut);
    await r.publish(signedIn(accountA));
    expect(r.component.storageMessage()).toContain('可以在账号窗口里导出');
  });

  it('后来自动核对对上了、接入了旧副本：不再说它没有接入', async () => {
    remote.mockResolvedValueOnce({ id: second, owner_id: accountA });
    const r = await open({ config, profiles: old() });
    await r.publish(signedIn(accountA));
    expect(r.component.storageMessage()).toContain('没有接入');
    confirm.mockReturnValue(true);
    await r.publish(signedIn(accountA));
    expect([r.component.currentProfileId(), r.component.storageMessage()]).toEqual([local, '']);
  });

  it.each(['令牌过期又重新核对', '令牌续期'])(
    '接入旧副本的途中%s：同步照样保持暂停，也不再说没有接入',
    async moment => {
      remote.mockResolvedValueOnce({ id: second, owner_id: accountA });
      const r = await open({ config, profiles: old() });
      const resume = vi.spyOn(ProductWorkspaceController.prototype, 'resume').mockResolvedValue();
      await r.publish(signedIn(accountA));
      expect(r.component.storageMessage()).toContain('没有接入');
      confirm.mockReturnValue(true);
      let proceed!: () => void;
      const held = new Promise<void>(resolve => (proceed = resolve));
      const { adoptAccount } = WorkspaceRegistry.prototype;
      const adopting = vi.spyOn(WorkspaceRegistry.prototype, 'adoptAccount').mockImplementationOnce(async function (
        this: WorkspaceRegistry,
        ...options
      ) {
        await held;
        return adoptAccount.apply(this, options);
      });
      await r.publish(signedIn(accountA));
      expect(adopting).toHaveBeenCalledOnce();
      if (moment === '令牌续期') await r.publish(signedIn(accountA));
      else await r.publish({ status: 'unverified', user: null, message: '' });
      proceed();
      await settle();
      await r.publish(signedIn(accountA));
      expect([r.component.currentProfileId(), r.component.syncPaused(), r.component.storageMessage()]).toEqual([
        local,
        true,
        ''
      ]);
      expect([confirm.mock.calls.length, adopting.mock.calls.length]).toEqual([1, 1]);
      expect(resume).not.toHaveBeenCalled();
    }
  );

  /** 下一次写入归属停在开头，`proceed` 以后才写，或者照 `error` 失败。 */
  function holdAdoption() {
    let proceed!: (error?: Error) => void;
    const held = new Promise<void>((resolve, reject) => {
      proceed = error => (error ? reject(error) : resolve());
    });
    const { adoptAccount } = WorkspaceRegistry.prototype;
    const adopting = vi.spyOn(WorkspaceRegistry.prototype, 'adoptAccount').mockImplementationOnce(async function (
      this: WorkspaceRegistry,
      ...options
    ) {
      await held;
      return adoptAccount.apply(this, options);
    });
    return { adopting, proceed };
  }

  it('核对远端的途中令牌续期：只问一次，接入以后没取完的任务接着取', async () => {
    confirm.mockReturnValue(true);
    const asked = deferred<{ id: string; owner_id: string }>();
    const again = deferred<{ id: string; owner_id: string }>();
    remote.mockReturnValueOnce(asked.promise).mockReturnValueOnce(again.promise);
    const r = await open({ config, profiles: old(), prepare: memory => waitingTask(memory, accountA) });
    await r.publish(signedIn(accountA));
    await r.publish(signedIn(accountA));
    asked.resolve({ id: remoteId, owner_id: accountA });
    await settle();
    again.resolve({ id: remoteId, owner_id: accountA });
    await settle();
    expect(confirm).toHaveBeenCalledOnce();
    expect([r.component.currentProfileId(), r.component.syncPaused(), r.component.storageMessage()]).toEqual([
      local,
      true,
      ''
    ]);
    expect(run).toHaveBeenCalledOnce();
  });

  it('接入没写成，途中又续期过两次：再问一次，答应了就接入，不会打开一份空的', async () => {
    confirm.mockReturnValue(true);
    const r = await open({ config, profiles: [unsynced(accountA, previousOrigin, local)] });
    const { adoptLocalCopy } = WorkspaceRegistry.prototype;
    const failing = deferred<void>();
    const adopting = vi.spyOn(WorkspaceRegistry.prototype, 'adoptLocalCopy').mockImplementationOnce(async function (
      this: WorkspaceRegistry,
      ...options
    ) {
      await failing.promise;
      return adoptLocalCopy.apply(this, options);
    });
    await r.publish(signedIn(accountA));
    await r.publish(signedIn(accountA));
    await r.publish(signedIn(accountA));
    failing.reject(new Error('空间不足'));
    await settle();
    expect([confirm.mock.calls.length, adopting.mock.calls.length]).toEqual([2, 2]);
    expect([r.component.currentProfileId(), r.component.storageMessage()]).toEqual([local, '']);
    expect(r.registry().profiles).toHaveLength(1);
  });

  it.each(['接入写到一半', '接入还没开始写'])('%s时退出，又登录同一个账号：接入一次，不报错', async moment => {
    confirm.mockReturnValue(true);
    const r = await open({ config, profiles: old() });
    const { adopting, proceed } = holdAdoption();
    const checkpoint = deferred<void>();
    const { adopt } = WorkspaceSession.prototype;
    if (moment === '接入还没开始写')
      vi.spyOn(WorkspaceSession.prototype, 'adopt').mockImplementationOnce(async function (
        this: WorkspaceSession<unknown>,
        ...options
      ) {
        const port = (this as unknown as { port: { checkpoint: () => Promise<void> } }).port;
        vi.spyOn(port, 'checkpoint').mockReturnValueOnce(checkpoint.promise);
        return adopt.apply(this, options);
      });
    await r.publish(signedIn(accountA));
    await r.publish(signedOut);
    await r.publish(signedIn(accountA));
    checkpoint.resolve();
    proceed();
    await settle();
    await settle();
    expect(adopting).toHaveBeenCalledOnce();
    expect(confirm).toHaveBeenCalledTimes(moment === '接入写到一半' ? 1 : 2);
    expect([r.component.currentProfileId(), r.component.syncPaused(), r.component.storageMessage()]).toEqual([
      local,
      true,
      ''
    ]);
    expect(r.registry().profiles).toHaveLength(1);
  });

  it.each(['写入归属', '核对远端'])(
    '自己接入旧副本，%s的途中令牌续期：说的是已经接入，旧说明不再留着',
    async moment => {
      const r = await open({ config, profiles: old() });
      const resume = vi.spyOn(ProductWorkspaceController.prototype, 'resume').mockResolvedValue();
      await r.publish(signedIn(accountA));
      expect(r.component.storageMessage()).toContain('没有接入');
      confirm.mockReturnValue(true);
      const asked = deferred<{ id: string; owner_id: string }>();
      const { proceed } = holdAdoption();
      if (moment === '核对远端') remote.mockReturnValueOnce(asked.promise);
      const adopting = r.component.adoptPreviousWorkspace(local);
      await settle();
      await r.publish(signedIn(accountA));
      asked.resolve({ id: remoteId, owner_id: accountA });
      proceed();
      await adopting;
      await settle();
      expect(r.component.authMessage()).toBe('已接入旧副本，同步保持暂停，可以手动恢复。');
      expect([r.component.currentProfileId(), r.component.syncPaused(), r.component.storageMessage()]).toEqual([
        local,
        true,
        ''
      ]);
      expect(resume).not.toHaveBeenCalled();
    }
  );

  it('换副本时会话失效了：还有效的说明留着', async () => {
    remote.mockResolvedValue({ id: second, owner_id: accountA });
    const r = await open({ config, profiles: old() });
    await r.publish(signedIn(accountA));
    expect(r.component.storageMessage()).toContain('没有接入');
    const { follow } = WorkspaceSession.prototype;
    const held = deferred<void>();
    vi.spyOn(WorkspaceSession.prototype, 'follow').mockImplementationOnce(async function (
      this: WorkspaceSession<unknown>
    ) {
      await held.promise;
      return follow.call(this);
    });
    await r.publish(signedIn(accountA));
    await r.publish({ status: 'unverified', user: null, message: '' });
    held.resolve();
    await settle();
    expect([r.component.storageMessage(), r.component.relayAccount()]).toEqual([
      expect.stringContaining('没有接入'),
      null
    ]);
    await r.publish(signedIn(accountA));
    expect(r.component.storageMessage()).toContain('没有接入');
  });

  it('还有另一份旧副本时，接入的途中令牌续期：接入的那份不再说没有接入', async () => {
    remote.mockResolvedValueOnce({ id: second, owner_id: accountA });
    const r = await open({ config, profiles: [...old(), unsynced(accountA, previousOrigin, second)] });
    await r.publish(signedIn(accountA));
    expect(r.component.storageMessage()).toContain('没有接入');
    confirm.mockReturnValue(true);
    const { proceed } = holdAdoption();
    await r.publish(signedIn(accountA));
    await r.publish(signedIn(accountA));
    proceed();
    await settle();
    expect([r.component.currentProfileId(), r.component.storageMessage()]).toEqual([local, '']);
    expect(confirm).toHaveBeenCalledOnce();
  });

  /** 另一个窗口把 `local` 接入了现在的平台，还恢复了同步。 */
  const adoptElsewhere = (r: Awaited<ReturnType<typeof open>>) =>
    (r.component as unknown as { registry: WorkspaceRegistry }).registry.adoptAccount(
      local,
      { userId: accountA, projectOrigin: previousOrigin },
      { userId: accountA, projectOrigin: origin },
      remoteId
    );
  const pauseMarks = () => Object.keys(localStorage).filter(key => key.startsWith('aiao-media-sync-paused'));
  /** 下一次询问停在窗口上，等用户回答。 */
  function holdQuestion() {
    const answered = deferred<boolean>();
    const ask = vi
      .spyOn(LocalImageMvp.prototype as unknown as { ask: () => Promise<boolean> }, 'ask')
      .mockReturnValueOnce(answered.promise);
    return { ask, answer: answered.resolve };
  }

  it('询问时另一个窗口已经接入、恢复了同步：不停掉它，直接打开那一份，不再说没有接入', async () => {
    remote.mockResolvedValueOnce({ id: second, owner_id: accountA });
    const r = await open({ config, profiles: old() });
    await r.publish(signedIn(accountA));
    expect(r.component.storageMessage()).toContain('没有接入');
    const { answer } = holdQuestion();
    await r.publish(signedIn(accountA));
    await adoptElsewhere(r);
    answer(true);
    await settle();
    expect(pauseMarks()).toEqual([]);
    expect([r.component.currentProfileId(), r.component.storageMessage()]).toEqual([local, '']);
  });

  it.each([true, false])('自己来接入，询问时另一个窗口已经接入，回答 %s 都说明已经接入了', async accepted => {
    const r = await open({ config, profiles: old() });
    await r.publish(signedIn(accountA));
    const { answer } = holdQuestion();
    const adopting = r.component.adoptPreviousWorkspace(local);
    await settle();
    await adoptElsewhere(r);
    answer(accepted);
    await adopting;
    await settle();
    expect(r.component.authMessage()).toBe('这份旧副本已经在另一个窗口接入了。');
    expect(pauseMarks()).toEqual([]);
    expect([r.component.currentProfileId(), r.component.storageMessage()]).toEqual([local, '']);
  });

  it('没在询问时另一个窗口接入了：这个窗口也不再说没有接入', async () => {
    remote.mockResolvedValueOnce({ id: second, owner_id: accountA });
    const r = await open({ config, profiles: old() });
    await r.publish(signedIn(accountA));
    expect(r.component.storageMessage()).toContain('没有接入');
    await adoptElsewhere(r);
    await r.publish(signedIn(accountA));
    expect([r.component.currentProfileId(), r.component.storageMessage()]).toEqual([local, '']);
    expect(confirm).not.toHaveBeenCalled();
  });

  it('自己来接入，等着自动核对时退出了账号：不再问要不要接入', async () => {
    remote.mockResolvedValueOnce({ id: second, owner_id: accountA });
    const r = await open({ config, profiles: [...old(), unsynced(accountA, previousOrigin, second)] });
    await r.publish(signedIn(accountA));
    const asked = deferred<{ id: string; owner_id: string }>();
    remote.mockReturnValueOnce(asked.promise);
    const { ask } = holdQuestion();
    await r.publish(signedIn(accountA));
    const adopting = r.component.adoptPreviousWorkspace(second);
    await settle();
    await r.publish(signedOut);
    asked.resolve({ id: remoteId, owner_id: accountA });
    await adopting;
    await settle();
    expect(ask).not.toHaveBeenCalled();
  });

  it.each(['换副本没换成', '核对时退出了'])('%s：对不上的说明不算说过，下次登录再说', async moment => {
    const mismatch = { id: second, owner_id: accountA };
    remote.mockResolvedValue(mismatch);
    const r = await open({ config, profiles: old() });
    let answer!: () => void;
    if (moment === '换副本没换成')
      vi.spyOn(WorkspaceSession.prototype, 'select').mockRejectedValueOnce(new Error('草稿存在冲突。'));
    else remote.mockReturnValueOnce(new Promise(resolve => (answer = () => resolve(mismatch))));
    await r.publish(signedIn(accountA));
    if (moment === '核对时退出了') {
      await r.publish(signedOut);
      answer();
      await settle();
    }
    expect(r.component.storageMessage()).toBe(moment === '换副本没换成' ? '草稿存在冲突。' : '');
    await r.publish(signedIn(accountA));
    expect(r.component.storageMessage()).toContain('可以在账号窗口里导出');
  });

  it('后来对上了、自己接入了旧副本：不再说它没有接入', async () => {
    remote.mockResolvedValueOnce({ id: second, owner_id: accountA });
    const r = await open({ config, profiles: old() });
    await r.publish(signedIn(accountA));
    expect(r.component.storageMessage()).toContain('没有接入');
    confirm.mockReturnValue(true);
    await r.component.adoptPreviousWorkspace(local);
    expect([r.component.currentProfileId(), r.component.storageMessage()]).toEqual([local, '']);
  });

  it('询问时说清启用同步以后就不能再接入', async () => {
    const r = await open({ config, profiles: old() });
    await r.publish(signedIn(accountA));
    expect(confirm.mock.calls[0][0]).toContain('启用同步以后就不能再接入');
  });

  it('核对时断了一次网：说明在等什么，过一会儿自己再核对，然后接着取结果', async () => {
    confirm.mockReturnValue(true);
    remote.mockRejectedValueOnce(new Error('产品服务暂不可用，原数据保留。'));
    const r = await open({ config, profiles: old(), prepare: memory => waitingTask(memory, accountA) });
    vi.useFakeTimers();
    await r.publish(signedIn(accountA));
    expect(r.component.relayNotice()).toBe('这个账号的本机副本还没有核对完，核对后会接着取回结果。');
    expect(r.component.storageMessage()).toBe('产品服务暂不可用，原数据保留。');
    expect(run).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1000);
    await settle();
    expect(remote).toHaveBeenCalledTimes(2);
    expect(confirm).toHaveBeenCalledOnce();
    expect(run).toHaveBeenCalledOnce();
    expect([r.component.relayNotice(), r.component.storageMessage()]).toEqual(['', '']);
    await vi.advanceTimersByTimeAsync(60000);
    expect(remote).toHaveBeenCalledTimes(2);
  });

  it('核对时断了网，窗口重新获得焦点或网络恢复就马上再核对', async () => {
    remote.mockRejectedValueOnce(new Error('offline')).mockRejectedValueOnce(new Error('offline'));
    const r = await open({ config, profiles: old() });
    vi.useFakeTimers();
    await r.publish(signedIn(accountA));
    r.component.recheckAuth();
    await settle();
    expect(remote).toHaveBeenCalledTimes(2);
    r.component.onOnline();
    await settle();
    expect(remote).toHaveBeenCalledTimes(3);
    expect(confirm).toHaveBeenCalledOnce();
    r.component.recheckAuth();
    await settle();
    expect(remote).toHaveBeenCalledTimes(3);
  });

  it('页面在后台时浏览器会压掉询问：先不问、不记，也不换副本，回到页面再问', async () => {
    focused.mockReturnValue(false);
    const r = await open({ config, profiles: old() });
    vi.useFakeTimers();
    await r.publish(signedIn(accountA));
    await vi.advanceTimersByTimeAsync(60000);
    expect([confirm, remote].map(call => call.mock.calls.length)).toEqual([0, 0]);
    expect(Object.keys(localStorage).filter(key => key.startsWith('aiao-media-adoption-declined'))).toEqual([]);
    expect(r.registry().selectedId).toBe(local);
    expect(r.component.storageMessage()).toBe('回到这个页面以后，会接着核对旧平台账号的本机副本。');
    focused.mockReturnValue(true);
    confirm.mockReturnValue(true);
    r.component.recheckAuth();
    await settle();
    expect(confirm).toHaveBeenCalledOnce();
    expect(r.component.currentProfileId()).toBe(local);
    expect([r.component.identityBlocked(), r.component.storageMessage()]).toEqual([false, '']);
  });

  it.each(['自动重试时', '等平台回答时'])('%s页面到了后台，也等回来再问', async moment => {
    const r = await open({ config, profiles: old() });
    vi.useFakeTimers();
    remote.mockImplementationOnce(async access => {
      focused.mockReturnValue(false);
      if (moment === '自动重试时') throw new Error('offline');
      return { id: remoteId, owner_id: access.userId };
    });
    await r.publish(signedIn(accountA));
    await vi.advanceTimersByTimeAsync(60000);
    expect(confirm).not.toHaveBeenCalled();
    expect(remote).toHaveBeenCalledOnce();
    focused.mockReturnValue(true);
    r.component.recheckAuth();
    await settle();
    expect(confirm).toHaveBeenCalledOnce();
  });

  it('核对时平台明确拒绝：说原因，不自己反复核对，窗口重新获得焦点再试', async () => {
    confirm.mockReturnValue(true);
    const r = await open({ config, profiles: old(), prepare: memory => waitingTask(memory, accountA) });
    vi.useFakeTimers();
    const allowed = r.authorize.getMockImplementation()!;
    r.authorize.mockRejectedValue(new MediaAccessRefused(noAccess));
    await r.publish(signedIn(accountA));
    expect(r.component.relayNotice()).toBe(noAccess);
    const asked = r.authorize.mock.calls.length;
    await vi.advanceTimersByTimeAsync(60000);
    expect(r.authorize).toHaveBeenCalledTimes(asked);
    r.authorize.mockImplementation(allowed);
    r.component.recheckAuth();
    await settle();
    expect(run).toHaveBeenCalledOnce();
    expect(r.component.relayNotice()).toBe('');
  });

  it('再次核对时询问窗口还开着，窗口重新获得焦点不会打断这次接入', async () => {
    remote.mockRejectedValueOnce(new Error('offline'));
    const r = await open({ config, profiles: old() });
    vi.useFakeTimers();
    await r.publish(signedIn(accountA));
    confirm.mockReturnValue(true).mockImplementationOnce(() => {
      r.component.recheckAuth();
      return true;
    });
    await vi.advanceTimersByTimeAsync(1000);
    await settle();
    expect(confirm).toHaveBeenCalledOnce();
    expect(remote).toHaveBeenCalledTimes(2);
    expect(r.component.currentProfileId()).toBe(local);
    expect(r.component.syncPaused()).toBe(true);
  });

  it('答应接入以后本机没接成：不会自己反复询问', async () => {
    confirm.mockReturnValue(true);
    vi.spyOn(WorkspaceRegistry.prototype, 'adoptAccount').mockRejectedValue(new Error('旧工作区不匹配'));
    const r = await open({ config, profiles: old() });
    vi.useFakeTimers();
    await r.publish(signedIn(accountA));
    expect(r.component.storageMessage()).toBe('旧工作区不匹配');
    r.component.recheckAuth();
    await vi.advanceTimersByTimeAsync(60000);
    expect(confirm).toHaveBeenCalledOnce();
  });

  it('一个账号拒绝了，不影响另一个账号', async () => {
    const r = await open({ config, profiles: [...old(), account(accountB, previousOrigin, second)] });
    await r.publish(signedIn(accountA));
    await r.publish(signedOut);
    await r.publish(signedIn(accountB));
    expect(confirm).toHaveBeenCalledTimes(2);
  });

  it('拒绝以后可以在账号窗口里再接入，核对和自动询问时一样，同步保持暂停', async () => {
    const sync = vi.spyOn(ProductWorkspaceController.prototype, 'resume').mockResolvedValue();
    const r = await open({ config, profiles: old() });
    await r.publish(signedIn(accountA));
    expect(r.component.previousCopies()).toEqual([{ id: local, synced: true, adoptable: true }]);
    await r.component.adoptPreviousWorkspace(local);
    expect(confirm).toHaveBeenCalledTimes(2);
    expect(r.component.authMessage()).toBe('没有接入，旧副本仍留在这台设备上。');
    expect(r.component.syncBlocksAdoption()).toBe(true);

    remote.mockResolvedValueOnce({ id: second, owner_id: accountA });
    await r.component.adoptPreviousWorkspace(local);
    expect(confirm).toHaveBeenCalledTimes(2);
    expect(r.component.authMessage()).toBe(
      '旧副本和这个账号现在的远端工作区对不上，没有接入，旧副本没有改动。需要里面的内容，可以导出旧副本。'
    );

    remote.mockRejectedValueOnce(new Error('offline'));
    await r.component.adoptPreviousWorkspace(local);
    expect(r.component.authMessage()).toBe('没有完成核对，请稍后重试。');

    r.authorize.mockRejectedValueOnce(new MediaAccessRefused(noAccess));
    await r.component.adoptPreviousWorkspace(local);
    expect(r.component.authMessage()).toBe(noAccess);
    expect(r.component.adoptingWorkspace()).toBe(false);

    confirm.mockReturnValue(true);
    await r.component.adoptPreviousWorkspace(local);
    expect(r.component.authMessage()).toBe('已接入旧副本，同步保持暂停，可以手动恢复。');
    expect(r.component.currentProfileId()).toBe(local);
    expect(r.registry().profiles[0]).toMatchObject({ id: local, account: { userId: accountA, projectOrigin: origin } });
    expect(r.component.previousCopies()).toEqual([]);
    expect(r.component.syncPaused()).toBe(true);
    expect(sync).not.toHaveBeenCalled();
  });

  it('没有旧副本时没有接入入口', async () => {
    const r = await open({ config, state: signedIn(accountA) });
    expect(r.component.previousCopies()).toEqual([]);
    expect(remote).not.toHaveBeenCalled();
  });

  describe('没同步过的旧副本', () => {
    const half = { ...account(accountA, previousOrigin, local, false) };
    half.binding = { ...half.binding!, state: 'pending' };

    it.each([
      ['没启用过同步', unsynced(accountA, previousOrigin, local)],
      ['首次同步只做了一半', half]
    ])('%s：先问，答应了只换归属，不核对远端、不启用同步，没取完的任务接着取', async (_name, profile) => {
      confirm.mockReturnValue(true);
      const sync = vi.spyOn(ProductWorkspaceController.prototype, 'resume').mockResolvedValue();
      const r = await open({ config, profiles: [profile], prepare: memory => waitingTask(memory, accountA) });
      await r.publish(signedIn(accountA));
      expect(confirm).toHaveBeenCalledOnce();
      expect(confirm.mock.calls[0][0]).toContain('没有同步过');
      expect(remote).not.toHaveBeenCalled();
      expect(r.component.currentProfileId()).toBe(local);
      expect(r.component.identityBlocked()).toBe(false);
      expect(r.registry().profiles).toEqual([
        {
          ...unsynced(accountA, origin, local),
          binding: profile.binding && { ...profile.binding, state: 'paused', remoteWorkspaceId: null },
          ...(profile.binding ? { replicaWorkspaceId: remoteId } : {})
        }
      ]);
      expect([r.component.previousCopies(), r.component.syncPaused()]).toEqual([[], false]);
      expect(sync).not.toHaveBeenCalled();
      await vi.waitFor(() => expect(r.component.saved()).toBe(true));
      const again = await open({ config, profiles: r.registry().profiles, state: signedIn(accountA) });
      expect(again.component.currentProfileId()).toBe(local);
      expect(confirm).toHaveBeenCalledOnce();
    });

    it('不接入时记住、留下说明，以后随时可以在账号窗口里接入', async () => {
      const r = await open({ config, profiles: [unsynced(accountA, previousOrigin, local)] });
      await r.publish(signedIn(accountA));
      expect(r.component.currentProfileId()).not.toBe(local);
      expect(r.component.storageMessage()).toContain('「接入旧副本」');
      expect(r.component.storageMessage()).not.toContain('启用同步以前');
      await r.publish(signedOut);
      await r.publish(signedIn(accountA));
      expect(confirm).toHaveBeenCalledOnce();
      expect(r.component.previousCopies()).toEqual([{ id: local, synced: false, adoptable: true }]);
      expect(r.component.syncBlocksAdoption()).toBe(false);
      confirm.mockReturnValue(true);
      await r.component.adoptPreviousWorkspace(local);
      expect(r.component.currentProfileId()).toBe(local);
      expect(r.component.authMessage()).toContain('已接入旧副本');
      expect(r.component.storageMessage()).toBe('');
    });

    it('现在的账号已经启用同步：不自动问，仍可以自己接入', async () => {
      vi.spyOn(ProductWorkspaceController.prototype, 'resume').mockResolvedValue();
      const r = await open({
        config,
        profiles: [unsynced(accountA, previousOrigin, local), account(accountA, origin, second)]
      });
      await r.publish(signedIn(accountA));
      expect(confirm).not.toHaveBeenCalled();
      expect(r.component.currentProfileId()).toBe(second);
      expect(r.component.previousCopies()).toEqual([{ id: local, synced: false, adoptable: true }]);
      confirm.mockReturnValue(true);
      await r.component.adoptPreviousWorkspace(local);
      expect(r.component.currentProfileId()).toBe(local);
      expect(r.registry().profiles.find(profile => profile.id === second)?.binding?.state).toBe('paused');
      expect(r.component.authMessage()).toContain('原来在同步的那份已经暂停');
      // 续期和刷新以后还是用户自己选的这一份，不会悄悄换回去
      await r.publish(signedIn(accountA));
      expect(r.component.currentProfileId()).toBe(local);
      const { selectedId, profiles } = r.registry();
      const again = await open({
        config,
        profiles: [...profiles].sort(profile => (profile.id === selectedId ? -1 : 1)),
        state: signedIn(accountA)
      });
      expect(again.component.currentProfileId()).toBe(local);
    });

    it('别人的旧副本不列出来，也不问', async () => {
      const r = await open({ config, profiles: [unbound(second), unsynced(accountB, previousOrigin, local)] });
      await r.publish(signedIn(accountA));
      expect(confirm).not.toHaveBeenCalled();
      expect(r.component.previousCopies()).toEqual([]);
    });
  });

  describe('导出旧副本', () => {
    const synced = () => [account(accountA, previousOrigin, local), account(accountA, origin, second)];
    const file = (name: string) => ({ name, blob: new Blob(['zip']) });
    let downloads: string[];
    beforeEach(() => {
      downloads = [];
      vi.spyOn(ProductWorkspaceController.prototype, 'resume').mockResolvedValue();
      vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
        downloads.push(this.download);
      });
      copyExport.exportCopy.mockReset().mockImplementation(async function* () {
        yield file('aiao-previous-backup.zip');
        yield file('aiao-previous-media.zip');
        return 0;
      });
    });

    it('启用同步以后接不进来的旧副本仍列出来，可以导出，不改它也不换副本', async () => {
      const r = await open({ config, profiles: synced() });
      await r.publish(signedIn(accountA));
      expect(confirm).not.toHaveBeenCalled();
      expect(r.component.previousCopies()).toEqual([{ id: local, synced: true, adoptable: false }]);
      const before = r.registry().profiles;
      await r.component.exportPreviousWorkspace(local);
      expect(copyExport.exportCopy).toHaveBeenCalledWith(r.memory.store);
      expect(r.memory.store.close).toHaveBeenCalled();
      expect(downloads).toEqual(['aiao-previous-backup.zip', 'aiao-previous-media.zip']);
      expect(r.component.authMessage()).toContain('2 个文件');
      expect(r.component.authMessage()).toContain('成片工程不在里面');
      expect(r.registry().profiles).toEqual(before);
      expect([r.component.currentProfileId(), r.component.dataBusy()]).toEqual([second, false]);
    });

    it.each([
      ['有损坏的作品', 2, '2 个作品'],
      ['没有内容', null, '没有可以导出的内容，成片工程不能导出']
    ])('%s时说明', async (_name, skipped, message) => {
      copyExport.exportCopy.mockImplementation(async function* () {
        if (skipped !== null) yield file('aiao-previous-backup.zip');
        return skipped ?? 0;
      });
      const r = await open({ config, profiles: synced() });
      await r.publish(signedIn(accountA));
      await r.component.exportPreviousWorkspace(local);
      expect(r.component.authMessage()).toContain(message);
    });

    it('导出途中换了账号就停下；读不出来时说明原因，都把那份副本关好', async () => {
      const r = await open({ config, profiles: synced() });
      await r.publish(signedIn(accountA));
      copyExport.exportCopy.mockImplementationOnce(async function* () {
        yield file('aiao-previous-backup.zip');
        await r.publish(signedOut);
        yield file('aiao-previous-media.zip');
        return 0;
      });
      await r.component.exportPreviousWorkspace(local);
      expect(downloads).toEqual(['aiao-previous-backup.zip']);
      expect(r.component.authMessage()).toBe('账号已变化，没有导出完。旧副本没有改动。');
      await r.publish(signedIn(accountA));
      r.memory.store.close.mockClear();
      copyExport.exportCopy.mockReturnValueOnce({
        next: () => Promise.reject(new Error('本地图片暂不可读，未删除持久文件。'))
      });
      await r.component.exportPreviousWorkspace(local);
      expect(r.component.authMessage()).toBe('本地图片暂不可读，未删除持久文件。');
      expect(r.memory.store.close).toHaveBeenCalledOnce();
      expect(r.component.dataBusy()).toBe(false);
    });

    it('打开着的就是旧副本、核对又一直不通过时，也能导出；用的是打开着的那份，不关掉它', async () => {
      remote.mockRejectedValue(new Error('暂时不能核对远端工作区。'));
      const r = await open({ config, profiles: old() });
      await r.publish(signedIn(accountA));
      expect([r.component.identityBlocked(), r.component.settingsBusy()]).toEqual([true, true]);
      expect(r.component.copyBusy()).toBe(false);
      await r.component.exportPreviousWorkspace(local);
      expect(copyExport.exportCopy).toHaveBeenCalledWith(r.memory.store);
      expect(downloads).toHaveLength(2);
      expect(r.memory.store.close).not.toHaveBeenCalled();
    });

    it('不是这个账号的旧副本不能导出', async () => {
      const r = await open({ config, profiles: [unbound(second), account(accountB, previousOrigin, local)] });
      await r.publish(signedIn(accountA));
      await r.component.exportPreviousWorkspace(local);
      expect(copyExport.exportCopy).not.toHaveBeenCalled();
    });
  });
});

describe('正在导出成片时换账号、换副本', () => {
  const profileKey = 'aiao-local-profile-v1';
  const third = '10000000-0000-4000-8000-000000000003';
  /** 成片页的替身，正在导出。`end` 是导出结束，不管做没做成。 */
  function exporting(r: Awaited<ReturnType<typeof open>>) {
    const busy = signal(true);
    const requireIdle = () => {
      if (busy()) throw new FilmExportRunning();
    };
    const film = {
      exporting: () => busy(),
      requireIdle,
      leave: vi.fn(async () => requireIdle()),
      checkpoint: vi.fn(async () => undefined),
      flush: vi.fn(async () => undefined),
      unsaved: () => false
    };
    Object.assign(r.component, { film: signal(film) });
    r.component.filmStarted();
    return {
      film,
      busy,
      end: async () => {
        busy.set(false);
        await r.component.filmEnded('「甲」已导出，存在图库里。');
        await settle();
      }
    };
  }
  const now = (r: Awaited<ReturnType<typeof open>>) => ({
    current: r.component.currentProfileId(),
    selected: r.registry().selectedId,
    hidden: r.component.identityBlocked() || r.component.workspaceSwitching(),
    waiting: r.component.heldNotice() !== ''
  });
  /** 另一个窗口换到 `id`。 */
  const elsewhere = async (r: Awaited<ReturnType<typeof open>>, id: string) => {
    const { generation, ...state } = r.registry();
    await r.metadata.write(local, JSON.stringify({ ...state, generation: generation + 1, selectedId: id }));
    localStorage.setItem(profileKey, id);
    r.component.onWorkspaceChanged(new StorageEvent('storage', { key: profileKey, newValue: id }));
    await settle();
  };
  const switchNow = async (r: Awaited<ReturnType<typeof open>>) => {
    await r.component.switchNow();
    await settle();
  };
  const ownCopies = {
    state: signedIn(accountA),
    profiles: [unsynced(accountA, origin, local), unsynced(accountA, origin, second), unsynced(accountA, origin, third)]
  };

  it('没登录时在导出，登录的账号另有一份：导完也不自己换，等用户点了才换', async () => {
    const r = await open({ state: signedOut, profiles: [unbound(local), unsynced(accountA, origin, second)] });
    const { end } = exporting(r);
    await r.publish(signedIn(accountA));
    const waiting = { current: local, selected: local, hidden: false, waiting: true };
    expect(now(r)).toEqual(waiting);
    expect(r.component.heldNotice()).toMatch(/正在导出视频，先不换.*结束.*换过去/);
    expect(r.openStore).toHaveBeenCalledOnce();
    r.component.recheckAuth();
    await settle();
    expect(now(r)).toEqual(waiting);
    await end();
    expect(now(r)).toEqual(waiting);
    expect(r.component.heldNotice()).not.toContain('正在导出');
    // 令牌续期会再核对一次账号，也不能趁机换走
    await r.publish(signedIn(accountA));
    expect(now(r)).toEqual(waiting);
    await switchNow(r);
    expect(now(r)).toEqual({ current: second, selected: second, hidden: false, waiting: false });
    expect(r.component.relayAccount()).toBe(accountA);
  });

  it('等着换副本时不能提交新任务：做到一半换走，会以为没提交成又付一次', async () => {
    const r = await open(ownCopies);
    const { end } = exporting(r);
    ready(r);
    const allowed = () => [!r.component.mediaPaused(), r.component.canGenerate()];
    expect(allowed()).toEqual([true, true]);
    await elsewhere(r, second);
    expect(allowed()).toEqual([false, false]);
    await end();
    expect(allowed()).toEqual([false, false]);
    expect(r.component.heldNotice()).toContain('才能提交新的生成任务');
    await elsewhere(r, local);
    expect(allowed()).toEqual([true, true]);
  });

  it('换成另一个账号：大图也关掉，不给他看上一个人的内容；结束以后马上换到他的那一份', async () => {
    const r = await open({
      state: signedIn(accountA),
      profiles: [unsynced(accountA, origin, local), unsynced(accountB, origin, second)]
    });
    const { end } = exporting(r);
    const notify = vi.spyOn(r.component as never, 'notify');
    r.component.viewer.set({ work: { prompt: '甲的图片' } } as never);
    await r.publish(signedIn(accountB));
    expect(r.component.viewer()).toBeNull();
    expect(now(r)).toEqual({ current: local, selected: local, hidden: true, waiting: true });
    expect(r.component.heldNotice()).toMatch(/结束.*自动换过去/);
    await end();
    expect(now(r)).toEqual({ current: second, selected: second, hidden: false, waiting: false });
    // 成片的名字是上一个人写的
    expect(notify).not.toHaveBeenCalledWith(expect.stringContaining('甲'));
  });

  describe('打开着的是没归属的副本，登录的人换了', () => {
    /** 甲在没归属的副本里写东西、导出，看着一张大图；这时登录的换成了乙。 */
    async function handedOver(...profiles: WorkspaceProfile[]) {
      const r = await open({ state: signedIn(accountA), profiles: [unbound(local), ...profiles] });
      const { end } = exporting(r);
      const notify = vi.spyOn(r.component as never, 'notify');
      r.component.viewer.set({ work: { prompt: '甲的图片' } } as never);
      await r.publish(signedOut);
      expect(r.component.viewer()).not.toBeNull();
      await r.publish(signedIn(accountB));
      return { r, end, notify };
    }

    it('乙有自己的一份：甲的内容马上收起来，结束以后不等乙点就换，不提甲的片名', async () => {
      const { r, end, notify } = await handedOver(unsynced(accountB, origin, second));
      expect(r.component.viewer()).toBeNull();
      expect(now(r)).toEqual({ current: local, selected: local, hidden: true, waiting: true });
      expect(r.component.heldNotice()).toMatch(/结束.*自动换过去/);
      await r.publish(signedIn(accountB));
      expect(now(r)).toEqual({ current: local, selected: local, hidden: true, waiting: true });
      await end();
      expect(now(r)).toEqual({ current: second, selected: second, hidden: false, waiting: false });
      expect(notify).not.toHaveBeenCalledWith(expect.stringContaining('甲'));
    });

    it('导出还没结束，甲又登录回来：接着看自己的，不用换', async () => {
      const { r, end } = await handedOver(unsynced(accountB, origin, second));
      await r.publish(signedIn(accountA));
      expect(now(r)).toEqual({ current: local, selected: local, hidden: false, waiting: false });
      await end();
      expect(now(r)).toEqual({ current: local, selected: local, hidden: false, waiting: false });
    });

    it('甲等着换的时候换成了乙：也不等乙点', async () => {
      const r = await open({
        state: signedOut,
        profiles: [unbound(local), unsynced(accountA, origin, second), unsynced(accountB, origin, third)]
      });
      const { end } = exporting(r);
      await r.publish(signedIn(accountA));
      await end();
      expect(now(r)).toEqual({ current: local, selected: local, hidden: false, waiting: true });
      await r.publish(signedIn(accountB));
      expect(now(r)).toEqual({ current: third, selected: third, hidden: false, waiting: false });
    });

    it('乙没有自己的一份：没归属的副本谁都能打开，和没在导出时一样', async () => {
      const { r, end } = await handedOver();
      const same = { current: local, selected: local, hidden: false, waiting: false };
      expect(now(r)).toEqual(same);
      await end();
      expect(now(r)).toEqual(same);
    });

    it('乙接着用了这一份，别的窗口再换走：在用的是乙，等乙点了才换', async () => {
      const { r, end } = await handedOver(unbound(second));
      await elsewhere(r, second);
      const waiting = { current: local, selected: second, hidden: false, waiting: true };
      expect(now(r)).toEqual(waiting);
      await end();
      expect(now(r)).toEqual(waiting);
    });

    it.each([
      ['统一登录', deployment],
      ['独立部署', selfHosted]
    ])(
      '甲在别的窗口选了没归属的一份，乙登录后不算是乙选的：结束以后换到乙自己的那一份（%s）',
      async (_name, config) => {
        const r = await open({
          config,
          state: signedIn(accountA),
          profiles: [unsynced(accountA, origin, local), unbound(second), unsynced(accountB, origin, third)]
        });
        const { end } = exporting(r);
        await elsewhere(r, second);
        await r.publish(signedOut);
        await r.publish(signedIn(accountB));
        expect(now(r)).toEqual({ current: local, selected: second, hidden: true, waiting: true });
        await end();
        expect(now(r)).toEqual({ current: third, selected: third, hidden: false, waiting: false });
        await r.publish(signedIn(accountB));
        expect(now(r)).toEqual({ current: third, selected: third, hidden: false, waiting: false });
      }
    );

    it.each([
      ['统一登录', deployment],
      ['独立部署', selfHosted]
    ])('主区收着时，乙在别的窗口选了自己的另一份：结束以后打开乙选的，不是默认的（%s）', async (_name, config) => {
      const r = await open({
        config,
        state: signedIn(accountA),
        profiles: [
          unsynced(accountA, origin, local),
          unsynced(accountB, origin, second),
          unsynced(accountB, origin, third)
        ]
      });
      const { end } = exporting(r);
      await r.publish(signedOut);
      await r.publish(signedIn(accountB));
      await elsewhere(r, second);
      expect(now(r)).toEqual({ current: local, selected: second, hidden: true, waiting: true });
      await end();
      expect(now(r)).toEqual({ current: second, selected: second, hidden: false, waiting: false });
    });

    it('甲退出以后没登录的人开始导出，途中登录成乙：是他自己的导出，页面和结果都留着，点了才换', async () => {
      const r = await open({
        state: signedIn(accountA),
        profiles: [unbound(local), unsynced(accountB, origin, second)]
      });
      const notify = vi.spyOn(r.component as never, 'notify');
      await r.publish(signedOut);
      const { end } = exporting(r);
      await r.publish(signedIn(accountB));
      expect(now(r)).toEqual({ current: local, selected: local, hidden: false, waiting: true });
      await end();
      expect(now(r)).toEqual({ current: local, selected: local, hidden: false, waiting: true });
      expect(notify).toHaveBeenCalledWith('「甲」已导出，存在图库里。');
      await switchNow(r);
      expect(now(r)).toEqual({ current: second, selected: second, hidden: false, waiting: false });
    });

    it('甲的会话还没验证成就开始导出，再换成乙：还是甲的导出，不给乙看', async () => {
      const r = await open({
        state: signedIn(accountA),
        profiles: [unbound(local), unsynced(accountB, origin, second)]
      });
      await r.publish(offline);
      const { end } = exporting(r);
      await r.publish(signedIn(accountB));
      expect(now(r)).toEqual({ current: local, selected: local, hidden: true, waiting: true });
      await end();
      expect(now(r)).toEqual({ current: second, selected: second, hidden: false, waiting: false });
    });

    it('甲退出以后没登录就换到另一份，乙在那里登录：不算甲在用，等乙点了才换', async () => {
      const r = await open({
        state: signedIn(accountA),
        profiles: [unbound(local), unbound(second), unsynced(accountB, origin, third)]
      });
      await r.publish(signedOut);
      await r.component.selectWorkspace(second);
      await settle();
      const { end } = exporting(r);
      await r.publish(signedIn(accountB));
      await end();
      expect(now(r)).toEqual({ current: second, selected: second, hidden: false, waiting: true });
    });
  });

  it('换成另一个账号，导出结束时还有别的操作在跑：做完以后自己换', async () => {
    const r = await open({
      state: signedIn(accountA),
      profiles: [unsynced(accountA, origin, local), unsynced(accountB, origin, second)]
    });
    const { end } = exporting(r);
    r.component.modelBusy.set(true);
    await r.publish(signedIn(accountB));
    await end();
    expect(now(r)).toMatchObject({ current: local, hidden: true });
    (r.component as unknown as { finishModelOperation(): void }).finishModelOperation();
    await settle();
    expect(now(r)).toEqual({ current: second, selected: second, hidden: false, waiting: false });
  });

  it('导出还没结束又换回原来的账号：不用换了，也不再说要换', async () => {
    const r = await open({
      state: signedIn(accountA),
      profiles: [unsynced(accountA, origin, local), unsynced(accountB, origin, second)]
    });
    const { end } = exporting(r);
    await r.publish(signedIn(accountB));
    await r.publish(signedIn(accountA));
    expect(now(r)).toEqual({ current: local, selected: local, hidden: false, waiting: false });
    await end();
    expect(now(r)).toEqual({ current: local, selected: local, hidden: false, waiting: false });
    expect(r.openStore).toHaveBeenCalledOnce();
  });

  it('等用户点的时候退出了账号：不用换了，提示也收起来', async () => {
    const r = await open({ state: signedOut, profiles: [unbound(local), unsynced(accountA, origin, second)] });
    const { end } = exporting(r);
    await r.publish(signedIn(accountA));
    await end();
    await r.publish(signedOut);
    expect(now(r)).toEqual({ current: local, selected: local, hidden: false, waiting: false });
  });

  it('自己在账号窗口里换副本、接入旧副本：导出途中不能选，结束以后照常', async () => {
    const r = await open({
      ...ownCopies,
      profiles: [...ownCopies.profiles, unsynced(accountA, previousOrigin, remoteId)],
      config: { ...deployment, previousDataOrigin: previousOrigin }
    });
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true);
    const { end } = exporting(r);
    expect(r.component.filmExporting()).toBe(true);
    await r.component.selectWorkspace(second);
    await r.component.adoptPreviousWorkspace(remoteId);
    const stayed = { current: local, selected: local, hidden: false, waiting: false };
    expect([now(r), confirm.mock.calls.length]).toEqual([stayed, 0]);
    // 令牌续期也不影响
    await r.publish(signedIn(accountA));
    await end();
    expect(now(r)).toEqual(stayed);
    await r.component.selectWorkspace(second);
    await settle();
    expect(now(r)).toEqual({ ...stayed, current: second, selected: second });
    await r.component.adoptPreviousWorkspace(remoteId);
    await settle();
    expect(confirm).toHaveBeenCalledOnce();
    expect(now(r)).toEqual({ ...stayed, current: remoteId, selected: remoteId });
  });

  it('另一个窗口换了副本：不说读取失败或没有保存；导完点了才跟着换，换到最后选的那一份', async () => {
    const r = await open(ownCopies);
    const { end } = exporting(r);
    await elsewhere(r, second);
    expect(now(r)).toEqual({ current: local, selected: second, hidden: false, waiting: true });
    expect(r.component.storageMessage()).toBe('');
    await end();
    await r.publish(signedIn(accountA));
    expect(now(r)).toEqual({ current: local, selected: second, hidden: false, waiting: true });
    await elsewhere(r, third);
    expect(now(r)).toEqual({ current: local, selected: third, hidden: false, waiting: true });
    await switchNow(r);
    expect(now(r)).toEqual({ current: third, selected: third, hidden: false, waiting: false });
  });

  it('等着跟别的窗口换时自己选了一份：以自己后来选的为准', async () => {
    const r = await open(ownCopies);
    const { end } = exporting(r);
    await elsewhere(r, second);
    await end();
    await r.component.selectWorkspace(third);
    await settle();
    expect(now(r)).toEqual({ current: third, selected: third, hidden: false, waiting: false });
  });

  it('等着跟别的窗口换时自己接入旧副本：也以自己后来选的为准', async () => {
    const r = await open({
      state: signedIn(accountA),
      profiles: [...ownCopies.profiles, unsynced(accountA, previousOrigin, remoteId)],
      config: { ...deployment, previousDataOrigin: previousOrigin }
    });
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    const { end } = exporting(r);
    await elsewhere(r, second);
    await end();
    await r.component.adoptPreviousWorkspace(remoteId);
    await settle();
    expect(now(r)).toEqual({ current: remoteId, selected: remoteId, hidden: false, waiting: false });
  });

  describe.each([
    {
      where: '统一登录，选没归属的',
      config: deployment,
      state: signedIn(accountA),
      profiles: [unsynced(accountA, origin, local), unbound(second), unsynced(accountA, origin, third)]
    },
    {
      where: '独立部署，选另一份自己的',
      config: selfHosted,
      state: signedOut,
      profiles: [unbound(local), unsynced(accountA, origin, second), unsynced(accountA, origin, third)]
    }
  ])('等着换的时候选了一份，账号还没核对完：打开选的那一份，不是账号默认的（$where）', page => {
    async function waiting() {
      const r = await open(page);
      const { end } = exporting(r);
      if (page.state === signedOut) await r.publish(signedIn(accountA));
      else {
        await elsewhere(r, third);
        // 令牌续期要再核对一次账号，核对不完
        await r.publish(signedIn(accountA));
      }
      await end();
      expect(now(r)).toMatchObject({ current: local, waiting: true });
      return r;
    }
    const chosen = { current: second, selected: second, hidden: false, waiting: false };

    it('在账号窗口里选', async () => {
      const r = await waiting();
      await r.component.selectWorkspace(second);
      await settle();
      expect(now(r)).toEqual(chosen);
      expect(r.component.relayAccount()).toBe(accountA);
    });

    it('在别的窗口选，这边点「现在换过去」', async () => {
      const r = await waiting();
      await elsewhere(r, second);
      expect(now(r)).toMatchObject({ current: local, waiting: true });
      await switchNow(r);
      expect(now(r)).toEqual(chosen);
      expect(r.component.relayAccount()).toBe(accountA);
    });
  });

  describe('等着换的时候去接入旧副本，没有接入', () => {
    const old = '10000000-0000-4000-8000-000000000004';
    const config = { ...deployment, previousDataOrigin: previousOrigin };
    const declined = '没有接入，旧副本仍留在这台设备上。';
    const waiting = { current: local, selected: local, hidden: false, waiting: true };

    beforeEach(() => void vi.spyOn(document, 'hasFocus').mockReturnValue(true));

    it('等的是账号的那一份，答了「否」：不顺带换过去，点了才换', async () => {
      const profiles = [unbound(local), unsynced(accountA, origin, second), unsynced(accountA, previousOrigin, old)];
      const r = await open({ config, profiles, state: signedOut });
      const { end } = exporting(r);
      vi.spyOn(window, 'confirm').mockReturnValue(false);
      await r.publish(signedIn(accountA));
      await end();
      expect(now(r)).toEqual(waiting);
      await r.component.adoptPreviousWorkspace(old);
      await settle();
      expect(now(r)).toEqual(waiting);
      expect(r.component.authMessage()).toBe(declined);
      expect(r.component.mediaPaused()).toBe(true);
      await switchNow(r);
      expect(now(r)).toEqual({ current: second, selected: second, hidden: false, waiting: false });
    });

    it('等的是别的窗口换的那一份，答了「否」：不顺带换过去；那边换回来就不用等了', async () => {
      const r = await open({
        config,
        state: signedIn(accountA),
        profiles: [...ownCopies.profiles, unsynced(accountA, previousOrigin, old)]
      });
      const { end } = exporting(r);
      vi.spyOn(window, 'confirm').mockReturnValue(false);
      await elsewhere(r, second);
      await end();
      await r.component.adoptPreviousWorkspace(old);
      await settle();
      expect(now(r)).toEqual({ ...waiting, selected: second });
      expect(r.component.authMessage()).toBe(declined);
      await elsewhere(r, local);
      expect(now(r)).toEqual({ ...waiting, waiting: false });
    });

    it('和远端对不上，或者还在核对时别的窗口又换了：也不顺带换过去', async () => {
      const remote = vi.spyOn(ProductClient.prototype, 'ownWorkspace');
      const r = await open({
        config,
        state: signedIn(accountA),
        profiles: [...ownCopies.profiles, account(accountA, previousOrigin, old)]
      });
      const { end } = exporting(r);
      await elsewhere(r, second);
      await end();
      const answer = deferred<never>();
      remote.mockReset().mockReturnValue(answer.promise);
      const adopting = r.component.adoptPreviousWorkspace(old);
      await settle();
      await elsewhere(r, third);
      expect(now(r)).toEqual({ ...waiting, selected: third });
      answer.resolve({ id: taskId, owner_id: accountA } as never);
      await adopting;
      await settle();
      expect(now(r)).toEqual({ ...waiting, selected: third });
      expect(r.component.authMessage()).toContain('对不上');
    });
  });

  it.each(['导出途中', '导出结束以后'])('%s别的窗口换走又换回来，中间令牌续过期：不用换了，也不再等', async when => {
    const r = await open(ownCopies);
    const { end } = exporting(r);
    ready(r);
    await elsewhere(r, second);
    if (when === '导出结束以后') await end();
    await r.publish(signedIn(accountA));
    expect(now(r)).toMatchObject({ current: local, waiting: true });
    await elsewhere(r, local);
    if (when === '导出途中') await end();
    expect(now(r)).toEqual({ current: local, selected: local, hidden: false, waiting: false });
    expect([r.component.mediaPaused(), r.component.canGenerate()]).toEqual([false, true]);
    expect(r.openStore).toHaveBeenCalledOnce();
  });

  it('独立部署，用的不是账号默认的那一份：别的窗口换走又换回来，还用这一份，不再等', async () => {
    const r = await open({
      config: selfHosted,
      state: signedIn(accountA),
      profiles: [unsynced(accountA, origin, local), unsynced(accountA, origin, second)]
    });
    await r.component.selectWorkspace(local);
    await settle();
    expect(now(r)).toMatchObject({ current: local, waiting: false });
    const { end } = exporting(r);
    await elsewhere(r, second);
    await r.publish(signedIn(accountA));
    await end();
    await elsewhere(r, local);
    expect(now(r)).toEqual({ current: local, selected: local, hidden: false, waiting: false });
  });

  it('目录里选着的是另一个账号的副本，自己打不开：没有要换的，不留着点了没用的提示', async () => {
    const r = await open({
      state: signedIn(accountA),
      profiles: [unsynced(accountA, origin, local), unsynced(accountB, origin, second)]
    });
    const { end } = exporting(r);
    ready(r);
    await r.publish(signedOut);
    await r.publish(signedIn(accountB));
    await elsewhere(r, second);
    await r.publish(signedOut);
    await r.publish(signedIn(accountA));
    expect(now(r)).toEqual({ current: local, selected: second, hidden: false, waiting: false });
    await end();
    expect(now(r)).toEqual({ current: local, selected: second, hidden: false, waiting: false });
    expect([r.component.mediaPaused(), r.component.canGenerate()]).toEqual([false, true]);
  });

  it('登录的账号另有一份，等着换：没做完的任务说留在现在这一份，不说核对完就取', async () => {
    const r = await open({
      state: signedOut,
      profiles: [unbound(local), unsynced(accountA, origin, second)],
      prepare: memory => waitingTask(memory, accountA)
    });
    const { end } = exporting(r);
    await r.publish(signedIn(accountA));
    await end();
    expect(r.component.accountNotice()).toBe('等着换本机工作区，先不取回这个任务的结果。任务留在现在这一份里。');
  });

  it('等着换的时候说清先做什么，核对时不这么说', async () => {
    const r = await open(ownCopies);
    const { end } = exporting(r);
    expect(r.component.switchReason()).toBe('');
    await elsewhere(r, second);
    expect(r.component.switchReason()).toMatch(/正在导出视频.*结束或取消以后.*「现在换过去」/);
    await end();
    expect(r.component.switchReason()).toMatch(/^请先点页面最上面的「现在换过去」/);
    await switchNow(r);
    expect(r.component.switchReason()).toBe('');
    r.component.workspaceChecking.set(true);
    expect([r.component.mediaPaused(), r.component.switchReason()]).toEqual([true, '']);
  });

  it('刚登录还没换时自己选了一份：账号接着核对完，不再等', async () => {
    const r = await open({
      state: signedOut,
      profiles: [unbound(local), unsynced(accountA, origin, second), unsynced(accountA, origin, third)]
    });
    const { end } = exporting(r);
    await r.publish(signedIn(accountA));
    await end();
    await r.component.selectWorkspace(second);
    await settle();
    expect(now(r)).toEqual({ current: second, selected: second, hidden: false, waiting: false });
    expect(r.component.relayAccount()).toBe(accountA);
  });

  it('点「现在换过去」时还有别的操作在跑，或者工程存不进去：说明原因，提示留着，处理完再点就换', async () => {
    const r = await open(ownCopies);
    const { film, end } = exporting(r);
    await elsewhere(r, second);
    r.component.sending.set(true);
    await end();
    await switchNow(r);
    expect(now(r)).toEqual({ current: local, selected: second, hidden: false, waiting: true });
    expect(r.component.toast()).toBe('当前操作尚未完成，请稍后切换。');
    r.component.sending.set(false);
    film.checkpoint.mockRejectedValueOnce(new Error('工程「甲」还没有保存'));
    await switchNow(r);
    expect(now(r)).toEqual({ current: local, selected: second, hidden: false, waiting: true });
    expect(r.component.toast()).toBe('工程「甲」还没有保存');
    await switchNow(r);
    expect(now(r)).toEqual({ current: second, selected: second, hidden: false, waiting: false });
  });

  it('点「现在换过去」时账号还没通过验证：说明原因，验证好了再点', async () => {
    const r = await open({ state: signedOut, profiles: [unbound(local), unsynced(accountA, origin, second)] });
    const { end } = exporting(r);
    await r.publish(signedIn(accountA));
    await end();
    await r.publish(offline);
    await switchNow(r);
    expect(now(r)).toMatchObject({ current: local, waiting: true });
    expect(r.component.toast()).toBe('账号还没有通过验证，验证以后再换。');
    await r.publish(signedIn(accountA));
    expect(now(r)).toMatchObject({ current: local, waiting: true });
    await switchNow(r);
    expect(now(r)).toMatchObject({ current: second, waiting: false });
  });

  it('另一个窗口导入了备份：导出途中不刷新这个页面，导完点了才刷新', async () => {
    const r = await open({ state: signedOut });
    const { film, end } = exporting(r);
    const other = '10000000-0000-4000-8000-000000000077';
    // jsdom 不能刷新，用它的报错来数
    const reload = vi.fn();
    const { virtualConsole } = Reflect.get(globalThis, 'jsdom') as { virtualConsole: EventEmitter };
    const listeners = virtualConsole.listeners('jsdomError') as ((error: Error) => void)[];
    virtualConsole.removeAllListeners('jsdomError');
    virtualConsole.on('jsdomError', reload);
    onTestFinished(() => {
      virtualConsole.removeAllListeners('jsdomError');
      for (const listener of listeners) virtualConsole.on('jsdomError', listener);
    });
    r.metadata.rootOf = async (id?: string) => (id === other ? other : local);
    localStorage.setItem(profileKey, other);
    r.component.onWorkspaceChanged(new StorageEvent('storage', { key: profileKey, newValue: other }));
    await settle();
    expect([reload.mock.calls.length, now(r).waiting, r.component.storageMessage()]).toEqual([0, true, '']);
    await end();
    // 那边又换了一次，也不替用户刷新
    r.component.onWorkspaceChanged(new StorageEvent('storage', { key: profileKey, newValue: other }));
    await settle();
    expect(film.checkpoint).not.toHaveBeenCalled();
    expect([reload.mock.calls.length, now(r).waiting]).toEqual([0, true]);
    // 那边换了回来就不用等了，再换过去还是要等
    await elsewhere(r, local);
    expect(now(r).waiting).toBe(false);
    const again = exporting(r);
    localStorage.setItem(profileKey, other);
    r.component.onWorkspaceChanged(new StorageEvent('storage', { key: profileKey, newValue: other }));
    await settle();
    await again.end();
    expect([reload.mock.calls.length, now(r).waiting]).toEqual([0, true]);
    await switchNow(r);
    expect(again.film.checkpoint).toHaveBeenCalled();
    expect([reload.mock.calls.length, now(r).waiting]).toEqual([1, false]);
    expect(r.component.toast()).not.toContain('尚未完成');
  });

  it('旧平台的副本：导出途中不问要不要接入，点了「现在换过去」再问', async () => {
    const r = await open({
      state: signedOut,
      profiles: [unbound(local), unsynced(accountA, previousOrigin, second)],
      config: { ...deployment, previousDataOrigin: previousOrigin }
    });
    vi.spyOn(document, 'hasFocus').mockReturnValue(true);
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true);
    const { end } = exporting(r);
    await r.publish(signedIn(accountA));
    await end();
    expect(confirm).not.toHaveBeenCalled();
    expect(now(r)).toEqual({ current: local, selected: local, hidden: false, waiting: true });
    await switchNow(r);
    expect(confirm).toHaveBeenCalledOnce();
    expect(now(r)).toEqual({ current: second, selected: second, hidden: false, waiting: false });
  });

  it.each([
    ['登录的是别人，马上换', accountB, { current: second, hidden: false, waiting: false }],
    ['是同一个人，等他点', accountA, { current: local, hidden: false, waiting: true }]
  ])('被拦下时导出刚好结束：%s', async (_name, account, expected) => {
    const r = await open({
      state: signedIn(accountA),
      profiles: [unsynced(accountA, origin, local), unsynced(account, origin, second)]
    });
    const { film, busy } = exporting(r);
    film.requireIdle = () => {
      if (!busy()) return;
      busy.set(false);
      throw new FilmExportRunning();
    };
    film.leave.mockImplementation(async () => film.requireIdle());
    if (account === accountB) await r.publish(signedIn(accountB));
    else await elsewhere(r, second);
    await settle();
    expect(now(r)).toMatchObject(expected);
  });

  it('启用同步要另开一份副本：说的是正在导出，不叫人重新验证账号；结束以后可以启用', async () => {
    const remote = { id: remoteId, owner_id: accountA, request_id: taskId };
    vi.spyOn(ProductClient.prototype, 'ownWorkspace').mockResolvedValue(remote);
    const r = await open({ state: signedIn(accountA), profiles: [unsynced(accountA, origin, local)] });
    const { end } = exporting(r);
    const product = (r.component as unknown as { product: ProductWorkspaceController }).product;
    await product.requestEnable();
    expect(r.component.sync()).toMatchObject({ confirmation: { newCopy: true } });
    await product.confirmEnable();
    expect(r.component.sync()).toMatchObject({ status: 'failed', message: new FilmExportRunning().message });
    expect(now(r)).toEqual({ current: local, selected: local, hidden: false, waiting: false });
    await end();
    await product.requestEnable();
    await product.confirmEnable();
    expect(now(r).current).not.toBe(local);
  });
});

describe('员工和普通用户在同一个浏览器里换着登录', () => {
  const tokenOf = (role: string) => ['{"alg":"ES256"}', JSON.stringify({ role }), 'c2ln'].map(btoa).join('.');
  const staff = { id: accountA, token: tokenOf('authenticated'), copy: local, balance: 7 };
  const customer = { id: accountB, token: tokenOf('platform_customer'), copy: second, balance: 3 };
  type Person = typeof staff;

  /** 登录核对和接口请求都是真的，只有账号服务、平台和接口的回答是假的；`signIn` 换掉本机存着的会话再核对。 */
  async function signedInAs(first: Person) {
    let current = first;
    const expires = Math.floor(Date.now() / 1000) + 3600;
    const port = {
      getSession: async () => ({
        data: { session: { access_token: current.token, expires_at: expires, user: { id: current.id } } },
        error: null
      }),
      getUser: async () => ({ data: { user: { id: current.id } }, error: null }),
      stopAutoRefresh: async () => undefined
    } as unknown as SupabaseAuthPort;
    const sent: { url: string; token: string | null }[] = [];
    vi.mocked(fetch).mockImplementation(async (input, init) => {
      const url = String(input);
      const token = new Headers(init?.headers).get('authorization')?.replace('Bearer ', '') ?? null;
      sent.push({ url, token });
      if (url.endsWith('platform_get_tenant_context'))
        return token === staff.token ? Response.json({ tenant_id: local }) : new Response('{}', { status: 403 });
      if (url.includes('/rest/v1/rpc/')) return Response.json(true);
      const person = [staff, customer].find(item => item.token === token);
      if (url.includes('/api/credits') && person)
        return Response.json({
          account: { balance: person.balance, reserved: 0, available: person.balance },
          entries: []
        });
      throw new Error('测试禁止真实网络');
    });
    const copies = [staff, customer].map(({ id, copy }) => unsynced(id, origin, copy));
    const r = await open({ port, profiles: first === staff ? copies : copies.reverse() });
    const signIn = async (person: Person) => {
      current = person;
      await r.component.restoreAuth();
      await vi.waitFor(() => expect(r.component.creditAccount()?.available).toBe(person.balance));
      await vi.waitFor(() => expect(r.component.currentProfileId()).toBe(person.copy));
      await vi.waitFor(() => expect(r.component.workspaceChecking()).toBe(false));
    };
    await signIn(first);
    return { ...r, sent, signIn };
  }

  it.each<[string, Person, Person]>([
    ['员工换成普通用户', staff, customer],
    ['普通用户换成员工', customer, staff]
  ])('%s：各用各的本机副本和积分，不留上一个人的文字，也不拿他的令牌发请求', async (_name, first, next) => {
    const r = await signedInAs(first);
    expect(r.component.authUser()?.id).toBe(first.id);
    r.component.onPromptChanged(plainPrompt('上一个人写的提示词'));
    r.component.mediaText.set('上一个人写的配音稿');
    r.component.quickText.set('上一个人写的首页文字');
    r.sent.length = 0;

    await r.signIn(next);
    expect(r.component.authUser()?.id).toBe(next.id);
    expect(r.component.promptState()).toEqual(plainPrompt(''));
    expect([r.component.mediaText(), r.component.quickText()]).toEqual(['', '']);
    expect(new Set(r.sent.map(request => request.token))).toEqual(new Set([next.token]));
    // 写进了他自己那一份，换回来还在
    expect(r.memory.store.saveStudioDraft.mock.calls.at(-1)?.[0]).toMatchObject(plainPrompt('上一个人写的提示词'));
    expect(r.other.store.saveStudioDraft).not.toHaveBeenCalled();
    expect(
      r
        .registry()
        .profiles.map(({ id, account }) => [id, account?.userId])
        .sort()
    ).toEqual([
      [local, staff.id],
      [second, customer.id]
    ]);
  });

  it('普通用户登录以后能用积分提交生图', async () => {
    const r = await signedInAs(customer);
    r.component.models.set([{ id: 'standard', name: '平台生图', credits: 3, protocol: 'openai' }]);
    r.component.modelId.set('standard');
    r.component.editorReady.set(true);
    r.component.modelBusy.set(false);
    r.component.onPromptChanged(plainPrompt('测试图片'));
    await r.component.generate();
    await vi.waitFor(() => expect(run).toHaveBeenCalledOnce());
    expect(r.component.error()).toBe('');
    expect(r.openStore).toHaveBeenLastCalledWith(second);
  });
});

describe('没有权限时断开实时连接', () => {
  const pixel = Uint8Array.from(
    atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jV1kAAAAASUVORK5CYII='),
    char => char.charCodeAt(0)
  );
  const denied = () => new Response('{}', { status: 403 });
  const unreachable = (): Response => {
    throw new Error('测试禁止真实网络');
  };
  /** 存储服务的行级权限不通过时，HTTP 是 400，真正的状态写在正文里。 */
  const storageDenied = () => Response.json({ statusCode: '403', code: 'AccessDenied' }, { status: 400 });

  /** 同步已经开着的页面。登录核对是真的，只有账号服务、平台、Media 接口、存储和同步副本是假的。 */
  async function syncing(config: object = deployment) {
    const platform: { allowed: boolean; answer: (url: string) => Response } = { allowed: true, answer: unreachable };
    const session = {
      access_token: 'token-a',
      expires_at: Math.floor(Date.now() / 1000) + 3600,
      user: { id: accountA }
    };
    const getUser = vi.fn(async (): Promise<unknown> => ({ data: { user: session.user }, error: null }));
    const port = {
      getSession: async () => ({ data: { session }, error: null }),
      getUser,
      stopAutoRefresh: async () => undefined
    } as unknown as SupabaseAuthPort;
    vi.mocked(fetch).mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.endsWith('platform_get_tenant_context')) return Response.json({ tenant_id: local });
      if (url.endsWith('platform_has_shared_app_permission')) return Response.json(platform.allowed);
      if (url.endsWith('media_sso_member_authorized')) return Response.json(true);
      if (init?.method === 'POST' && url.endsWith('/media_file_records'))
        return Response.json([{ ...JSON.parse(String(init.body)), id: remoteId, revision: 1, baseRevision: 0 }]);
      return platform.answer(url);
    });
    const result: ProductSyncResult = { records: [], conflicts: [], pending: 0 };
    const close = vi.fn(async () => undefined);
    const accountCapabilities = vi.fn<ProductSyncStore['accountCapabilities']>(async () => ({ data: {}, error: null }));
    const connect = vi.spyOn(ProductSyncStore, 'open').mockImplementation(
      async () =>
        ({
          records: async () => [],
          conflicts: async () => [],
          capture: async () => 0,
          synchronize: async () => result,
          accountCapabilities,
          close
        }) as unknown as ProductSyncStore
    );
    const r = await open({ port, config, profiles: [account(accountA, origin, local)] });
    await vi.waitFor(() => expect(r.component.authStatus()).toBe('signed-in'));
    await r.component.synchronize();
    await vi.waitFor(() => expect(r.component.sync().status).toBe('synced'));
    expect(connect).toHaveBeenCalledOnce();
    return { ...r, platform, close, connect, session, getUser, accountCapabilities };
  }
  type Syncing = Awaited<ReturnType<typeof syncing>>;

  /** 恢复权限以后窗口重新获得焦点。 */
  async function regain(r: Syncing) {
    // 还没取完的任务会接着取，平台说已经过期，取完才轮到同步
    const answer = (url: string) => (url.includes('/api/relay/') ? new Response('{}', { status: 404 }) : unreachable());
    Object.assign(r.platform, { allowed: true, answer });
    r.component.recheckAuth();
    await vi.waitFor(() => expect(r.connect).toHaveBeenCalledTimes(2));
    await vi.waitFor(() => expect(r.component.sync().status).toBe('synced'));
    expect(r.close).toHaveBeenCalledOnce();
  }

  it.each<[string, (r: Syncing) => Promise<unknown>]>([
    [
      '续期以后重新核对',
      r => {
        r.session.access_token = 'token-next';
        return r.component.restoreAuth();
      }
    ],
    ['同步以外的请求取授权', r => r.component.adminApi.authorization().catch(() => undefined)]
  ])('%s时被拒：关掉同步副本，恢复以后重新打开', async (_name, request) => {
    const r = await syncing();
    r.platform.allowed = false;
    await request(r);
    expect(r.close).toHaveBeenCalledOnce();
    expect(r.component.authMessage()).toBe(noAccess);
    await regain(r);
  });

  const renew = (r: Syncing) => (r.session.access_token = 'token-next');
  const failing = (r: Syncing, status?: number) =>
    r.getUser.mockResolvedValue({ data: { user: null }, error: { status } });
  it.each<[string, (r: Syncing) => void]>([
    ['切回页面时账号服务答 503', r => failing(r, 503)],
    ['切回页面时断网', r => failing(r)],
    ['切回页面时平台答 503', () => vi.mocked(fetch).mockResolvedValue(new Response(null, { status: 503 }))],
    ['续期以后账号服务答 503', r => (renew(r), failing(r, 503))],
    ['续期以后断网', r => (renew(r), failing(r))]
  ])('%s：没核对成不算被拒，连接和登录都留着', async (_name, fail) => {
    const r = await syncing();
    fail(r);
    await r.component.restoreAuth();
    await settle();
    expect(r.close).not.toHaveBeenCalled();
    expect(r.component.authStatus()).toBe('signed-in');
    expect(r.component.sync().status).toBe('synced');
  });

  it('页面一直没有请求：每分钟问一次同步服务，账号不能用就断开，恢复以后重新打开', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const r = await syncing();
    r.platform.allowed = false;
    r.accountCapabilities.mockRejectedValueOnce(new MediaAccessRefused('账号已失去同步权限，本机副本保留。'));
    await vi.advanceTimersByTimeAsync(60_000);
    await vi.waitFor(() => expect(r.component.authMessage()).toBe(noAccess));
    await regain(r);
  });

  describe('已经取到授权，请求途中被拒', () => {
    const digest = 'a'.repeat(64);
    const work = { jobId: taskId, sha256: digest, bytes: 10, width: 1, height: 1, mimeType: 'image/png' } as never;
    async function upload(r: Syncing) {
      const sha256 = Buffer.from(await crypto.subtle.digest('SHA-256', pixel)).toString('hex');
      Object.assign(r.memory.store, {
        imageInfo: async () => ({ sha256, bytes: pixel.byteLength }),
        backupImage: async () => ({ blob: { arrayBuffer: async () => pixel.slice().buffer } })
      });
      r.component.imageSyncEnabled.set(true);
      const save = Reflect.get(r.component, 'syncSavedImage') as (saved: object) => Promise<void>;
      await save.call(r.component, { ...task, status: 'completed' });
    }
    function enableImages(r: Syncing) {
      r.component.imageSyncChoice.set('future');
      r.component.imageSyncSelection.set({ items: [], eligibleCount: 0 } as never);
      return r.component.enableImageSync();
    }
    function generate(r: Syncing) {
      ready(r);
      run.mockRestore();
      return r.component.generate();
    }
    /** 刷新页面以后读到本机记着的平台任务。 */
    async function reload(r: Syncing, change: object = {}) {
      run.mockRestore();
      remove.mockRestore();
      waitingTask(r.memory, accountA, change);
      const read = Reflect.get(r.component, 'readTasks') as () => Promise<void>;
      await read.call(r.component);
    }
    /** 只有任务服务拒绝：取完以后刷新积分的请求也会被拒，分不清是谁发现的。 */
    const relay = (url: string) => (url.includes('/api/relay/') ? denied() : unreachable());
    /** 上传前的检查都通过，写原图字节时才被存储服务拒绝。 */
    const storage = (url: string) => {
      if (url.includes('/storage/')) return storageDenied();
      return Response.json(url.endsWith('media_image_upload_allowed') ? true : []);
    };
    const requests: [string, (r: Syncing) => Promise<unknown>, (url: string) => Response][] = [
      ['图片队列上传', upload, storage],
      ['取回原图', r => r.component.restoreRemoteWork(work), denied],
      ['删除远端原图', r => r.component.prepareImageDelete(taskId, '测试图片', digest), denied],
      ['读积分', r => r.component.refreshCredits(), denied],
      ['检查同步服务', r => r.component.enableSync(), denied],
      ['检查图片同步服务', enableImages, denied],
      ['提交生图任务', generate, denied],
      ['刷新后续接生图任务', reload, relay],
      ['清理已经存好的生图任务', r => reload(r, { status: 'completed', saved: true }), relay]
    ];

    it.each(requests)('%s：账号不能用了就关掉同步副本，恢复以后重新打开', async (_name, request, answer) => {
      const r = await syncing();
      r.platform.answer = url => {
        r.platform.allowed = false;
        return answer(url);
      };
      await request(r);
      await vi.waitFor(() => expect(r.close).toHaveBeenCalledOnce());
      expect(r.component.authMessage()).toBe(noAccess);
      await regain(r);
    });

    it.each(requests)('%s：只是这一项不能用，再核对一次账号，连接留着', async (_name, request, answer) => {
      const r = await syncing();
      r.platform.answer = answer;
      await request(r);
      await vi.waitFor(() => expect(r.accountCapabilities).toHaveBeenCalled());
      await settle();
      expect(r.close).not.toHaveBeenCalled();
      expect(r.component.authStatus()).toBe('signed-in');
    });

    it('独立部署没有平台可问：由同步服务说账号停用了，同样断开', async () => {
      const r = await syncing({ url: origin, anonKey: 'sb_publishable_fixture' });
      const stopped = '账号已失去同步权限，本机副本保留。';
      r.platform.answer = denied;
      r.accountCapabilities.mockRejectedValue(new MediaAccessRefused(stopped));
      await r.component.refreshCredits();
      await vi.waitFor(() => expect(r.close).toHaveBeenCalledOnce());
      expect(r.component.sync()).toMatchObject({ status: 'failed', message: stopped });
      expect(r.connect).toHaveBeenCalledOnce();
      await r.component.synchronize();
      expect(r.connect).toHaveBeenCalledTimes(2);
      expect(r.component.sync().status).toBe('synced');
    });
  });
});
