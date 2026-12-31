import { expect, it } from 'vitest';
import { readIcpFiling } from './icp-filing.ts';

it('备案号可以不给；给了就要写对，不能带别的内容', () => {
  for (const filing of ['京ICP备12345678号', '京ICP备2026000001号-1']) expect(readIcpFiling(filing)).toBe(filing);
  for (const absent of [undefined, '']) expect(readIcpFiling(absent)).toBeUndefined();
  for (const wrong of ['12345678', 'ICP备12345678号-1', '京ICP备12345678号-1 <b>', 12345678, null])
    expect(() => readIcpFiling(wrong)).toThrow('备案号无效');
});
