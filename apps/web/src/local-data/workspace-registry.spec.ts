import { describe, expect, it } from 'vitest';
import { WorkspaceRegistry, type WorkspaceRegistryPort } from './workspace-registry';

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const a = { projectOrigin: 'http://127.0.0.1:54321', userId: id(1) };
const b = { ...a, userId: id(2) };
function rig() {
  let stored: { payload: string; revision: number } | null = null;
  let next = 10;
  const port: WorkspaceRegistryPort = {
    read: async () => structuredClone(stored),
    write: async (payload, revision) => {
      if ((stored?.revision ?? null) !== revision) throw new Error('conflict');
      stored = { payload, revision: (revision ?? 0) + 1 };
    },
    exclusive: async operation => operation()
  };
  return {
    registry: new WorkspaceRegistry(id(3), port, () => id(++next)),
    persisted: () => stored?.payload ?? '',
    replace: (state: object) => (stored = { payload: JSON.stringify(state), revision: (stored?.revision ?? 0) + 1 })
  };
}
describe('local workspace account registry', () => {
  it('keeps an anonymous workspace unchanged when signing in before explicit confirmation', async () => {
    const r = rig();
    const selected = await r.registry.selectAccount(a);
    expect(selected.selectedId).toBe(id(3));
    expect(selected.profiles[0].account).toBeNull();
    expect(selected.profiles[0].binding).toBeNull();
  });
  it('persists an idempotent pending intent and requires the exact receipt to activate it', async () => {
    const r = rig();
    const first = await r.registry.prepareBinding(a);
    expect(await r.registry.prepareBinding(a)).toEqual(first);
    await expect(r.registry.activateBinding(a, id(99), id(4))).rejects.toThrow();
    await r.registry.activateBinding(a, first.requestId, id(4));
    const profile = (await r.registry.read()).profiles[0];
    expect(profile.binding).toMatchObject({ state: 'active', remoteWorkspaceId: id(4) });
    expect(profile.account).toEqual(a);
  });
  it('keeps A on disk during logout and gives B an independent profile, then restores A', async () => {
    const r = rig();
    const intent = await r.registry.prepareBinding(a);
    await r.registry.activateBinding(a, intent.requestId, id(4));
    expect((await r.registry.selectAccount(null)).selectedId).toBe(id(3));
    const selectedB = await r.registry.selectAccount(b);
    expect(selectedB.selectedId).not.toBe(id(3));
    expect(selectedB.profiles.find(profile => profile.id === selectedB.selectedId)?.account).toEqual(b);
    const selectedA = await r.registry.selectAccount(a);
    expect(selectedA.selectedId).toBe(id(3));
    expect(selectedA.profiles.find(profile => profile.id === id(3))?.binding?.state).toBe('paused');
    expect(selectedA.profiles).toHaveLength(2);
  });
  it('isolates identical user IDs from different projects', async () => {
    const r = rig();
    const intent = await r.registry.prepareBinding(a);
    await r.registry.activateBinding(a, intent.requestId, id(4));
    const other = await r.registry.selectAccount({ ...a, projectOrigin: 'http://127.0.0.1:54325' });
    expect(other.selectedId).not.toBe(id(3));
  });
  it('does not attach a stale A receipt to B after switching', async () => {
    const r = rig();
    const intent = await r.registry.prepareBinding(a);
    await r.registry.selectAccount(b);
    await expect(r.registry.activateBinding(a, intent.requestId, id(4))).rejects.toThrow();
    expect((await r.registry.read()).profiles.some(profile => profile.binding?.state === 'active')).toBe(false);
  });
  it('refuses corrupt registry data without overwriting it', async () => {
    let writes = 0;
    const registry = new WorkspaceRegistry(id(3), {
      read: async () => ({ payload: '{broken', revision: 1 }),
      write: async () => {
        writes++;
      },
      exclusive: async operation => operation()
    });
    await expect(registry.selectAccount(a)).rejects.toThrow();
    expect(writes).toBe(0);
  });
  it('persists only declared identity fields', async () => {
    const r = rig();
    await r.registry.prepareBinding({
      ...a,
      access_token: 'do-not-persist',
      email: 'private@example.test'
    } as typeof a);
    expect(r.persisted()).not.toContain('do-not-persist');
    expect(r.persisted()).not.toContain('private@example.test');
  });
});

