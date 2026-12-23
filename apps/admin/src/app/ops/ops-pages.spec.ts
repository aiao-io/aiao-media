import { describe, expect, it } from 'vitest';
import { OPS_PAGES, opsPagesFor } from './ops-pages';

const segments = (address: string) => opsPagesFor(new URL(address)).map(page => page.segment);

describe('运营页面登记表', () => {
  it('测试账本只在本机地址加上测试参数时出现', () => {
    const regular = ['users', 'tasks', 'operations'];
    expect(segments('http://127.0.0.1:4497/admin/dev-ledger?billing=test')).toEqual([...regular, 'dev-ledger']);
    expect(segments('http://localhost:4302/admin/users')).toEqual(regular);
    expect(segments('https://media.example.com/admin/dev-ledger?billing=test')).toEqual(regular);
    expect(OPS_PAGES.map(page => page.segment)).toEqual(regular);
  });

  // 第一次加载要现场转换表格引擎，比默认的 5 秒久
  it('每个页面都能单独加载，并且只对管理员开放', { timeout: 60_000 }, async () => {
    const pages = opsPagesFor(new URL('http://localhost/?billing=test'));
    const modules = await Promise.all(pages.map(page => page.load()));
    expect(new Set(modules.map(module => module.default)).size).toBe(4);
    expect(pages.every(page => page.role === 'admin')).toBe(true);
    expect(new Set(pages.map(page => page.menu.key)).size).toBe(4);
  });
});
