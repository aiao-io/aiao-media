import { MediaAccessRefused } from '@aiao-media/api-contracts';
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import type { ProductConflict, ProductRecord, ProductSyncResult } from '../local-data/product-sync-store';
import { WorkspaceRegistry, type WorkspaceRegistryPort } from '../local-data/workspace-registry';
import type { ProductClient } from './product-client';
import { ProductWorkspaceController, type ProductReplica, type ProductWorkspacePort } from './product-workspace';
import type { ProductAuthorization } from './supabase-auth';
import { WorkspaceSession } from './workspace-session';

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const account = { projectOrigin: 'http://127.0.0.1:54321', userId: id(1) };
const access: ProductAuthorization = {
  config: { url: account.projectOrigin, anonKey: 'fixture-public' },
  userId: account.userId,
  session: {
    access_token: 'fixture-token',
    refresh_token: 'fixture-refresh',
    token_type: 'bearer',
    expires_in: 3600,
    user: {
      id: account.userId,
      aud: 'authenticated',
      app_metadata: {},
      user_metadata: {},
      created_at: '2026-10-24T00:00:00Z'
    }
  }
};
async function rig(active = true) {
  let stored: { payload: string; revision: number } | null = null,
    next = 10;
  const persistence: WorkspaceRegistryPort = {
    read: async () => stored,
    write: async payload => {
      stored = { payload, revision: (stored?.revision ?? 0) + 1 };
    },
    exclusive: async action => action()
  };
  const registry = new WorkspaceRegistry(id(3), persistence, () => id(++next));
  if (active) {
    const intent = await registry.prepareBinding(account);
    await registry.activateBinding(account, intent.requestId, id(4));
  }
  let state = await registry.read();
  const result: ProductSyncResult = { records: [], conflicts: [], pending: 0 };
  const replica = {
    records: vi.fn<ProductReplica['records']>(async () => []),
    conflicts: vi.fn<ProductReplica['conflicts']>(async () => []),
    capture: vi.fn(async () => 0),
    synchronize: vi.fn(async (apply?: Parameters<ProductReplica['synchronize']>[0]) => {
      if (apply) await apply(result);
      return result;
    }),
    resolve: vi.fn(async () => result),
    enqueueReports: vi.fn(async () => undefined),
    deleteDraft: vi.fn(async () => undefined),
    removeWork: vi.fn<ProductReplica['removeWork']>(async () => undefined),
    accountCapabilities: vi.fn<ProductReplica['accountCapabilities']>(async () => ({ data: {}, error: null })),
    close: vi.fn(async () => undefined)
  };
  const api = {
    authorization: vi.fn(async () => access),
    ownWorkspace: vi.fn<ProductClient['ownWorkspace']>(async () =>
      active ? { id: id(4), owner_id: account.userId } : null
    ),
    ensureWorkspace: vi.fn(async (_access: ProductAuthorization, requestId: string) => ({
      id: id(4),
      owner_id: account.userId,
      request_id: requestId,
      created: true
    }))
  };
  const port = {
    profile: () => state.profiles.find(profile => profile.id === state.selectedId)!,
    registry: (nextState: typeof state) => {
      state = nextState;
    },
    ready: vi.fn(async () => undefined),
    checkpoint: vi.fn(async () => undefined),
    busy: vi.fn(() => false),
    snapshot: vi.fn<ProductWorkspacePort['snapshot']>(async () => ({
      entries: [],
      versions: { draft: null, providers: null }
    })),
    counts: vi.fn(async () => ({ drafts: 1, providers: 0, works: 0 })),
    project: vi.fn(async () => undefined),
    reports: vi.fn(async () => [])
  };
  const session = new WorkspaceSession(id(3), registry, {
    checkpoint: port.checkpoint,
    pause: () => controller?.pause(),
    open: async profileId => ({ id: profileId }),
    activate: () => undefined,
    discard: async () => undefined,
    selected: port.registry
  });
  const factory = vi.fn(async () => replica);
  const controller: ProductWorkspaceController = new ProductWorkspaceController(registry, session, api, port, factory);
  return { controller, registry, api, port, factory, replica, result };
}
afterEach(() => vi.useRealTimers());
describe('没有权限时断开实时连接', () => {
  type Rig = Awaited<ReturnType<typeof rig>>;
  const refused = () => new MediaAccessRefused('账号已停用或没有此应用权限，请联系平台管理员。');

  it.each<[string, (r: Rig) => unknown]>([
    ['取授权', r => r.api.authorization.mockRejectedValueOnce(refused())],
    ['同步', r => r.replica.synchronize.mockRejectedValueOnce(refused())]
  ])('%s被拒：关掉副本、说明原因，恢复以后重新打开', async (_name, revoke) => {
    const r = await rig();
    await r.controller.resume();
    revoke(r);
    await r.controller.synchronize();
    expect(r.replica.close).toHaveBeenCalledOnce();
    expect(r.controller.state).toMatchObject({
      status: 'failed',
      busy: false,
      message: '账号已停用或没有此应用权限，请联系平台管理员。'
    });
    await r.controller.synchronize();
    expect(r.factory).toHaveBeenCalledTimes(2);
    expect(r.controller.state.status).toBe('synced');
  });

  it('图库移除已经存在本机、同步时被拒，同样断开，不说成等联网', async () => {
    const r = await rig();
    await r.controller.resume();
    r.replica.synchronize.mockRejectedValueOnce(refused());
    expect(await r.controller.removeWork(id(50))).toBe(true);
    expect(r.replica.removeWork).toHaveBeenCalledWith(id(50));
    expect(r.replica.close).toHaveBeenCalledOnce();
    expect(r.controller.state).toMatchObject({ status: 'failed', busy: false, message: refused().message });
  });

  it('别的请求被拒以后再问一次：账号不能用就断开，恢复以后重新打开', async () => {
    const r = await rig();
    await r.controller.resume();
    r.replica.accountCapabilities.mockRejectedValueOnce(refused());
    await r.controller.checkAccount();
    expect(r.replica.close).toHaveBeenCalledOnce();
    expect(r.controller.state).toMatchObject({ status: 'failed', busy: false, message: refused().message });
    await r.controller.checkAccount();
    expect(r.replica.accountCapabilities).toHaveBeenCalledOnce();
    await r.controller.synchronize();
    expect(r.factory).toHaveBeenCalledTimes(2);
    expect(r.controller.state.status).toBe('synced');
  });

  it.each<[string, (r: Rig) => unknown]>([
    ['账号还能用', () => undefined],
    ['没问成', r => r.replica.accountCapabilities.mockRejectedValueOnce(new Error('同步已暂停。'))]
  ])('别的请求被拒以后再问一次：%s，连接和状态都不动', async (_name, answer) => {
    const r = await rig();
    await r.controller.resume();
    answer(r);
    await r.controller.checkAccount();
    expect(r.replica.close).not.toHaveBeenCalled();
    expect(r.controller.state).toMatchObject({ status: 'synced', message: '' });
  });

  describe('页面一直没有别的请求', () => {
    const minute = 60_000;
    let visible: MockInstance<() => DocumentVisibilityState>;
    beforeEach(() => {
      visible = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
      vi.useFakeTimers();
    });
    afterEach(() => vi.restoreAllMocks());

    it('每分钟问一次账号，不能用就断开，再取一次授权让页面知道；断开以后不再问', async () => {
      const r = await rig();
      await r.controller.resume();
      await vi.advanceTimersByTimeAsync(minute - 1);
      expect(r.replica.accountCapabilities).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(r.replica.accountCapabilities).toHaveBeenCalledOnce();
      expect(r.api.authorization).toHaveBeenCalledOnce();
      expect(r.controller.state.status).toBe('synced');

      r.replica.accountCapabilities.mockRejectedValueOnce(refused());
      await vi.advanceTimersByTimeAsync(minute);
      expect(r.replica.close).toHaveBeenCalledOnce();
      expect(r.controller.state).toMatchObject({ status: 'failed', busy: false, message: refused().message });
      expect(r.api.authorization).toHaveBeenCalledTimes(2);

      await vi.advanceTimersByTimeAsync(minute * 5);
      expect(r.replica.accountCapabilities).toHaveBeenCalledTimes(2);
    });

    it('没问成时连接留着，下一分钟再问', async () => {
      const r = await rig();
      await r.controller.resume();
      r.replica.accountCapabilities.mockRejectedValueOnce(new TypeError('Failed to fetch'));
      await vi.advanceTimersByTimeAsync(minute * 2);
      expect(r.replica.accountCapabilities).toHaveBeenCalledTimes(2);
      expect(r.replica.close).not.toHaveBeenCalled();
      expect(r.controller.state.status).toBe('synced');
    });

    it('页面在后台、停了同步、关了页面都不问', async () => {
      const r = await rig();
      await vi.advanceTimersByTimeAsync(minute);
      await r.controller.resume();
      visible.mockReturnValue('hidden');
      await vi.advanceTimersByTimeAsync(minute);
      visible.mockReturnValue('visible');
      r.controller.pause();
      await vi.advanceTimersByTimeAsync(minute);
      await r.controller.resume();
      r.controller.close();
      await vi.advanceTimersByTimeAsync(minute);
      expect(r.replica.accountCapabilities).not.toHaveBeenCalled();
    });
  });

  it('断网、服务出错时连接留着', async () => {
    const r = await rig();
    await r.controller.resume();
    r.replica.synchronize.mockRejectedValueOnce(new Error('同步推送失败，本机改动保留。'));
    await r.controller.synchronize();
    expect(r.replica.close).not.toHaveBeenCalled();
    expect(r.controller.state.status).toBe('failed');
  });

  it('处理冲突时被拒，同样断开', async () => {
    const r = await rig();
    await r.controller.resume();
    const local: ProductRecord = {
      id: id(20),
      sourceId: 'main',
      workspaceId: id(4),
      kind: 'draft',
      payload: {} as ProductRecord['payload'],
      revision: 1,
      deleted: false
    };
    r.result.conflicts = [{ id: id(21), recordId: id(20), local, remote: null, latestRemote: null, reason: '' }];
    await r.controller.synchronize();
    r.replica.resolve.mockRejectedValueOnce(refused());
    await r.controller.resolveConflict(id(21), 'remote');
    expect(r.replica.close).toHaveBeenCalledOnce();
    expect(r.controller.state.status).toBe('failed');
  });
});
describe('explicit workspace sync activation', () => {
  it('never opens replication or creates remote workspaces before confirmation, and cancellation has no binding side effects', async () => {
    const r = await rig(false);
    await r.controller.requestEnable();
    expect(r.controller.state.confirmation?.counts.drafts).toBe(1);
    expect(r.factory).not.toHaveBeenCalled();
    expect(r.api.ensureWorkspace).not.toHaveBeenCalled();
    r.controller.cancelEnable();
    expect((await r.registry.read()).profiles[0].binding).toBeNull();
  });
  it('leaves a durable pending intent if the first synchronization fails', async () => {
    const r = await rig(false);
    r.replica.synchronize.mockRejectedValueOnce(new Error('offline'));
    await r.controller.requestEnable();
    await r.controller.confirmEnable();
    expect((await r.registry.read()).profiles[0].binding?.state).toBe('pending');
    expect(r.controller.state.status).toBe('failed');
  });
  it('换副本时本机输入存不进去：说明没启用成，不当作什么都没发生', async () => {
    const r = await rig(false);
    await r.controller.requestEnable();
    r.port.checkpoint.mockRejectedValueOnce(new Error('当前输入尚未保存，请先处理草稿冲突或重试保存。'));
    await r.controller.confirmEnable();
    expect(r.controller.state).toMatchObject({ status: 'failed', busy: false });
    expect(r.controller.state.message).toContain('同步操作未确认');
    expect(r.api.ensureWorkspace).not.toHaveBeenCalled();
  });
  it('换副本失败时同步已经又被暂停过，不改后来的状态', async () => {
    const r = await rig(false);
    await r.controller.requestEnable();
    r.port.checkpoint.mockImplementationOnce(async () => {
      r.controller.pause();
      throw new Error('disk full');
    });
    await r.controller.confirmEnable();
    expect(r.controller.state).toMatchObject({ status: 'local', message: '' });
  });
  it('身份暂停后丢弃迟到的首次绑定预览，不创建远端工作区', async () => {
    const r = await rig(false);
    let release!: () => void;
    r.api.ownWorkspace.mockImplementationOnce(
      () =>
        new Promise(resolve => {
          release = () => resolve(null);
        })
    );
    const preview = r.controller.requestEnable();
    await vi.waitFor(() => expect(r.api.ownWorkspace).toHaveBeenCalledOnce());
    r.controller.pause();
    release();
    await preview;
    expect(r.controller.state.confirmation).toBeNull();
    await r.controller.confirmEnable();
    expect(r.api.ensureWorkspace).not.toHaveBeenCalled();
  });
  it('discards a late replica open after pausing the account', async () => {
    const r = await rig();
    let release!: (replica: typeof r.replica) => void;
    r.factory.mockImplementationOnce(
      () =>
        new Promise(resolve => {
          release = resolve;
        })
    );
    const opening = r.controller.resume();
    await vi.waitFor(() => expect(r.factory).toHaveBeenCalledOnce());
    r.controller.pause();
    release(r.replica);
    await opening;
    expect(r.replica.close).toHaveBeenCalled();
    expect(r.port.project).not.toHaveBeenCalled();
  });
  it('does not apply a late synchronization reply to a paused workspace', async () => {
    const r = await rig();
    let release!: () => void;
    const gate = new Promise<void>(resolve => {
      release = resolve;
    });
    r.replica.synchronize.mockImplementationOnce(async apply => {
      await gate;
      if (apply) await apply(r.result);
      return r.result;
    });
    const syncing = r.controller.resume();
    await vi.waitFor(() => expect(r.replica.synchronize).toHaveBeenCalledOnce());
    r.controller.pause();
    release();
    await syncing;
    expect(r.port.project).not.toHaveBeenCalled();
    expect(r.controller.state.status).toBe('paused');
  });
  it('requires a new confirmation when the displayed upload counts changed', async () => {
    const r = await rig(false);
    await r.controller.requestEnable();
    r.port.counts.mockResolvedValueOnce({ drafts: 2, providers: 0, works: 0 });
    await r.controller.confirmEnable();
    expect(r.api.ensureWorkspace).not.toHaveBeenCalled();
    expect(r.controller.state.confirmation?.counts.drafts).toBe(2);
  });
  it('重新扫描先确认本机输入和账号，再将恢复选项交给原生副本', async () => {
    const r = await rig();
    await r.controller.resume();
    r.replica.synchronize.mockClear();
    r.port.checkpoint.mockClear();
    await r.controller.synchronize({ rescan: true });
    expect(r.port.checkpoint).toHaveBeenCalledOnce();
    expect(r.replica.synchronize).toHaveBeenCalledWith(expect.any(Function), { rescan: true });
    expect(r.controller.state.status).toBe('synced');
  });
  it('重新扫描在授权失败时暂停，保留副本且不进入恢复同步', async () => {
    const r = await rig();
    await r.controller.resume();
    r.replica.synchronize.mockClear();
    r.api.authorization.mockRejectedValueOnce(new Error('revoked'));
    await r.controller.synchronize({ rescan: true });
    expect(r.replica.synchronize).not.toHaveBeenCalled();
    expect(r.replica.close).not.toHaveBeenCalled();
    expect(r.controller.state.status).toBe('failed');
  });
  it.each([
    { ...access, userId: id(2) },
    { ...access, config: { ...access.config, url: 'https://other-project.example.test' } }
  ])('重新扫描拒绝与当前副本不匹配的账号或项目', async authorization => {
    const r = await rig();
    await r.controller.resume();
    r.replica.synchronize.mockClear();
    r.api.authorization.mockResolvedValueOnce(authorization);
    await r.controller.synchronize({ rescan: true });
    expect(r.replica.synchronize).not.toHaveBeenCalled();
    expect(r.port.checkpoint).toHaveBeenCalledOnce();
    expect(r.controller.state.status).toBe('failed');
  });
});

