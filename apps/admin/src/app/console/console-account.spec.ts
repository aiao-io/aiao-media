import { describe, expect, it } from 'vitest';
import { ProductRequestError } from '../product-client';
import { fakeConsole } from './console.testing';

describe('后台角色', () => {
  it('登录后核对一次，记下角色和工作台有没有启用', async () => {
    const { account, signInAs } = fakeConsole();
    expect([account.role(), account.workbench()]).toEqual([undefined, undefined]);
    await signInAs('editor', false);
    expect([account.role(), account.workbench()]).toEqual(['editor', false]);
    expect(account.identity()).toEqual({ id: 'alice', email: 'alice@example.test' });
  });

  it('被拒绝时是没有角色，留下服务端给的原因，不退出账号', async () => {
    const { account, session, answerWith } = fakeConsole();
    answerWith(new ProductRequestError(403, '没有此应用权限，请联系平台管理员。'));
    session.become('alice');
    await account.ready();
    expect(account.role()).toBeNull();
    expect(account.refusal()).toBe('没有此应用权限，请联系平台管理员。');
    expect(session.exits).toEqual([]);
  });

  it('令牌失效时当场退出', async () => {
    const { account, session, answerWith } = fakeConsole();
    answerWith(new ProductRequestError(401, '登录已失效，请重新登录。'));
    session.become('alice');
    await account.ready();
    expect(session.exits).toEqual(['signOut']);
    expect(account.identity()).toBeNull();
  });

  it('连不上时不下结论，重试成功后给出角色', async () => {
    const { account, session, answerWith } = fakeConsole();
    answerWith(new Error('服务暂不可用，请重试。'));
    session.become('alice');
    await account.ready();
    expect([account.role(), account.failure()]).toEqual([undefined, '服务暂不可用，请重试。']);
    expect(account.unreachable()).toBe(false);
    answerWith({ role: 'admin', workbench: true });
    await account.check();
    expect([account.role(), account.failure()]).toEqual(['admin', '']);
  });

  it('请求没有得到回应时记下是连不上，和服务器报错分开', async () => {
    const { account, session, answerWith } = fakeConsole();
    answerWith(new ProductRequestError(0, '连接不上服务，请检查网络后重试。'));
    session.become('alice');
    await account.ready();
    expect([account.role(), account.unreachable()]).toEqual([undefined, true]);
    answerWith(new ProductRequestError(503, '产品服务暂不可用，原数据保留。'));
    await account.check();
    expect(account.unreachable()).toBe(false);
  });

  it('数据库还没有角色这一项时提示升级，不当成没有权限', async () => {
    const { account, session, answerWith } = fakeConsole();
    answerWith({});
    session.become('alice');
    await account.ready();
    expect(account.role()).toBeUndefined();
    expect(account.failure()).toContain('后台数据库还没有升级');
  });

  it('换账号或退出时清空，上一个账号晚到的结果丢掉', async () => {
    const { account, session, signInAs, answerWith } = fakeConsole();
    await signInAs('admin');
    answerWith({ role: 'admin', workbench: true });
    session.become('bob');
    expect(account.role()).toBeUndefined();
    const late = account.ready();
    session.become(null);
    await late;
    expect([account.identity(), account.role(), account.workbench()]).toEqual([null, undefined, undefined]);
  });
});
