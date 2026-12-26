import { describe, expect, it, vi } from 'vitest';
import { FilmImages } from './film-images';

const settle = () => new Promise<void>(resolve => setTimeout(resolve));
function rig() {
  const waiting = new Map<string, { done: (url: string) => void; fail: () => void }>();
  const port = {
    previewImage: vi.fn(
      (jobId: string) =>
        new Promise<{ url: string; mimeType: 'image/png' }>((resolve, reject) =>
          waiting.set(jobId, {
            done: url => resolve({ url, mimeType: 'image/png' }),
            fail: () => reject(new Error('gone'))
          })
        )
    ),
    release: vi.fn()
  };
  const decode = vi.fn(
    async (url: string) => ({ url, naturalWidth: 640, naturalHeight: 480 }) as unknown as HTMLImageElement
  );
  const images = new FilmImages(port, decode);
  const finish = async (jobId: string, url = `blob:${jobId}`) => {
    waiting.get(jobId)!.done(url);
    await settle();
  };
  const status = (jobId: string) => images.states().get(jobId)?.status;
  return { port, decode, images, waiting, finish, status };
}

describe('成片用到的图片', () => {
  it('同一张只读一次，读好后有地址和尺寸', async () => {
    const { port, images, finish, status } = rig();
    images.use(['a', 'a', 'b']);
    images.use(['b', 'a']);
    expect(port.previewImage.mock.calls.map(([jobId]) => jobId)).toEqual(['a', 'b']);
    expect(status('a')).toBe('loading');
    await finish('a');
    expect(images.states().get('a')).toMatchObject({
      status: 'ready',
      url: 'blob:a',
      picture: { width: 640, height: 480 }
    });
    expect(status('b')).toBe('loading');
  });

  it('读不出来或解不开的标为没有，地址不留着', async () => {
    const { port, decode, images, waiting, finish, status } = rig();
    images.use(['a', 'b']);
    waiting.get('a')!.fail();
    decode.mockRejectedValueOnce(new Error('bad'));
    await finish('b');
    expect([status('a'), status('b')]).toEqual(['missing', 'missing']);
    expect(port.release.mock.calls).toEqual([['blob:b']]);
  });

  it('不用了就释放；还在读的，读完也释放', async () => {
    const { port, images, finish, status } = rig();
    images.use(['a', 'b']);
    await finish('a');
    images.use([]);
    expect(port.release.mock.calls).toEqual([['blob:a']]);
    await finish('b');
    expect(port.release.mock.calls).toEqual([['blob:a'], ['blob:b']]);
    expect(status('b')).toBeUndefined();
  });

  it('释放后马上又要用，重新读一次，旧的结果不算', async () => {
    const { port, images, waiting, finish } = rig();
    images.use(['a']);
    const first = waiting.get('a')!;
    images.use([]);
    images.use(['a']);
    first.done('blob:old');
    await settle();
    expect(port.release.mock.calls).toEqual([['blob:old']]);
    await finish('a', 'blob:new');
    expect(images.states().get('a')).toMatchObject({ url: 'blob:new' });
  });
});
