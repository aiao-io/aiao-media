import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ProductClient, type ProductAuthorization } from '../product-client';

const actor = '10000000-0000-4000-8000-000000000001';
const requestId = '10000000-0000-4000-8000-000000000009';
const access = {
  config: { url: 'https://account.example', anonKey: 'fixture-public-key' },
  userId: actor,
  session: { access_token: 'fixture-session' }
} as ProductAuthorization;
const joint = { ...access, config: { ...access.config, mode: 'platform-sso' as const } };
const connection = {
  id: 'connection-1',
  key: 'relay',
  name: '中转站',
  configured: true,
  updatedAt: '2026-12-24T01:00:00Z',
  updatedBy: { id: actor, email: 'owner@example.test', displayName: null },
  waiting: [{ kind: 'image-model', id: 'model-1', name: '出图', key: 'draw' }]
};
/** 只在单测里用的假地址和假密钥 */
const secret = { baseUrl: 'https://provider.example.test/v1', apiKey: 'fixture-secret' };
const respond = (value: unknown, status = 200) =>
  vi.mocked(fetch).mockResolvedValueOnce(new Response(JSON.stringify(value), { status }));
const sent = () => {
  const [url, init] = vi.mocked(fetch).mock.lastCall!;
  return { url: String(url).split('/rpc/')[1], body: JSON.parse(String(init!.body)) as unknown };
};
const client = (authorization = access) => new ProductClient(async () => authorization);

beforeEach(() => vi.stubGlobal('fetch', vi.fn()));
afterEach(() => vi.unstubAllGlobals());

describe('供应商密钥的数据库函数', () => {
  it('读取：带回每个连接设没设过、谁设的、什么在等它，不带多余的内容', async () => {
    respond({ enabled: true, connections: [{ ...connection, baseUrl: 'https://leak.example.test', apiKey: 'leak' }] });
    const result = await client().consoleCredentials();
    expect(result).toEqual({ enabled: true, connections: [connection] });
    expect(JSON.stringify(result)).not.toContain('leak');
    expect(sent()).toEqual({ url: 'media_console_credentials', body: {} });

    const empty = { ...connection, configured: false, updatedAt: null, updatedBy: null, waiting: [] };
    respond({ enabled: false, connections: [empty] });
    expect((await client().consoleCredentials()).connections).toEqual([empty]);
  });

  it('设置和清除带上请求标识，返回这个连接的新状态', async () => {
    respond(connection);
    expect(await client().consoleSetCredential(actor, 'connection-1', { ...secret, requestId })).toEqual(connection);
    expect(sent()).toEqual({
      url: 'media_console_set_credential',
      body: {
        p_connection: 'connection-1',
        p_base_url: secret.baseUrl,
        p_api_key: secret.apiKey,
        p_request_id: requestId
      }
    });
    respond({ ...connection, configured: false });
    expect((await client().consoleClearCredential(actor, 'connection-1', requestId)).configured).toBe(false);
    expect(sent()).toEqual({
      url: 'media_console_clear_credential',
      body: { p_connection: 'connection-1', p_request_id: requestId }
    });
  });

  it('确认之后换了账号，密钥不发出去', async () => {
    await expect(client().consoleSetCredential('another', 'connection-1', { ...secret, requestId })).rejects.toThrow(
      '当前账号已切换'
    );
    expect(fetch).not.toHaveBeenCalled();
  });

  it('联合部署没有工作台，不发请求', async () => {
    await expect(client(joint).consoleCredentials()).rejects.toMatchObject({ code: 'JOINT_DEPLOYMENT' });
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each([
    ['22023', 400, 'base_url_invalid', 400, '地址要以 https:// 开头，不能带账号、空格、问号和井号。'],
    ['22023', 400, 'api_key_invalid', 400, '密钥只能是看得见的英文字符，不能带空格和换行。'],
    ['22023', 400, 'api_key_required', 400, '换地址时要同时填新的密钥。'],
    ['PT409', 409, 'workbench_inactive', 409, '协作工作台还没有启用，现在不能设置密钥。'],
    ['PT404', 404, null, 404, '主干上没有这个连接了，可能刚被删掉。'],
    ['PT409', 409, null, 409, '数据版本已变化，请重试。'],
    ['42501', 403, null, 403, '账号或权限已失效，远程操作已暂停。']
  ])('被拒绝（%s，%s，%s）时说明原因，不带出地址、密钥和上游原文', async (code, http, details, status, message) => {
    respond({ code, message: `rejected ${secret.apiKey}`, details, hint: secret.baseUrl }, http);
    const failure = await client()
      .consoleSetCredential(actor, 'connection-1', { ...secret, requestId })
      .catch((error: unknown) => error);
    expect(failure).toMatchObject({ status, message });
    const shown = JSON.stringify([failure, (failure as Error).message, String((failure as Error).cause)]);
    for (const text of Object.values(secret)) expect(shown).not.toContain(text);
  });

  it('服务端给的原因不是约定的代码时丢掉，免得把别的内容带进错误里', async () => {
    respond({ code: '22023', details: `Failing row contains (${secret.apiKey})` }, 400);
    const failure = client().consoleSetCredential(actor, 'connection-1', { ...secret, requestId });
    await expect(failure).rejects.toMatchObject({ status: 400, reason: null });
  });

  it.each([
    { reason: '缺连接列表', value: { enabled: true } },
    { reason: '没说启用没有', value: { connections: [] } },
    { reason: '没说设过没有', value: { enabled: true, connections: [{ ...connection, configured: null }] } },
    { reason: '等待的条目种类不认识', value: { enabled: true, connections: [{ ...connection, waiting: [{}] }] } }
  ])('回执不完整时按失败处理：$reason', async ({ value }) => {
    respond(value);
    await expect(client().consoleCredentials()).rejects.toMatchObject({ status: 502, code: 'INVALID_RECEIPT' });
  });
});
