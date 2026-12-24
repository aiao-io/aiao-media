import { CollaborationError } from '@rx-admin-template/collaboration/server';

/** 不能继续的原因，直接写给操作的人看。`problems` 是逐条的问题。 */
export class Refusal extends Error {
  readonly problems: readonly string[];

  constructor(message: string, problems: readonly string[] = [], options?: ErrorOptions) {
    super(message, options);
    this.name = 'Refusal';
    this.problems = problems;
  }
}

const connectionCodes = ['ECONNREFUSED', 'ECONNRESET', 'ENOTFOUND', 'EAI_AGAIN', 'ETIMEDOUT', 'EHOSTUNREACH'];
const loginCodes = ['28P01', '28000'];

/** 错误的 SQLSTATE 或系统错误码。 */
export function errorCode(error: unknown): string | undefined {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' ? code : undefined;
}

/**
 * 把一个错误写成给人看的几行字。只取错误自己的说明，不带调用栈和请求内容：连接串和口令都不会出现在这几处。
 */
export function describe(error: unknown): string {
  if (error instanceof Refusal) return [error.message, ...error.problems.map(problem => `  - ${problem}`)].join('\n');
  if (error instanceof CollaborationError) {
    const { variables } = error.details as { variables?: readonly string[] };
    return variables ? `${error.message}（${variables.join('、')}）` : error.message;
  }
  const code = errorCode(error);
  if (code !== undefined && connectionCodes.includes(code)) return `连不上数据库（${code}）`;
  if (code !== undefined && loginCodes.includes(code))
    return `数据库拒绝登录（${code}）：账号不存在、不能登录或口令不对。命令服务的账号由 install 建好，再用 service-password 设口令`;
  if (!(error instanceof Error)) return '未知错误';
  return code === undefined ? error.message : `${error.message}（${code}）`;
}
