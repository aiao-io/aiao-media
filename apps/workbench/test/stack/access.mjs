/**
 * 一个令牌在工作台里读得到什么、做得了什么。一次性环境里的替身令牌（joint.test.mjs）和真的平台令牌
 * （deploy/self-sso-hosted/verify-workbench.mjs）用同一份来看，所以地址和密钥都由调用方给。
 */
import { createClient } from '@supabase/supabase-js';
import assert from 'node:assert/strict';

/** 完全进不来。读不到时是空的，不报错；要做事、要认身份的报没有权限。 */
export const noAccess = {
  account: '42501',
  tasks: 0,
  records: 0,
  members: 0,
  channel: false,
  service: 403,
  permissions: '42501'
};

/**
 * 逐个试一遍，返回 {@link noAccess} 的那几项。`account` 是角色或错误码，`permissions` 是错误码，成功时为 null。
 *
 * `target` 是用来试改权限的成员 `{ id, permissions, generation }`：权限不变，代次是现在的，被拒绝只能是因为调用的人不够格。
 * `joins(token)` 试着订阅团队的私有频道：两套环境连 Realtime 的办法不同，由调用方给。
 */
export async function accessOf({ url, key, token, commands, teamId, target, joins }) {
  const client = createClient(url, key, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    accessToken: async () => token
  });
  const read = async query => {
    const { data, error } = await query;
    assert.ifError(error);
    return data;
  };
  const workspace = { p_team_id: teamId, p_app_id: 'media' };
  const account = await client.rpc('media_console_account');
  const permissions = await client.rpc('rx_team_set_permissions', {
    p_team_id: teamId,
    p_user_id: target.id,
    p_permissions: target.permissions,
    p_expected_generation: target.generation
  });
  const service = await fetch(`${commands}/teams/${teamId}/apps/media/workbench`, {
    headers: { authorization: `Bearer ${token}` }
  });
  return {
    account: account.error?.code ?? account.data.role,
    tasks: (await read(client.from('admin_tasks').select('id'))).length,
    records: (await read(client.rpc('admin_shared_records', workspace)))?.records.length ?? 0,
    members: (await read(client.rpc('rx_team_members', { p_team_id: teamId }))).length,
    channel: await joins(token),
    service: service.status,
    permissions: permissions.error?.code ?? null
  };
}