const draftRecord: ProductRecord = {
  id: id(20),
  sourceId: 'main',
  workspaceId: id(4),
  kind: 'draft',
  revision: 1,
  deleted: false,
  payload: { version: 1, state: { document: { type: 'doc', content: [] }, fields: [], values: {} } }
};
const conflict: ProductConflict = {
  id: id(21),
  recordId: draftRecord.id,
  local: draftRecord,
  remote: { ...draftRecord, revision: 2 },
  latestRemote: null,
  reason: 'revision'
};

describe('sync confirmation and failure boundaries', () => {
  it('activates the binding only after the first confirmed round and retains its operation ID', async () => {
    const r = await rig(false);
    await r.controller.requestEnable();
    await r.controller.confirmEnable();
    const profile = (await r.registry.read()).profiles.find(profile => profile.binding);
    expect(profile?.binding).toMatchObject({ initialized: true, state: 'active', remoteWorkspaceId: id(4) });
    expect(r.api.ensureWorkspace).toHaveBeenCalledWith(access, profile?.binding?.requestId);
    expect(r.replica.capture).toHaveBeenCalledTimes(1);
    expect(r.controller.state.status).toBe('synced');
    expect(r.controller.state.confirmation).toBeNull();
    r.controller.close();
  });

  it('joins an existing remote workspace without uploading the unconfirmed local copy', async () => {
    const r = await rig(false);
    r.api.ownWorkspace.mockResolvedValue({ id: id(4), owner_id: account.userId, request_id: id(99) });
    await r.controller.requestEnable();
    expect(r.controller.state.confirmation?.existing).toBe(true);
    await r.controller.confirmEnable();
    expect(r.replica.capture).not.toHaveBeenCalled();
    expect(r.replica.synchronize).toHaveBeenCalledTimes(1);
    expect(r.controller.state.status).toBe('synced');
    r.controller.close();
  });

  it.each([
    ['写了草稿', '断网以后写的', true],
    ['草稿还是空的', '  ', false]
  ])('加入别处建的工作区失败以后%s，重试时先拉取再核对本机内容', async (_name, text, captured) => {
    const r = await rig(false);
    r.api.ownWorkspace.mockResolvedValue({ id: id(4), owner_id: account.userId, request_id: id(99) });
    r.replica.synchronize.mockRejectedValueOnce(new Error('offline'));
    await r.controller.requestEnable();
    expect(r.controller.state.confirmation).toMatchObject({ existing: true, newCopy: true });
    await r.controller.confirmEnable();
    const { selectedId } = await r.registry.read();
    const state = {
      document: { type: 'doc' as const, content: [{ type: 'paragraph' as const, content: [{ type: 'text', text }] }] },
      fields: [],
      values: {}
    };
    const draft = { kind: 'draft' as const, sourceId: 'main', payload: { version: 1 as const, state } };
    r.port.snapshot.mockResolvedValue({ entries: [draft as never], versions: { draft: 1, providers: null } });
    r.replica.synchronize.mockClear();
    await r.controller.requestEnable();
    // 接着用同一份，这一轮就会上传里面的内容，不能还说会另开一份
    expect(r.controller.state.confirmation).toMatchObject({ existing: true, newCopy: false });
    await r.controller.confirmEnable();
    expect((await r.registry.read()).selectedId).toBe(selectedId);
    expect(r.controller.state.status).toBe('synced');
    // 第一次只拉取，不写进本机；采集时和远端不同的草稿才会记成冲突，不会被直接盖掉
    expect(r.replica.synchronize.mock.calls.map(([apply]) => typeof apply)).toEqual(
      captured ? ['undefined', 'function'] : ['function']
    );
    expect(r.replica.capture.mock.calls).toEqual(captured ? [[[draft]]] : []);
    if (!captured) return;
    const [pulled, applied] = r.replica.synchronize.mock.invocationCallOrder;
    const [collected] = r.replica.capture.mock.invocationCallOrder;
    expect([pulled < collected, collected < applied]).toEqual([true, true]);
  });

  it('加入别处建的工作区，刚开好副本就断网：重试时接着用这一份，不说会另开', async () => {
    const r = await rig(false);
    r.api.ownWorkspace.mockResolvedValue({ id: id(4), owner_id: account.userId, request_id: id(99) });
    r.api.ensureWorkspace.mockRejectedValueOnce(new Error('offline'));
    await r.controller.requestEnable();
    expect(r.controller.state.confirmation).toMatchObject({ existing: true, newCopy: true });
    await r.controller.confirmEnable();
    const { selectedId, profiles } = await r.registry.read();
    await r.controller.requestEnable();
    expect(r.controller.state.confirmation).toMatchObject({ existing: true, newCopy: false });
    await r.controller.confirmEnable();
    const after = await r.registry.read();
    expect([after.selectedId, after.profiles.length]).toEqual([selectedId, profiles.length]);
    expect(r.controller.state.status).toBe('synced');
  });

  it('加入到一半停下后接着写：不在后台采集，先不给选冲突；重试做完才算启用', async () => {
    vi.useFakeTimers();
    const r = await rig(false);
    r.api.ownWorkspace.mockResolvedValue({ id: id(4), owner_id: account.userId, request_id: id(99) });
    r.port.project.mockRejectedValueOnce(new Error('同步期间本机草稿已变化'));
    await r.controller.requestEnable();
    await r.controller.confirmEnable();
    expect(r.controller.state.status).toBe('failed');
    r.controller.captureSoon();
    await vi.advanceTimersByTimeAsync(10000);
    expect(r.replica.capture).not.toHaveBeenCalled();
    expect(r.controller.state.conflicts).toEqual([]);
    await r.controller.requestEnable();
    await r.controller.confirmEnable();
    const { profiles, selectedId } = await r.registry.read();
    expect(profiles.find(profile => profile.id === selectedId)?.binding?.initialized).toBe(true);
    r.controller.captureSoon();
    await vi.advanceTimersByTimeAsync(10000);
    expect(r.replica.capture).toHaveBeenCalled();
  });
  it('does not enable synchronization while an input or file operation is active', async () => {
    const r = await rig(false);
    await r.controller.requestEnable();
    r.port.busy.mockReturnValue(true);
    await r.controller.confirmEnable();
    await r.controller.resume();
    expect(r.api.ensureWorkspace).not.toHaveBeenCalled();
    expect(r.factory).not.toHaveBeenCalled();
    r.controller.close();
  });

  it('drops confirmation that arrives after the user cancels the request', async () => {
    const r = await rig(false);
    let release!: () => void;
    r.port.counts.mockImplementationOnce(
      () =>
        new Promise(resolve => {
          release = () => resolve({ drafts: 1, providers: 0, works: 0 });
        })
    );
    const enabling = r.controller.requestEnable();
    await vi.waitFor(() => expect(r.port.counts).toHaveBeenCalled());
    r.controller.cancelEnable();
    release();
    await enabling;
    await r.controller.confirmEnable();
    expect(r.api.ensureWorkspace).not.toHaveBeenCalled();
    expect(r.controller.state.confirmation).toBeNull();
    r.controller.close();
  });

  it('retains a local workspace and reports a failed verification without opening replication', async () => {
    const r = await rig(false);
    r.api.authorization.mockRejectedValue(new Error('revoked'));
    await r.controller.requestEnable();
    expect(r.controller.state.status).toBe('failed');
    expect(r.factory).not.toHaveBeenCalled();
    r.controller.close();
  });

  it('marks an idle unbound copy local and an initialized copy paused', async () => {
    const local = await rig(false);
    local.controller.selection();
    expect(local.controller.state.status).toBe('local');
    const bound = await rig();
    bound.controller.selection();
    expect(bound.controller.state.status).toBe('paused');
    local.controller.close();
    bound.controller.close();
  });
});

