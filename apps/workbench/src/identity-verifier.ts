import type { HostVerifier } from '@rx-admin-template/collaboration/server';
import { TokenRejection } from '@rx-admin-template/collaboration/server';

export interface ConsoleVerifierOptions {
  /** 命令服务访问 Supabase 网关的地址。 */
  supabaseUrl: string;
  /** 公开 key，网关靠它放行；能不能进后台只看用户令牌。 */
  supabaseKey: string;
  fetch?: typeof globalThis.fetch;
  /** 等应答的上限。协作命令每条都要先过这一步，不能让一个挂起的网关占住请求。 */
  timeoutMs?: number;
  /** 判断不了时记下原因，不含令牌。 */
  log?: (line: string) => void;
}

/**
 * 令牌校验：把用户令牌转给 PostgREST 调 `media_console_identity()`，由它验签，由函数判断能不能进后台。
 * 命令服务因此不用持有签名密钥。
 *
 * 三种不通过要分清：令牌无效（401）会让页面直接退出登录，没有后台资格（403）和暂时判断不了（503）不能混进去。
 */
export function consoleVerifier(options: ConsoleVerifierOptions): HostVerifier {
  const { supabaseKey, fetch = globalThis.fetch, timeoutMs = 5000, log = console.error } = options;
  const endpoint = `${options.supabaseUrl.replace(/\/+$/, '')}/rest/v1/rpc/media_console_identity`;
  const unavailable = (reason: string) => {
    log(`暂时无法校验令牌：${reason}`);
    return new TokenRejection('unavailable');
  };

  const ask = async (token: string) => {
    try {
      const response = await fetch(endpoint, {
        method: 'POST',
        headers: { apikey: supabaseKey, authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: '{}',
        signal: AbortSignal.timeout(timeoutMs)
      });
      return { status: response.status, body: await response.text() };
    } catch (error) {
      throw unavailable((error as Error).name === 'TimeoutError' ? '等应答超时' : '连不上 PostgREST');
    }
  };

  return {
    async verify(token) {
      const { status, body } = await ask(token);
      const answer = parsed(body);
      // 网关自己也会回 401（公开 key 配错），那种应答没有 PostgREST 的错误码：是部署的问题，不能让大家退出登录
      if (status === 401 && typeof answer?.['code'] === 'string') throw new TokenRejection('invalid');
      if (status === 403) throw new TokenRejection('forbidden');
      const userId = answer?.['userId'];
      if (status !== 200 || typeof userId !== 'string') throw unavailable(`应答不对，状态 ${status}`);
      const email = answer?.['email'];
      return typeof email === 'string' ? { sub: userId, email } : { sub: userId };
    }
  };
}

function parsed(body: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(body);
    return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}