it('拒绝缺失模式或初始化状态的绑定，不重写注册表', async () => {
  const base = rig();
  await base.registry.prepareBinding(a);
  const state = JSON.parse(base.persisted());
  for (const field of ['mode', 'initialized']) {
    const invalid = structuredClone(state);
    delete invalid.profiles[0].binding[field];
    const registry = new WorkspaceRegistry(id(3), {
      read: async () => ({ payload: JSON.stringify(invalid), revision: 1 }),
      write: async () => {
        throw new Error('不应重写');
      },
      exclusive: async operation => operation()
    });
    await expect(registry.read()).rejects.toThrow('绑定记录无效');
  }
});

it('拒绝损坏的空值身份或绑定，避免将旧副本当成未绑定数据重新分配', async () => {
  const baseline = await rig().registry.read();
  for (const patch of [
    { account: false },
    { account: 0 },
    { account: undefined },
    { binding: false },
    { binding: 0 },
    { binding: undefined }
  ]) {
    const state = structuredClone(baseline);
    Object.assign(state.profiles[0], patch);
    let writes = 0;
    const registry = new WorkspaceRegistry(id(3), {
      read: async () => ({ payload: JSON.stringify(state), revision: 1 }),
      write: async () => {
        writes++;
      },
      exclusive: async operation => operation()
    });
    await expect(registry.selectAccount(b)).rejects.toThrow();
    expect(writes).toBe(0);
  }
});

it('只有经过用户确认的同 UUID、同远端工作区迁移才能接管原本机副本', async () => {
  const r = rig();
  const intent = await r.registry.prepareBinding(a);
  await r.registry.activateBinding(a, intent.requestId, id(4));
  const target = { ...a, projectOrigin: 'https://identity.example.test' };
  const before = r.persisted();
  await expect(r.registry.adoptAccount(id(3), a, target, id(5))).rejects.toThrow();
  await expect(r.registry.adoptAccount(id(3), a, { ...target, userId: b.userId }, id(4))).rejects.toThrow();
  expect(r.persisted()).toBe(before);
  const selected = await r.registry.adoptAccount(id(3), a, target, id(4));
  expect(selected.selectedId).toBe(id(3));
  expect(selected.profiles).toHaveLength(1);
  expect(selected.profiles[0]).toMatchObject({
    account: target,
    binding: { remoteWorkspaceId: id(4), initialized: true, state: 'paused' }
  });
});

