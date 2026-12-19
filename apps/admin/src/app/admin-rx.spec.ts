import { getEntityMetadata, type AiaoRx } from '@aiao/rx';
import type { SupabaseClient } from '@supabase/supabase-js';
import { webcrypto } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as config from './admin-config-database';
import { ADMIN_CONFIG_ENTITIES } from './admin-config-database';
import {
  ADMIN_CONFIG_DB_PREFIX,
  AdminConfigDatabaseHost,
  adminConfigDatabaseName,
  normalizeAdminUserId
} from './admin-rx';

describe('Admin AiaoRx 配置工作区', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  const options = {
    userId: '10000000-0000-4000-8000-000000000001',
    workspaceId: '20000000-0000-4000-8000-000000000001',
    supabase: {} as SupabaseClient
  };
  const locked = new Error('sqlite-wasm execute() failed for SQL "\nCOMMIT;": database is locked');
  const localDatabase = () => ({
    connect: vi.fn().mockResolvedValue(undefined),
    workingTree: { enable: vi.fn().mockResolvedValue(undefined) },
    destroy: vi.fn().mockResolvedValue(undefined)
  });

  it('打开本机库时遇到短暂锁冲突，释放旧连接后只恢复同一工作区一次', async () => {
    vi.stubGlobal('crypto', webcrypto);
    const first = localDatabase();
    first.connect.mockRejectedValueOnce(locked);
    const next = localDatabase();
    const create = vi
      .spyOn(config, 'createAdminConfigDatabase')
      .mockReturnValueOnce(first as unknown as AiaoRx)
      .mockImplementation(() => {
        expect(first.destroy).toHaveBeenCalledTimes(1);
        return next as unknown as AiaoRx;
      });
    const host = new AdminConfigDatabaseHost();
    const opening = host.open(options);
    expect(host.open(options)).toBe(opening);
    await expect(opening).resolves.toBe(next);
    expect(create).toHaveBeenCalledTimes(2);
    expect(create.mock.calls[1]).toEqual(create.mock.calls[0]);
    expect(first.workingTree.enable).not.toHaveBeenCalled();
    expect(next.connect.mock.calls).toEqual([['sqlite-wasm']]);
    expect(next.workingTree.enable).toHaveBeenCalledTimes(1);
    expect(host.require()).toBe(next);
    await host.close();
  });

  it('持续锁定或存储故障时清理连接，明确失败，不循环打开或重放业务请求', async () => {
    vi.stubGlobal('crypto', webcrypto);
    const db = localDatabase();
    db.connect.mockRejectedValue(locked);
    const create = vi.spyOn(config, 'createAdminConfigDatabase').mockReturnValue(db as unknown as AiaoRx);
    const host = new AdminConfigDatabaseHost();
    await expect(host.open(options)).rejects.toThrow('本机配置库正忙');
    expect(create).toHaveBeenCalledTimes(2);
    expect(db.destroy).toHaveBeenCalledTimes(2);
    expect(host.isOpen()).toBe(false);
    db.connect.mockRejectedValue(new Error('disk I/O error'));
    await expect(host.open(options)).rejects.toThrow('disk I/O error');
    expect(create).toHaveBeenCalledTimes(3);
    expect(db.destroy).toHaveBeenCalledTimes(3);
    expect(host.isOpen()).toBe(false);
  });

  it('关闭期间迟到的打开结果不能重新挂载旧账号的本机库', async () => {
    vi.stubGlobal('crypto', webcrypto);
    const db = localDatabase();
    const host = new AdminConfigDatabaseHost();
    vi.spyOn(config, 'createAdminConfigDatabase').mockReturnValue(db as unknown as AiaoRx);
    db.connect.mockImplementationOnce(async () => {
      void host.close();
    });
    await expect(host.open(options)).rejects.toThrow('配置库已关闭');
    expect(db.destroy).toHaveBeenCalledTimes(1);
    expect(db.workingTree.enable).not.toHaveBeenCalled();
    expect(() => host.require()).toThrow('配置库尚未打开');
  });

  it('只注册媒体配置实体与领域投影，不把 AiaoRx 系统实体作为业务同步契约', () => {
    expect(ADMIN_CONFIG_ENTITIES.map(entity => getEntityMetadata(entity).name)).toEqual([
      'MediaPromptTemplate',
      'MediaProviderPolicy',
      'MediaPlatformModel',
      'MediaConfigCommit',
      'MediaConfigCommitChange'
    ]);
  });

  it('每个账号一个本地库，库名只含账号摘要，不含账号本身', async () => {
    vi.stubGlobal('crypto', webcrypto);
    const first = await adminConfigDatabaseName('10000000-0000-4000-8000-000000000001');
    const second = await adminConfigDatabaseName('10000000-0000-4000-8000-000000000002');
    expect(first).toMatch(new RegExp(`^${ADMIN_CONFIG_DB_PREFIX}-[0-9a-f]{12}$`));
    expect(second).not.toBe(first);
    expect(first).not.toContain('10000000');
    expect(await adminConfigDatabaseName('10000000-0000-4000-8000-000000000001')).toBe(first);
  });

  it('拒绝把邮箱、token 或任意文本当成数据库用户上下文', () => {
    expect(normalizeAdminUserId('10000000-0000-4000-8000-000000000001')).toBe('10000000-0000-4000-8000-000000000001');
    expect(() => normalizeAdminUserId('owner@example.test')).toThrow('用户标识');
    expect(() => normalizeAdminUserId('token.secret.value')).toThrow('用户标识');
  });

  it('打开前没有兜底实例；已为一个账号打开时拒绝换成其他账号', async () => {
    const host = new AdminConfigDatabaseHost();
    expect(() => host.require()).toThrow('配置库尚未打开');
    const supabase = {} as SupabaseClient;
    const first = host.open({
      userId: '10000000-0000-4000-8000-000000000001',
      workspaceId: '20000000-0000-4000-8000-000000000001',
      supabase
    });
    await expect(
      host.open({
        userId: '10000000-0000-4000-8000-000000000002',
        workspaceId: '20000000-0000-4000-8000-000000000002',
        supabase
      })
    ).rejects.toThrow('其他账号');
    // jsdom 里没有可用的 SQLite WASM：第一次打开最终失败，宿主随之复位而不是留下半打开状态。
    await expect(first).rejects.toBeTruthy();
    expect(() => host.require()).toThrow('配置库尚未打开');
  });
});
