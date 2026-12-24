/** 把一次性环境接到 `node:test` 上：第一条检查之前起好，最后一条之后连数据卷一起删掉。 */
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

before(startStack);
after(() => stopStack(failed));
