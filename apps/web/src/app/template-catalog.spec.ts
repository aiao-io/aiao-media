import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseCatalog, readCachedCatalog, saveCachedCatalog, templateCatalogStorageKey } from './template-catalog';
import { catalogBody, fixtureTemplates } from './template-catalog.fixture';

const [first, second, third] = fixtureTemplates;
afterEach(() => localStorage.clear());

describe('在线灵感目录', () => {
  it('按推荐位排序，没有推荐位的排在最后，同一位置按标识', () => {
    const entries = parseCatalog(
      catalogBody([
        { ...first, id: 'unranked-b', featuredRank: null },
        { ...first, id: 'rank-nine', featuredRank: 9 },
        { ...first, id: 'unranked-a', featuredRank: null },
        { ...first, id: 'tie-b', featuredRank: 0 },
        { ...first, id: 'tie-a', featuredRank: 0 }
      ])
    );
    expect(entries.map(entry => entry.template.id)).toEqual([
      'tie-a',
      'tie-b',
      'rank-nine',
      'unranked-a',
      'unranked-b'
    ]);
  });

  it('线上目录是空的也有效', () => {
    expect(parseCatalog({ templates: [] })).toEqual([]);
  });

  it('200 条以内有效，再多一条整份拒绝', () => {
    const many = (count: number) =>
      catalogBody(Array.from({ length: count }, (_, n) => ({ ...first, id: `item-${n}` })));
    expect(parseCatalog(many(200))).toHaveLength(200);
    expect(() => parseCatalog(many(201))).toThrow();
  });

  it.each([
    ['不是对象', null],
    ['没有目录', {}],
    ['目录不是数组', { templates: null }],
    ['条目为空', { templates: [null] }],
    ['封面不随产物发布', catalogBody([{ ...first, image: 'https://private.invalid/a.jpg' }])],
    ['授权类型不认识', catalogBody([{ ...first, rights: 'unverified-remote' as never }])],
    ['正文引用了没有声明的参数', catalogBody([{ ...first, fields: [] }])],
    ['修订号不合法', { templates: [{ template: first, revision: 0 }] }],
    ['标识重复', { templates: [...catalogBody([first]).templates, ...catalogBody([first]).templates] }]
  ])('%s 时整份拒绝，不挑出能用的部分', (_name, value) => {
    expect(() => parseCatalog(value)).toThrow();
  });
});

describe('上次加载的目录', () => {
  it('保存后原样读回，只占用一个存储键', () => {
    const entries = parseCatalog(catalogBody([third, first, second], 7));
    saveCachedCatalog(localStorage, entries);
    expect(readCachedCatalog(localStorage)).toEqual(entries);
    expect(Object.keys(localStorage)).toEqual([templateCatalogStorageKey]);
    expect(templateCatalogStorageKey).toBe('aiao-media-template-catalog-v1');
  });

  it('区分「从没读到过」和「上次读到的是空目录」', () => {
    expect(readCachedCatalog(localStorage)).toBeNull();
    saveCachedCatalog(localStorage, []);
    expect(readCachedCatalog(localStorage)).toEqual([]);
  });

  it.each(['{', 'null', '{"templates":[{"template":{},"revision":1}]}'])('内容损坏时当作没有：%s', value => {
    localStorage.setItem(templateCatalogStorageKey, value);
    expect(readCachedCatalog(localStorage)).toBeNull();
  });

  it('浏览器禁用存储时当作没有', () => {
    const getItem = vi.fn(() => {
      throw new DOMException('denied', 'SecurityError');
    });
    expect(readCachedCatalog({ getItem })).toBeNull();
  });
});