describe('local changes, deletion and conflict handling', () => {
  it('coalesces capture requests and marks unsent changes pending without a network round', async () => {
    const r = await rig();
    await r.controller.resume();
    vi.useFakeTimers();
    r.replica.capture.mockClear().mockResolvedValue(1);
    r.replica.synchronize.mockClear();
    r.controller.captureSoon();
    r.controller.captureSoon();
    await vi.advanceTimersByTimeAsync(350);
    expect(r.replica.capture).toHaveBeenCalledTimes(1);
    expect(r.replica.synchronize).not.toHaveBeenCalled();
    expect(r.controller.state.status).toBe('pending');
    r.controller.close();
  });

  it('cancels scheduled capture after account pause and refuses capture for a busy copy', async () => {
    const r = await rig();
    await r.controller.resume();
    vi.useFakeTimers();
    r.replica.capture.mockClear();
    r.controller.captureSoon();
    r.controller.pause();
    await vi.advanceTimersByTimeAsync(350);
    expect(r.replica.capture).not.toHaveBeenCalled();
    expect(r.replica.close).toHaveBeenCalledTimes(1);
    r.controller.close();
  });

  it('忙的时候改了草稿：空闲后补采，状态变成待同步', async () => {
    const r = await rig();
    await r.controller.resume();
    vi.useFakeTimers();
    r.replica.capture.mockClear().mockResolvedValue(1);
    r.port.busy.mockReturnValue(true);
    r.controller.captureSoon();
    await vi.advanceTimersByTimeAsync(5000);
    expect(r.replica.capture).not.toHaveBeenCalled();
    expect(r.controller.state.status).toBe('synced');
    r.port.busy.mockReturnValue(false);
    await vi.advanceTimersByTimeAsync(350);
    expect(r.replica.capture).toHaveBeenCalledOnce();
    expect(r.controller.state.status).toBe('pending');
    // 补上以后不再重复
    await vi.advanceTimersByTimeAsync(5000);
    expect(r.replica.capture).toHaveBeenCalledOnce();
    r.controller.close();
  });

  it('读草稿的时候移除了图片：这次采集作废，移除完再采一次', async () => {
    const r = await rig();
    await r.controller.resume();
    vi.useFakeTimers();
    r.replica.capture.mockClear().mockResolvedValue(1);
    const snapshot = await r.port.snapshot([]);
    let read!: () => void;
    r.port.snapshot.mockReturnValueOnce(new Promise(resolve => (read = () => resolve(snapshot))));
    r.controller.captureSoon();
    await vi.advanceTimersByTimeAsync(350);
    r.api.authorization.mockRejectedValueOnce(new Error('offline'));
    await r.controller.removeWork(id(50));
    r.replica.capture.mockClear();
    read();
    await vi.advanceTimersByTimeAsync(0);
    expect(r.replica.capture).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(350);
    expect(r.replica.capture).toHaveBeenCalledOnce();
    r.controller.close();
  });

  it.each([900, 2500])('读一次要 %i 毫秒，读的时候又改了草稿：由后一次采集，采完不再重读', async duration => {
    const r = await rig();
    await r.controller.resume();
    vi.useFakeTimers();
    r.replica.capture.mockClear().mockResolvedValue(1);
    const snapshot = await r.port.snapshot([]);
    r.port.snapshot.mockClear();
    r.port.snapshot.mockImplementation(() => new Promise(resolve => setTimeout(() => resolve(snapshot), duration)));
    r.controller.captureSoon();
    await vi.advanceTimersByTimeAsync(450);
    r.controller.captureSoon();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(r.replica.capture).toHaveBeenCalledOnce();
    expect(r.controller.state.status).toBe('pending');
    expect(r.port.snapshot).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
    r.controller.close();
  });

  it('等着补采的时候断开或关掉，不再采集', async () => {
    const r = await rig();
    await r.controller.resume();
    vi.useFakeTimers();
    r.replica.capture.mockClear();
    r.port.busy.mockReturnValue(true);
    r.controller.captureSoon();
    await vi.advanceTimersByTimeAsync(1000);
    r.controller.pause();
    r.port.busy.mockReturnValue(false);
    await vi.advanceTimersByTimeAsync(5000);
    expect(r.replica.capture).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
    r.controller.close();
  });

  it('reports capture failures while preserving the active replica', async () => {
    const r = await rig();
    await r.controller.resume();
    vi.useFakeTimers();
    r.replica.capture.mockRejectedValue(new Error('local write failed'));
    r.controller.captureSoon();
    await vi.advanceTimersByTimeAsync(350);
    expect(r.controller.state.status).toBe('failed');
    expect(r.replica.close).not.toHaveBeenCalled();
    r.controller.close();
  });

  it('uploads task reports only after binding and explicit reporting', async () => {
    const r = await rig();
    await r.controller.reportTasks();
    expect(r.port.reports).not.toHaveBeenCalled();
    await r.controller.resume();
    await r.controller.reportTasks();
    expect(r.port.reports).toHaveBeenCalledWith(id(4));
    expect(r.replica.enqueueReports).toHaveBeenCalledWith([]);
    r.port.reports.mockRejectedValue(new Error('journal failed'));
    await r.controller.reportTasks();
    expect(r.controller.state.status).toBe('failed');
    r.controller.close();
  });

  it('图库移除先保存并投影本机删标，离线失败保留待确认意图，不假报远端已删除', async () => {
    const r = await rig();
    await r.controller.resume();
    r.port.project.mockClear();
    r.api.authorization.mockRejectedValueOnce(new Error('offline'));
    expect(await r.controller.removeWork(id(50))).toBe(true);
    expect(r.replica.removeWork).toHaveBeenCalledWith(id(50));
    expect(r.port.project).toHaveBeenCalledOnce();
    expect(r.controller.state).toMatchObject({ status: 'pending', busy: false });
    expect(r.controller.state.message).toContain('远端尚未确认');
    r.controller.close();
  });
  it('同步返回仍有待传修订时，图库移除保持未确认提示', async () => {
    const r = await rig();
    await r.controller.resume();
    r.result.pending = 1;
    expect(await r.controller.removeWork(id(50))).toBe(true);
    expect(r.controller.state.status).toBe('pending');
    expect(r.controller.state.message).toContain('远端尚未确认');
    r.controller.close();
  });
  it('未绑定、输入未保存和待处理冲突不能静默移除图库记录', async () => {
    const r = await rig();
    expect(await r.controller.removeWork(id(50))).toBe(false);
    await r.controller.resume();
    r.port.checkpoint.mockRejectedValueOnce(new Error('unsaved'));
    expect(await r.controller.removeWork(id(50))).toBe(false);
    expect(r.replica.removeWork).not.toHaveBeenCalled();
    r.replica.removeWork.mockRejectedValueOnce(new Error('pending conflict'));
    expect(await r.controller.removeWork(id(50))).toBe(false);
    expect(r.controller.state.status).toBe('failed');
    r.controller.close();
  });
  it('checkpoints the local draft before sending a deletion marker and never deletes before binding', async () => {
    const r = await rig();
    await r.controller.deleteDraft();
    expect(r.replica.deleteDraft).not.toHaveBeenCalled();
    await r.controller.resume();
    r.port.checkpoint.mockClear();
    await r.controller.deleteDraft();
    expect(r.port.checkpoint).toHaveBeenCalled();
    expect(r.replica.deleteDraft).toHaveBeenCalledTimes(1);
    r.port.checkpoint.mockRejectedValue(new Error('unsaved input'));
    await r.controller.deleteDraft();
    expect(r.replica.deleteDraft).toHaveBeenCalledTimes(1);
    expect(r.controller.state.status).toBe('failed');
    r.controller.close();
  });

  it.each(['local', 'remote'] as const)('resolves a retained conflict using the explicit %s choice', async choice => {
    const r = await rig();
    r.result.conflicts.push(conflict);
    await r.controller.resume();
    expect(r.controller.state.status).toBe('conflict');
    expect(r.port.project).toHaveBeenCalledWith([], new Set([draftRecord.id]), expect.any(Object), undefined);
    await r.controller.resolveConflict(conflict.id, choice);
    expect(r.replica.resolve).toHaveBeenCalledWith(
      conflict.id,
      choice,
      choice === 'local' ? { payload: draftRecord.payload, deleted: true } : undefined,
      expect.any(Function)
    );
    r.controller.close();
  });

  it('uses the current local payload when a conflict is explicitly resolved locally', async () => {
    const r = await rig();
    r.result.conflicts.push(conflict);
    await r.controller.resume();
    r.port.snapshot.mockResolvedValue({
      entries: [{ kind: 'draft', sourceId: 'main', payload: draftRecord.payload }],
      versions: { draft: null, providers: null }
    });
    await r.controller.resolveConflict(conflict.id, 'local');
    expect(r.replica.resolve).toHaveBeenCalledWith(
      conflict.id,
      'local',
      { payload: draftRecord.payload, deleted: false },
      expect.any(Function)
    );
    r.controller.close();
  });

  it('preserves both conflict copies after a failed resolution', async () => {
    const r = await rig();
    r.result.conflicts.push(conflict);
    r.replica.conflicts.mockResolvedValue([conflict]);
    await r.controller.resume();
    r.replica.resolve.mockRejectedValue(new Error('remote revision changed'));
    await r.controller.resolveConflict(conflict.id, 'remote');
    expect(r.controller.state.conflicts).toEqual([conflict]);
    expect(r.controller.state.status).toBe('conflict');
    expect(r.controller.state.message).toContain('双方版本保留');
    expect(r.controller.state.busy).toBe(false);
    r.controller.close();
  });

  it('distinguishes pending uploads and a confirmed remote draft deletion', async () => {
    const r = await rig();
    r.result.pending = 2;
    r.result.records.push({ ...draftRecord, deleted: true });
    await r.controller.resume();
    expect(r.controller.state.status).toBe('pending');
    expect(r.controller.state.pending).toBe(2);
    expect(r.controller.state.draftDeleted).toBe(true);
    r.controller.close();
  });

  it('ignores unknown conflict IDs and all mutations after closing the controller', async () => {
    const r = await rig();
    await r.controller.resume();
    await r.controller.resolveConflict('unknown', 'remote');
    expect(r.replica.resolve).not.toHaveBeenCalled();
    r.controller.close();
    r.replica.synchronize.mockClear();
    await r.controller.synchronize();
    expect(r.replica.synchronize).not.toHaveBeenCalled();
  });
});

