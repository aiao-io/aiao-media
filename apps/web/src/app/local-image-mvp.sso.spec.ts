import { createRelayTaskToken, MediaAccessRefused } from '@aiao-media/api-contracts';
import { TestBed } from '@angular/core/testing';
import { webcrypto } from 'node:crypto';
import { BehaviorSubject, NEVER, Subject } from 'rxjs';
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import { LocalMediaStore } from '../local-data/index';
import {
  WorkspaceRegistry,
  type WorkspaceProfile,
  type WorkspaceRegistryState
} from '../local-data/workspace-registry';
import { WorkspaceRegistryStore } from '../local-data/workspace-registry-store';
import { LocalImageMvp } from './local-image-mvp';
import { ProductClient } from './product-client';
import { ProductWorkspaceController } from './product-workspace';
import { plainPrompt } from './prompts/prompt-state';
import * as relayApi from './relay-task-client';
import { SupabaseAuthClient, type SupabaseAuthState } from './supabase-auth';
import { cacheFixtureCatalog } from './template-catalog.fixture';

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
    preferences: vi.fn(async () => []),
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
const unbound = (id: string): WorkspaceProfile => ({ id, account: null, binding: null });

interface Page {
  state?: SupabaseAuthState;
  profiles?: WorkspaceProfile[];
  config?: object;
  prepare?: (memory: Memory, other: Memory) => void;
}

/** 真的打开一次页面：只有账号服务、本机数据库和网络是假的。 */
async function open({ state = checking, profiles = [unbound(local)], config = deployment, prepare }: Page = {}) {
  vi.stubGlobal('__AIAO_SUPABASE_CONFIG__', config);
  const memory = memoryStore();
  const other = memoryStore();
  prepare?.(memory, other);
  let current = state;
  let listener: (state: SupabaseAuthState) => void = () => undefined;
  const restore = vi.spyOn(SupabaseAuthClient.prototype, 'restore').mockResolvedValue();
  vi.spyOn(SupabaseAuthClient.prototype, 'subscribe').mockImplementation(next => {
    listener = next;
    next(current);
    return () => undefined;
  });
  const authorize = vi.spyOn(SupabaseAuthClient.prototype, 'authorizeProduct').mockImplementation(async () => {
    if (!current.user) throw new MediaAccessRefused('请先验证当前账号。');
    return {
      config: { url: origin, anonKey: 'sb_publishable_fixture' },
      userId: current.user.id,
      session: { access_token: `token-${current.user.id}` }
    } as never;
  });
  let row = {
    payload: JSON.stringify({ version: 1, generation: 0, selectedId: profiles[0].id, profiles }),
    revision: 1
  };
  vi.spyOn(WorkspaceRegistryStore, 'open').mockResolvedValue({
    rootOf: async () => local,
    read: async () => row,
    write: async (_id: string, payload: string) => {
      row = { payload, revision: row.revision + 1 };
    },
    watch: () => new Subject(),
    close: async () => undefined
  } as unknown as WorkspaceRegistryStore);
  vi.spyOn(LocalMediaStore, 'open').mockImplementation(
    async id => (id === profiles[0].id ? memory : other).store as unknown as LocalMediaStore
  );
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
  remove = vi.spyOn(relayApi, 'deleteRelayTask').mockResolvedValue();
});
afterEach(() => {
  TestBed.resetTestingModule();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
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
    await r.publish(signedIn(accountA));
    expect(run).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(60000);
    expect(r.restore).toHaveBeenCalledTimes(2);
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

  it.each([
    ['联合部署', deployment, true],
    ['独立部署', { url: origin, anonKey: 'sb_publishable_fixture' }, false]
  ])('%s提交时记下的账号不进任务和令牌', async (_name, config, recorded) => {
    const result = deferred<Blob>();
    run.mockReturnValue(result.promise);
    const r = await open({ state: signedIn(accountA), config });
    ready(r);
    const generating = r.component.generate();
    await vi.waitFor(() => expect(run).toHaveBeenCalledOnce());
    const [id] = Object.keys(r.memory.read('relay-tasks-v1'));
    expect(r.memory.read('relay-owners-v1')).toEqual(recorded ? { [id]: accountA } : {});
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

  it('另一个账号可以解除本机锁定，但不删服务端的记录', async () => {
    const r = await open({
      state: signedIn(accountB),
      prepare: memory => waitingTask(memory, accountA, { status: 'needs_review' })
    });
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    await r.component.acknowledgeUnknown();
    await settle();
    expect(r.component.uncertain()).toBe(false);
    expect(r.memory.read('tasks-v1')[0]).toMatchObject({ status: 'needs_review', acknowledged: true });
    expect(remove).not.toHaveBeenCalled();
    expect(Object.keys(r.memory.read('relay-tasks-v1'))).toEqual([taskId]);
    expect(r.component.toast()).toContain('另一个账号');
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

describe('联合部署：旧平台的本机副本', () => {
  const config = { ...deployment, previousDataOrigin: previousOrigin };
  const old = () => [account(accountA, previousOrigin, local)];
  let confirm: MockInstance<typeof window.confirm>;
  let remote: MockInstance<ProductClient['ownWorkspace']>;
  beforeEach(() => {
    confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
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
    await r.component.adoptPreviousWorkspace();
    expect(r.component.authMessage()).toContain('已接入旧副本');
    expect(r.component.storageMessage()).toBe('');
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
    expect(r.component.previousWorkspace()).toBe(true);
    await r.component.adoptPreviousWorkspace();
    expect(confirm).toHaveBeenCalledTimes(2);
    expect(r.component.authMessage()).toBe('没有接入，旧副本仍留在这台设备上。');
    expect(r.component.previousWorkspace()).toBe(true);

    remote.mockResolvedValueOnce({ id: second, owner_id: accountA });
    await r.component.adoptPreviousWorkspace();
    expect(confirm).toHaveBeenCalledTimes(2);
    expect(r.component.authMessage()).toBe('旧副本和这个账号现在的远端工作区对不上，没有接入，旧副本没有改动。');

    remote.mockRejectedValueOnce(new Error('offline'));
    await r.component.adoptPreviousWorkspace();
    expect(r.component.authMessage()).toBe('没有完成核对，请稍后重试。');

    r.authorize.mockRejectedValueOnce(new MediaAccessRefused(noAccess));
    await r.component.adoptPreviousWorkspace();
    expect(r.component.authMessage()).toBe(noAccess);
    expect(r.component.adoptingWorkspace()).toBe(false);

    confirm.mockReturnValue(true);
    await r.component.adoptPreviousWorkspace();
    expect(r.component.authMessage()).toBe('已接入旧副本，同步保持暂停，可以手动恢复。');
    expect(r.component.currentProfileId()).toBe(local);
    expect(r.registry().profiles[0]).toMatchObject({ id: local, account: { userId: accountA, projectOrigin: origin } });
    expect(r.component.previousWorkspace()).toBe(false);
    expect(r.component.syncPaused()).toBe(true);
    expect(sync).not.toHaveBeenCalled();
  });

  it('没有旧副本时没有接入入口', async () => {
    const r = await open({ config, state: signedIn(accountA) });
    expect(r.component.previousWorkspace()).toBe(false);
    expect(remote).not.toHaveBeenCalled();
  });
});
