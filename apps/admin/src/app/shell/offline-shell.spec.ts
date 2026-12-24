import { beforeEach, describe, expect, it, vi } from 'vitest';
import { offlineShell, prepareOffline } from './offline-shell';

const mocks = vi.hoisted(() => ({ prepare: vi.fn() }));
vi.mock('@rx-admin-template/collaboration/offline-shell', () => ({ prepareOfflineShell: mocks.prepare }));

describe('后台的离线外壳', () => {
  beforeEach(() => {
    mocks.prepare.mockReset();
  });

  it('正式构建注册自己的脚本，只管 /admin/', async () => {
    mocks.prepare.mockResolvedValue(true);
    await prepareOffline(false);
    expect(mocks.prepare).toHaveBeenCalledExactlyOnceWith(undefined, {
      script: '/admin/offline-worker.js',
      scope: '/admin/'
    });
    expect(offlineShell(false)).toEqual({ script: '/admin/offline-worker.js', scope: '/admin/' });
  });

  it('开发服务器不产出这个脚本，不注册', async () => {
    await prepareOffline(true);
    expect(mocks.prepare).not.toHaveBeenCalled();
    expect(offlineShell(true)).toBe(false);
  });

  it('装不上不影响页面', async () => {
    mocks.prepare.mockRejectedValue(new Error('离线页面缓存失败'));
    await expect(prepareOffline(false)).resolves.toBeUndefined();
  });
});