describe('远端工作区是别处建的', () => {
  const next = { ...account, projectOrigin: 'https://identity.example.test' };
  const other = { ...next, userId: id(2) };
  /** 远端已经有 `workspace`，不是这台设备建的。 */
  function elsewhere(r: Awaited<ReturnType<typeof rig>>, workspace = id(5), requestId = id(6)) {
    const remote = { id: workspace, owner_id: next.userId, request_id: requestId, created: false };
    r.api.authorization.mockResolvedValue({ ...access, config: { ...access.config, url: next.projectOrigin } });
    r.api.ownWorkspace.mockResolvedValue(remote);
    r.api.ensureWorkspace.mockResolvedValue(remote);
  }
  const enable = async (r: Awaited<ReturnType<typeof rig>>) => {
    r.port.registry(await r.registry.read());
    await r.controller.requestEnable();
    await r.controller.confirmEnable();
  };

  it.each(['接入时首次同步只做到一半的旧副本', '登录时自动建的副本'])(
    '%s：另开一份，原来那份仍归原账号',
    async kind => {
      const r = await rig(false);
      let copy = id(3);
      if (kind === '登录时自动建的副本') {
        await r.registry.prepareBinding(other);
        copy = (await r.registry.selectAccount(next)).selectedId;
        await r.registry.prepareBinding(next);
      } else {
        await r.registry.prepareBinding(account);
        await r.registry.adoptLocalCopy(copy, account, next);
      }
      elsewhere(r);
      await enable(r);
      const state = await r.registry.read();
      expect(state.selectedId).not.toBe(copy);
      expect(state.profiles.find(item => item.id === copy)).toMatchObject({ account: next, binding: null });
      // 切回去看旧作品再退出，换个人登录打开的不是它
      await r.registry.selectProfile(copy, state.generation);
      const after = await r.registry.selectAccount({ ...other, userId: id(8) });
      expect(after.selectedId).not.toBe(copy);
    }
  );

  /** 旧平台上首次同步做到一半：已经记下远端工作区 id(4)，同步库里有它的行。 */
  async function halfway(mode: 'create' | 'join') {
    const r = await rig(false);
    let copy = id(3);
    if (mode === 'join') {
      await r.registry.prepareBinding(account, true);
      copy = (await r.registry.read()).selectedId;
    }
    const { requestId } =
      (await r.registry.read()).profiles.find(item => item.id === copy)!.binding ??
      (await r.registry.prepareBinding(account));
    await r.registry.recordRemote(account, requestId, id(4));
    await r.registry.adoptLocalCopy(copy, account, next);
    return { r, copy };
  }

  it('新平台没有原来的工作区：换一个同步库，不读旧工作区的行；恢复同步时还是这一个', async () => {
    const { r, copy } = await halfway('create');
    r.api.authorization.mockResolvedValue({ ...access, config: { ...access.config, url: next.projectOrigin } });
    r.api.ensureWorkspace.mockImplementation(async (_access, requestId) => ({
      id: id(5),
      owner_id: next.userId,
      request_id: requestId,
      created: true
    }));
    await enable(r);
    const replica = `${copy}-${id(5).slice(0, 8)}`;
    expect(r.factory.mock.calls.map(call => (call as unknown[]).slice(0, 2))).toEqual([[replica, id(5)]]);
    r.controller.pause();
    await r.controller.resume();
    expect(r.factory.mock.calls.map(call => (call as unknown[])[0])).toEqual([replica, replica]);
  });

  it('同步库只记第一个工作区：默认的库里始终是它的行', async () => {
    const { r } = await halfway('create');
    const remembered = async () =>
      (await r.registry.read()).profiles.find(item => item.id === id(3))?.replicaWorkspaceId;
    expect(await remembered()).toBe(id(4));
    const { requestId } = await r.registry.prepareBinding(next);
    await r.registry.recordRemote(next, requestId, id(5));
    await r.registry.adoptLocalCopy(id(3), next, account);
    expect(await remembered()).toBe(id(4));
    const back = await r.registry.prepareBinding(account);
    await r.registry.recordRemote(account, back.requestId, id(4));
    await r.registry.prepareBinding(account, true);
    expect(await remembered()).toBe(id(4));
  });

  it('原来的工作区搬过来了：接着用同一份和同一个同步库', async () => {
    const { r, copy } = await halfway('create');
    const { requestId } = (await r.registry.read()).profiles[0].binding!;
    elsewhere(r, id(4), requestId);
    await enable(r);
    expect(r.factory.mock.calls.map(call => (call as unknown[]).slice(0, 2))).toEqual([[copy, id(4)]]);
    expect((await r.registry.read()).selectedId).toBe(copy);
  });

  it.each([
    ['还是那个工作区', id(4)],
    ['换了一个工作区', id(5)]
  ])('加入到一半的副本接入以后，%s：另开一份，远端草稿不会盖掉它，重试也不再开', async (_name, workspace) => {
    const { r, copy } = await halfway('join');
    elsewhere(r, workspace);
    const projected: string[] = [];
    r.port.project.mockImplementation(async () => void projected.push(r.port.profile().id));
    r.replica.synchronize.mockRejectedValueOnce(new Error('offline'));
    await enable(r);
    const { selectedId, profiles } = await r.registry.read();
    expect(selectedId).not.toBe(copy);
    await enable(r);
    expect(await r.registry.read()).toMatchObject({ selectedId, profiles: { length: profiles.length } });
    expect(r.controller.state.status).toBe('synced');
    expect(projected).toEqual([selectedId]);
    expect(profiles.find(item => item.id === copy)).toMatchObject({ account: next, binding: null });
  });
});
