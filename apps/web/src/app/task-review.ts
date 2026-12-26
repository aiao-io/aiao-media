import type { relayAccess } from './relay-task-client';

/** 现在怎么登录、登录到哪一步。 */
export interface SignInState {
  /** 部署有可用的账号服务；没有就谁都登录不了。 */
  readonly available: boolean;
  /** 在设置里断开了同步，要先接回平台才能登录。 */
  readonly disconnected: boolean;
  /** 用平台统一登录，不然是邮箱和密码。 */
  readonly joint: boolean;
  readonly signedOut: boolean;
  /** 平台不让这个账号用的原因，没有就是空的。 */
  readonly refusal: string;
}

/**
 * 要由另一个账号处理的任务。独立部署里没取完的凭设备令牌就能接着取，结果没能确认、要人核对的才分是谁的。
 * `submitter` 是提交它的账号，以前的版本没有记下来的是 undefined；`account` 是已经核对完的当前账号。
 */
export const foreignTask = (
  status: string,
  access: ReturnType<typeof relayAccess>,
  submitter: string | undefined,
  account: string | null
): boolean => access === 'foreign' || (status === 'needs_review' && !!submitter && !!account && submitter !== account);

/**
 * 结果没能确认的平台任务，只有提交它的本人核对完账号才能处理。能处理时返回空的，不能时说明原因和怎么登录，不说原账号是谁。
 * 图片页和音视频页共用；`action` 是那一页的按钮做的事。
 */
export function reviewRefusal(
  action: '解除锁定' | '记录核查',
  submitter: string | undefined,
  account: string | null,
  { available, disconnected, joint, signedOut, refusal }: SignInState
): string {
  // 没记下账号的旧任务看不出是谁的，核对完的账号都能处理，不然会一直留着
  if (account && (!submitter || submitter === account)) return '';
  if (!available) return submitter ? `账号服务还没有启用，恢复以后才能登录并${action}。` : '';
  const method = `登录方式：${joint ? '平台统一登录' : '邮箱和密码'}。`;
  if (disconnected)
    return `已断开同步。请在「设置」的「平台生图」里点「登录平台账号」，用提交这个任务的账号登录后再${action}。${method}`;
  if (account) return `这个任务由另一个账号提交，请用原账号登录后再核对。${method}`;
  if (signedOut) return `请用提交这个任务的账号登录，再${action}。${method}`;
  return refusal || `账号还没有核对完，核对完才能${action}。`;
}
