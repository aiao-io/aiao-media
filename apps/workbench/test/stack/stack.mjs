/** 把一次性环境接到 `node:test` 上：每个测试文件调用一次 `useStack`，最后一条检查之后连数据卷一起删掉。 */
import { after, before, test } from 'node:test';
import { startStack, stopStack } from './environment.mjs';

export * from './environment.mjs';

let failed = false;
/** 一条验收检查，名字以故事和验收编号开头。 */
export const check = (name, work) =>
  test(name, { timeout: 180_000 }, async context => {
    try {
      await work(context);
    } catch (error) {
      failed = true;
      throw error;
    }
  });

/**
 * 起一套环境，由测试文件在第一条检查之前调用。`database` 是一开始装进库里的结构，见 `startStack`。
 *
 * 写在最外层的 `before` 一登记就执行，不等测试文件往下走：所以用哪个库只能当参数给，
 * 在这个模块里直接登记、让测试文件随后再改一个变量，起来的永远是默认的那个库。
 */
export function useStack(database) {
  before(() => startStack(database));
  after(() => stopStack(failed));
}
