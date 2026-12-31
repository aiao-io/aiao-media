import { Blob as NodeBlob } from 'node:buffer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { interceptDownload, nativeSchema, saveDownload } from './local-backend';
const port = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock('@tauri-apps/api/core', () => port);

beforeEach(() => vi.stubGlobal('Blob', NodeBlob));
afterEach(() => {
  port.invoke.mockReset();
  vi.unstubAllGlobals();
});
describe('原生文件导出', () => {
  it('直接从已验证本机 Blob 导出，不重新 fetch WebKit 自定义 scheme 的 blob URL', async () => {
    port.invoke.mockImplementation(async command => (command === 'media_begin_save' ? 'token' : undefined));
    const request = vi.fn().mockRejectedValue(new Error('WebKit blob scheme unavailable'));
    vi.stubGlobal('fetch', request);
    const source = vi.fn().mockResolvedValue(new Blob(['original']));
    const event = new Event('click', { cancelable: true });
    await interceptDownload(event, 'blob:tauri://localhost/image', 'image.png', source);
    expect(event.defaultPrevented).toBe(true);
    expect(request).not.toHaveBeenCalled();
    expect(source).toHaveBeenCalledOnce();
    expect(port.invoke).toHaveBeenLastCalledWith('media_finish_save', { token: 'token' });
  });
  it('取消不写入；分块写入失败会中止，不提交临时文件', async () => {
    port.invoke.mockResolvedValueOnce(null);
    expect(await saveDownload(new Blob(['original']), 'image.png')).toBe(false);
    expect(port.invoke).toHaveBeenCalledTimes(1);
    port.invoke.mockReset();
    port.invoke.mockImplementation(async command => {
      if (command === 'media_begin_save') return 'token';
      if (command === 'media_write_save') throw new Error('disk full');
      return undefined;
    });
    await expect(saveDownload(new Blob(['original']), 'image.png')).rejects.toThrow('disk full');
    expect(port.invoke).toHaveBeenLastCalledWith('media_abort_save', { token: 'token' });
    expect(port.invoke.mock.calls.some(([command]) => command === 'media_finish_save')).toBe(false);
  });
  it('原生命令返回的是一句话：包成 Error，页面才能显示真正的原因', async () => {
    port.invoke.mockRejectedValueOnce('文件名无效');
    const refused = await saveDownload(new Blob(['original']), 'film.mov').catch(error => error);
    expect(refused).toBeInstanceOf(Error);
    expect(refused.message).toBe('文件名无效');
    port.invoke.mockImplementation(async command => {
      if (command === 'media_begin_save') return 'token';
      if (command === 'media_write_save') throw '文件大小超限';
      return undefined;
    });
    const oversize = await saveDownload(new Blob(['original']), 'video.mp4').catch(error => error);
    expect(oversize).toBeInstanceOf(Error);
    expect(oversize.message).toBe('文件大小超限');
    expect(port.invoke).toHaveBeenLastCalledWith('media_abort_save', { token: 'token' });
  });
});
describe('原生数据版本标记', () => {
  it('核对时不提高，写入新格式之前要求至少到那个版本', async () => {
    await nativeSchema('profile');
    expect(port.invoke).toHaveBeenLastCalledWith('media_schema', { profileId: 'profile', minimum: 1 });
    await nativeSchema('profile', 3);
    expect(port.invoke).toHaveBeenLastCalledWith('media_schema', { profileId: 'profile', minimum: 3 });
  });
});