describe('接入没同步过的旧副本', () => {
  const target = { ...a, projectOrigin: 'https://identity.example.test' };

  it.each(['没启用过同步', '首次同步只做了一半'])('%s：只换归属，等用户重新启用同步', async state => {
    const r = rig();
    if (state === '没启用过同步') {
      await r.registry.prepareBinding(b);
      await r.registry.selectAccount(a);
    } else {
      const intent = await r.registry.prepareBinding(a);
      await r.registry.recordRemote(a, intent.requestId, id(4));
    }
    const old = (await r.registry.read()).selectedId;
    const before = r.persisted();
    await expect(r.registry.adoptLocalCopy(old, a, { ...target, userId: b.userId })).rejects.toThrow();
    await expect(r.registry.adoptLocalCopy(old, b, target)).rejects.toThrow();
    await expect(r.registry.adoptLocalCopy(old, a, a)).rejects.toThrow();
    await expect(r.registry.adoptLocalCopy(id(99), a, target)).rejects.toThrow();
    expect(r.persisted()).toBe(before);
    const adopted = await r.registry.adoptLocalCopy(old, a, target);
    expect(adopted.selectedId).toBe(old);
    const profile = adopted.profiles.find(item => item.id === old);
    if (state === '没启用过同步') return expect(profile).toEqual({ id: old, account: target, binding: null });
    // 远端工作区就是它建的：留着当时的请求标识，再启用同步时接着用这一份，不会另开一份空的
    const { requestId } = profile!.binding!;
    expect(profile).toMatchObject({
      account: target,
      binding: { mode: 'create', state: 'paused', initialized: false, remoteWorkspaceId: null }
    });
    expect((await r.registry.prepareBinding(target)).requestId).toBe(requestId);
    await r.registry.recordRemote(target, requestId, id(4));
    expect((await r.registry.read()).profiles).toHaveLength(1);
  });

  it('接入的旧副本还没有真的同步，不妨碍再接入同步过的那一份', async () => {
    const r = rig();
    const synced = await r.registry.prepareBinding(a);
    await r.registry.activateBinding(a, synced.requestId, id(4));
    const state = JSON.parse(r.persisted());
    state.profiles.push({
      id: id(8),
      account: a,
      binding: {
        ...state.profiles[0].binding,
        requestId: id(9),
        remoteWorkspaceId: null,
        initialized: false,
        state: 'pending'
      }
    });
    r.replace(state);
    await r.registry.adoptLocalCopy(id(8), a, target);
    const adopted = await r.registry.adoptAccount(id(3), a, target, id(4));
    expect(adopted.selectedId).toBe(id(3));
    expect(adopted.profiles.find(profile => profile.id === id(8))?.binding).toBeNull();
    expect((await r.registry.selectAccount(target)).selectedId).toBe(id(3));
  });

  it('自己的空副本启用同步没做完，又接入了加入到一半的旧副本：中间换过人，回来打开的是接入的那份', async () => {
    const r = rig();
    await r.registry.prepareBinding(target);
    const state = JSON.parse(r.persisted());
    const half = { ...state.profiles[0].binding, requestId: id(9), mode: 'join' };
    state.profiles.push({ id: id(8), account: a, binding: half });
    r.replace(state);
    await r.registry.adoptLocalCopy(id(8), a, target);
    await r.registry.selectAccount(b);
    expect((await r.registry.selectAccount(target)).selectedId).toBe(id(8));
  });

  it('首次同步做到一半的没有换掉在同步的那份：重新登录打开的还是在同步的', async () => {
    const r = rig();
    const synced = await r.registry.prepareBinding(target);
    await r.registry.activateBinding(target, synced.requestId, id(4));
    const state = JSON.parse(r.persisted());
    const { binding } = state.profiles[0];
    const half = { ...binding, requestId: id(9), remoteWorkspaceId: null, initialized: false, state: 'pending' };
    state.profiles.push({ id: id(8), account: a, binding: half });
    r.replace(state);
    await r.registry.adoptLocalCopy(id(8), a, target);
    expect((await r.registry.selectAccount(target)).selectedId).toBe(id(3));
  });

  it('同步库记错工作区时不读，也不重写注册表', async () => {
    const r = rig();
    await r.registry.prepareBinding(a);
    const state = JSON.parse(r.persisted());
    r.replace({ ...state, profiles: [{ ...state.profiles[0], replicaWorkspaceId: '../other' }] });
    const before = r.persisted();
    await expect(r.registry.selectAccount(b)).rejects.toThrow('同步库');
    expect(r.persisted()).toBe(before);
  });

  it('同步过的副本不能这样接入，它要先核对远端', async () => {
    const r = rig();
    const intent = await r.registry.prepareBinding(a);
    await r.registry.activateBinding(a, intent.requestId, id(4));
    await expect(r.registry.adoptLocalCopy(id(3), a, target)).rejects.toThrow();
  });

  it('新账号已经在同步别的副本：那份先停下；都没同步时，下次登录打开的是刚接入的', async () => {
    const r = rig();
    await r.registry.prepareBinding(b);
    const old = (await r.registry.selectAccount(a)).selectedId;
    const fresh = (await r.registry.selectAccount(target)).selectedId;
    await r.registry.adoptLocalCopy(old, a, target);
    expect((await r.registry.selectAccount(target)).selectedId).toBe(old);

    await r.registry.selectProfile(fresh, (await r.registry.read()).generation);
    const second = await r.registry.selectAccount({ ...a, userId: id(7) });
    const bound = await r.registry.prepareBinding({ ...a, userId: id(7) });
    await r.registry.activateBinding({ ...a, userId: id(7) }, bound.requestId, id(5));
    const from = { ...a, projectOrigin: 'http://127.0.0.1:54399', userId: id(7) };
    const state = JSON.parse(r.persisted());
    state.profiles.push({ id: id(8), account: from, binding: null });
    r.replace(state);
    const adopted = await r.registry.adoptLocalCopy(id(8), from, { ...a, userId: id(7) });
    expect(adopted.selectedId).toBe(id(8));
    expect(adopted.profiles.find(profile => profile.id === second.selectedId)?.binding?.state).toBe('paused');
  });
});
