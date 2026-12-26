import { describe, expect, it } from 'vitest';
import { foreignTask, reviewRefusal, type SignInState } from './task-review';

const mine = 'account-a';
const signIn: SignInState = { available: true, disconnected: false, joint: false, signedOut: false, refusal: '' };

describe('结果没能确认的任务由谁核对', () => {
  it.each([
    ['本人', mine, mine, signIn, ''],
    ['没记下账号的旧任务', undefined, mine, signIn, ''],
    ['别人', 'account-b', mine, signIn, '这个任务由另一个账号提交，请用原账号登录后再核对。登录方式：邮箱和密码。'],
    [
      '没登录',
      mine,
      null,
      { ...signIn, signedOut: true },
      '请用提交这个任务的账号登录，再解除锁定。登录方式：邮箱和密码。'
    ],
    [
      '联合部署没登录',
      undefined,
      null,
      { ...signIn, joint: true, signedOut: true },
      '请用提交这个任务的账号登录，再解除锁定。登录方式：平台统一登录。'
    ],
    ['还在核对', mine, null, signIn, '账号还没有核对完，核对完才能解除锁定。'],
    ['被拒绝', mine, null, { ...signIn, refusal: '没有此应用权限。' }, '没有此应用权限。'],
    ['没有账号服务、没记下账号', undefined, null, { ...signIn, available: false, signedOut: true }, ''],
    [
      '没有账号服务、记着账号',
      mine,
      null,
      { ...signIn, available: false, signedOut: true },
      '账号服务还没有启用，恢复以后才能登录并解除锁定。'
    ],
    [
      '断开了同步',
      mine,
      null,
      { ...signIn, disconnected: true, signedOut: true },
      '已断开同步。请在「设置」的「平台生图」里点「登录平台账号」，用提交这个任务的账号登录后再解除锁定。登录方式：邮箱和密码。'
    ]
  ] as const)('%s', (_name, submitter, account, state, expected) => {
    expect(reviewRefusal('解除锁定', submitter, account, state)).toBe(expected);
  });

  it('说明里写的是这一页的按钮', () => {
    expect(reviewRefusal('记录核查', mine, null, { ...signIn, signedOut: true })).toContain('再记录核查。');
  });

  it.each([
    ['请求要带账号、是别人的', 'processing', 'foreign', undefined, mine, true],
    ['凭设备令牌就能取', 'processing', 'ready', 'account-b', mine, false],
    ['要核对的分是谁的', 'needs_review', 'ready', 'account-b', mine, true],
    ['自己的', 'needs_review', 'ready', mine, mine, false],
    ['没记下账号', 'needs_review', 'ready', undefined, mine, false],
    ['还不知道现在是谁', 'needs_review', 'ready', 'account-b', null, false]
  ] as const)('是不是别人的任务：%s', (_name, status, access, submitter, account, expected) => {
    expect(foreignTask(status, access, submitter, account)).toBe(expected);
  });
});
