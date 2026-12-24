import { rolePresets } from '@rx-admin-template/collaboration/auth';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ProductAuthorization, ProductClient } from '../product-client';
import { addMember, findCandidates } from './add-member';

const access: ProductAuthorization = {
  config: { url: 'https://media.example.test', anonKey: 'anon-key' },
  session: { access_token: 'access-token' },
  userId: 'alice'
};
const target = '10000000-0000-4000-8000-000000000002';
const answer = (response: () => Response | Promise<Response>) => {
  const fetchMock = vi.fn<typeof fetch>(async () => response());
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
};

describe('添加成员', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('直接调用数据库函数，权限取自协作包的角色预设，不经命令服务', async () => {
    const fetchMock = answer(() => Response.json({ userId: target }));
    await addMember(access, target, 'editor');
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('https://media.example.test/rest/v1/rpc/media_console_add_member');
    expect(init?.headers).toMatchObject({ apikey: 'anon-key', authorization: 'Bearer access-token' });
    expect(JSON.parse(init?.body as string)).toEqual({ p_target: target, p_permissions: rolePresets.editor });
    expect(rolePresets.editor).not.toContain('manage');
  });

  it.each([
    [409, 'already_member', '已经是成员'],
    [409, 'email_unverified', '邮箱还没有验证'],
    [409, 'account_disabled', '已经停用'],
    [409, 'workbench_inactive', '还没有启用'],
    [409, 'platform_permission_missing', '在平台上没有媒体的管理权限'],
    [403, null, '只有管理员可以'],
    [404, null, '不存在'],
    [500, 'something_else', '没有添加成功']
  ])('被拒绝（%s %s）时说明原因', async (status, details, message) => {
    answer(() => Response.json({ message: 'x', details }, { status }));
    await expect(addMember(access, target, 'viewer')).rejects.toMatchObject({
      status,
      message: expect.stringContaining(message)
    });
  });

  it('没有收到回应时不说失败，提示先核对', async () => {
    answer(() => Promise.reject(new TypeError('Failed to fetch')));
    await expect(addMember(access, target, 'viewer')).rejects.toThrow('可能已经添加');
  });

  it('按邮箱找账号，和用户页读的是同一个函数，只要可以当成员的，停用的也列出来', async () => {
    const rows = [{ id: target, disabled: true }];
    const consoleUsers = vi.fn(async () => ({ rows, total: 1 }));
    expect(await findCandidates({ consoleUsers } as unknown as ProductClient, 'a+b@example.test')).toBe(rows);
    expect(consoleUsers).toHaveBeenCalledExactlyOnceWith(
      { search: 'a+b@example.test', status: '', candidates: true },
      { page: 1, limit: 10 }
    );
  });
});
