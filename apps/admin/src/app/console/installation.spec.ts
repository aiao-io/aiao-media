import { afterEach, describe, expect, it, vi } from 'vitest';
import { readInstallation, requestInstallation } from './installation';

const answer = (body: unknown, init: ResponseInit & { type?: string } = {}) => {
  const fetchMock = vi.fn<typeof fetch>(
    async () =>
      new Response(typeof body === 'string' ? body : JSON.stringify(body), {
        ...init,
        headers: { 'content-type': init.type ?? 'application/json', ...init.headers }
      })
  );
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
};
const ready = {
  initialized: true,
  bootstrapRequired: false,
  managed: true,
  auth: { url: 'https://media.example.test', anonKey: 'anon-key' }
};

describe('安装状态', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('读公开配置只访问站点自己的安装接口，不带 Cookie，不经命令服务', async () => {
    const fetchMock = answer(ready);
    expect(await readInstallation()).toEqual({ status: ready, sso: null, preview: false });
    expect(fetchMock).toHaveBeenCalledOnce();
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('/api/installation');
    expect(init).toMatchObject({ method: 'GET', credentials: 'omit', cache: 'no-store', redirect: 'error' });
    expect(init).not.toHaveProperty('body');
  });

  it('提交首次安装用 POST，服务端给的原因原样显示', async () => {
    const fetchMock = answer({ error: '首次安装密钥不正确。' }, { status: 403 });
    await expect(requestInstallation({ email: 'owner@example.test' })).rejects.toThrow('首次安装密钥不正确。');
    expect(fetchMock.mock.calls[0][1]).toMatchObject({
      method: 'POST',
      body: JSON.stringify({ email: 'owner@example.test' })
    });
  });

  it.each([
    ['网关返回了网页', '<html></html>', { status: 502, type: 'text/html' }, 'HTTP 502'],
    ['JSON 不完整', '{', {}, '无效的 JSON'],
    ['Cloudflare 拦截', '', { status: 403, headers: { 'cf-mitigated': 'challenge' } }, 'Cloudflare 安全验证'],
    ['没有给原因', {}, { status: 500 }, '服务暂不可用']
  ])('%s时说明哪里出了问题', async (_case, body, init, message) => {
    answer(body, init);
    await expect(readInstallation()).rejects.toThrow(message);
  });
});
