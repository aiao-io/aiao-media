import { buildListViewTableOptions, createListViewState } from '@aiao/rx-model';
import { ListTable } from '@visactor/vtable';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const columns = [{ field: 'name', title: '标题', width: 100 }];
const records = [{ name: '一只陶杯' }, { name: '海岸线' }, { name: '城市夜景' }];

/** 画布的替身：表格只拿它量文字宽度，画什么不看。 */
function fakeContext(canvas: HTMLCanvasElement): CanvasRenderingContext2D {
  const written: Record<PropertyKey, unknown> = { canvas, measureText: (text: string) => ({ width: text.length * 8 }) };
  return new Proxy(written, {
    get: (target, key) => (key in target ? target[key] : () => undefined),
    set: (target, key, value) => {
      target[key] = value;
      return true;
    }
  }) as unknown as CanvasRenderingContext2D;
}

/** 用真的表格引擎算第一列显示什么，含表头。 */
function firstColumn(groupBy: string | null): unknown[] {
  const table = new ListTable(document.createElement('div'), {
    columns,
    records,
    rowSeriesNumber: { title: '', width: 40 },
    ...buildListViewTableOptions({ ...createListViewState(), groupBy }, columns)
  });
  try {
    return Array.from({ length: table.rowCount }, (_, row) => table.getCellValue(0, row));
  } finally {
    table.release();
  }
}

/** `patches/@aiao__rx-model@0.0.31.patch` 修的问题。升级到带这个修复的版本之后补丁可以删，这里照样要过。 */
describe('标准列表的行号', () => {
  beforeEach(() => {
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(function (this: HTMLCanvasElement) {
      return fakeContext(this) as never;
    });
  });
  afterEach(() => vi.restoreAllMocks());

  it('不分组时从 1 开始，不是全 0', () => {
    expect(firstColumn(null)).toEqual(['', 1, 2, 3]);
  });

  it('分组时每一组单独从 1 开始', () => {
    expect(firstColumn('name').filter(value => value === 1)).toHaveLength(3);
  });
});
