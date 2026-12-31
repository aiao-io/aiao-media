const pattern = /^\p{Script=Han}ICP备\d{6,12}号(?:-\d{1,3})?$/u;

/**
 * 核对部署环境给的 ICP 备案号，用户端显示在登录按钮下面。真实号码只放在部署环境或本机的 `.env.local`，不写进这个公开仓库。
 *
 * @returns 没给时是 undefined
 */
export function readIcpFiling(value: unknown): string | undefined {
  if (value === undefined || value === '') return undefined;
  if (typeof value !== 'string' || !pattern.test(value))
    throw new Error('备案号无效，要写成「京ICP备12345678号-1」这样。');
  return value;
}
