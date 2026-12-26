import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { nativeSchema } from '../platform/local-backend';
import { assertLocalSchema, raiseLocalSchema } from './local-schema';

vi.mock('../platform/local-backend', () => ({ nativeSchema: vi.fn(async () => undefined) }));

const profile = '00000000-0000-4000-8000-000000000001';
const key = `aiao-local-schema-${profile}`;
beforeEach(() => {
  localStorage.clear();
  vi.mocked(nativeSchema).mockReset().mockResolvedValue(undefined);
});

afterEach(() => vi.unstubAllGlobals());

describe('本机数据版本标记', () => {
  it('没有标记的工作区按版本 1 建立，已有的原样保留', async () => {
    await assertLocalSchema(profile);
    expect(localStorage.getItem(key)).toBe('1');
    for (const version of ['2', '3']) {
      localStorage.setItem(key, version);
      await assertLocalSchema(profile);
      expect(localStorage.getItem(key)).toBe(version);
    }
  });

  it.each(['4', '0', '01', '', 'unknown'])('不认识的标记 %j 拒绝打开，也不改它', async version => {
    localStorage.setItem(key, version);
    await expect(assertLocalSchema(profile)).rejects.toMatchObject({ code: 'incompatible' });
    await expect(raiseLocalSchema(profile, 3, '没有保存。')).rejects.toMatchObject({ code: 'incompatible' });
    expect(localStorage.getItem(key)).toBe(version);
  });

  it('只升不降：已经是成片工程的版本，保存 JPEG 不会改回去', async () => {
    await raiseLocalSchema(profile, 2, '没有保存。');
    expect(localStorage.getItem(key)).toBe('2');
    await raiseLocalSchema(profile, 3, '没有保存。');
    await raiseLocalSchema(profile, 2, '没有保存。');
    expect(localStorage.getItem(key)).toBe('3');
  });

  it('桌面的标记先升，浏览器的后升；桌面拒绝时不动浏览器的', async () => {
    await raiseLocalSchema(profile, 3, '没有保存。');
    expect(nativeSchema).toHaveBeenLastCalledWith(profile, 3);
    localStorage.setItem(key, '1');
    vi.mocked(nativeSchema).mockRejectedValue(new Error('版本标记不可写'));
    await expect(raiseLocalSchema(profile, 3, '没有保存。')).rejects.toThrow('版本标记不可写');
    expect(localStorage.getItem(key)).toBe('1');
  });

  it('标记写不进去时说明没有保存什么', async () => {
    const setItem = vi.fn(() => {
      throw new DOMException('full', 'QuotaExceededError');
    });
    vi.stubGlobal('localStorage', { getItem: () => '1', setItem });
    await expect(raiseLocalSchema(profile, 3, '成片工程没有保存。')).rejects.toMatchObject({
      code: 'unavailable',
      message: '成片工程没有保存。'
    });
    expect(setItem).toHaveBeenCalledExactlyOnceWith(key, '3');
  });
});
