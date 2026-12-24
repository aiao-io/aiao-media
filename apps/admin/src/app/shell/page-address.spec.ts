import { afterEach, describe, expect, it } from 'vitest';
import { pageAddress } from './page-address';

describe('浏览器地址', () => {
  afterEach(() => history.replaceState(null, '', '/'));

  it('路由里用的地址去掉 /admin，保留查询和片段', () => {
    history.replaceState(null, '', '/admin/tasks?status=failed#row');
    expect(pageAddress.current()).toBe('/tasks?status=failed#row');
    history.replaceState(null, '', '/admin/');
    expect(pageAddress.current()).toBe('/');
  });
});
