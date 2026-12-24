import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { INSTALLATION_KEY, InstallationUnreachable, readInstallation, requestInstallation } from './installation';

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
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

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

  describe('断网', () => {
    const offline = (error: Error = new TypeError('Failed to fetch')) =>
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => Promise.reject(error))
      );
    beforeEach(() => localStorage.clear());

    it.each([
      ['断网', new TypeError('Failed to fetch')],
      ['超时', new DOMException('timed out', 'TimeoutError')]
    ])('%s时用上次读到的那一份，登录方式一样推出来', async (_case, error) => {
      answer(ready);
      const online = await readInstallation();
      offline(error);
      expect(await readInstallation()).toEqual({ ...online, remembered: true });
    });

    it('没读到过时说明连不上，不给英文原文', async () => {
      offline();
      await expect(readInstallation()).rejects.toThrow(InstallationUnreachable);
      await expect(readInstallation()).rejects.toThrow('连接不上服务，请检查网络后重试。');
    });

    it('服务器答复了错误时照实说，不拿旧的顶上', async () => {
      answer(ready);
      await readInstallation();
      answer({ error: '服务正在维护' }, { status: 503 });
      await expect(readInstallation()).rejects.toThrow('服务正在维护');
    });

    it('只存装好的部署；重新装过、还没初始化时把旧的删掉', async () => {
      answer(ready);
      await readInstallation();
      expect(JSON.parse(localStorage.getItem(INSTALLATION_KEY)!)).toEqual(ready);
      answer({ ...ready, initialized: false, bootstrapRequired: true });
      await readInstallation();
      expect(localStorage.length).toBe(0);
      offline();
      await expect(readInstallation()).rejects.toThrow(InstallationUnreachable);
    });

    it('本机存储满了：照常用读到的，旧的那份删掉，免得断网时拿它启动', async () => {
      answer(ready);
      await readInstallation();
      const moved = { ...ready, auth: { ...ready.auth, anonKey: 'rotated-key' } };
      answer(moved);
      vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
        throw new DOMException('full', 'QuotaExceededError');
      });
      expect((await readInstallation()).status).toEqual(moved);
      expect(localStorage.getItem(INSTALLATION_KEY)).toBeNull();
    });

    it.each(['{', 'null', '{"initialized":true}'])('存的那份坏了就当没有：%s', async broken => {
      localStorage.setItem(INSTALLATION_KEY, broken);
      offline();
      await expect(readInstallation()).rejects.toThrow(InstallationUnreachable);
      expect(localStorage.getItem(INSTALLATION_KEY)).toBeNull();
    });
  });
});
