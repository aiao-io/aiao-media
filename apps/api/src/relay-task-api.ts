import { isRelayTaskToken, relayTaskTokenHeader } from '@aiao-media/api-contracts';
import { mediaProviderInput } from './media-provider.ts';
import { platformImageInput } from './platform-models.ts';
import { ProductApiError, endpoint, member, originAllowed, reject, uuid } from './product-http.ts';
import { missingRelayTask, relayResultBytesHeader, relayTaskLimits, relayTaskOwnerHeader } from './relay-task.ts';
import type { WorkerEnv } from './worker-env.ts';

type ForwardOperation = { path: string; method: string; write?: boolean; body?: string };
const route = /^\/api\/relay\/tasks\/([^/]+)(\/result|\/abandon|\/confirm|\/discard)?$/;
const seconds = (url: URL) =>
  Math.min(Math.max(Math.trunc(Number(url.searchParams.get('wait'))) || 0, 0), relayTaskLimits.waitMs / 1000);
const operations: Record<string, (url: URL, taskId: string) => ForwardOperation> = {
  'GET ': url => ({ path: `/?wait=${seconds(url)}`, method: 'GET' }),
  'GET /result': () => ({ path: '/result', method: 'GET' }),
  'POST /abandon': (_url, taskId) => ({
    path: '/abandon',
    method: 'POST',
    write: true,
    body: JSON.stringify({ taskId })
  }),
  'POST /confirm': () => ({ path: '/confirm', method: 'POST', write: true }),
  'POST /discard': () => ({ path: '/discard', method: 'POST', write: true }),
  'DELETE ': () => ({ path: '/', method: 'DELETE', write: true })
};

/** 模型、参数或素材有问题时说明原因，和积分不足、服务器忙分得开。 */
async function checked<T>(input: Promise<T>): Promise<T> {
  try {
    return await input;
  } catch (error) {
    if (error instanceof ProductApiError && [400, 413].includes(error.status)) error.reason ??= 'request_invalid';
    throw error;
  }
}

/** 创建需要真实平台账号，续接和结清继续使用本机任务令牌。 */
export function handleRelayTask(request: Request, env: WorkerEnv) {
  return endpoint(async () => {
    const url = new URL(request.url),
      [, taskId, action = ''] = route.exec(url.pathname) ?? [];
    // 标识只收规范写法：小写的 uuid
    if (!uuid(taskId) || taskId !== taskId.toLowerCase()) reject(404, '任务不存在。');
    const operation = `${request.method} ${action}`;
    if (operation !== 'PUT ' && !operations[operation]) reject(405, '任务操作无效。');
    if (!env.RELAY_TASKS || !env.RELAY_RESULTS) reject(503, '平台任务服务尚未启用。');
    const token = request.headers.get(relayTaskTokenHeader) ?? '';
    if (!isRelayTaskToken(token)) return operation === 'PUT ' ? reject(400, '缺少任务令牌。') : missingRelayTask();
    const task = env.RELAY_TASKS.get(env.RELAY_TASKS.idFromName(`relay-task:${taskId}`));
    if (operation === 'PUT ') {
      const { userId } = await member(request, env);
      const preview = await request
        .clone()
        .json<Record<string, unknown>>()
        .catch(() => null);
      if (preview?.kind === 'audio' || preview?.kind === 'video') {
        const input = await checked(mediaProviderInput(request, env, userId));
        return task.fetch('https://relay-task.internal/', {
          method: 'PUT',
          headers: {
            authorization: input.authorization,
            [relayTaskTokenHeader]: token,
            [relayResultBytesHeader]: String(input.maxResultBytes),
            'content-type': 'application/json'
          },
          body: JSON.stringify({
            taskId,
            ownerId: userId,
            cost: input.cost,
            url: input.url,
            body: input.body,
            protocol: input.protocol,
            usage: { operation: input.operation, modelId: input.request.modelId, modelLabel: input.modelLabel },
            operation: input.operation,
            resultKind: input.resultKind,
            maxResultBytes: input.maxResultBytes,
            maxResultDurationMs: input.maxResultDurationMs,
            request: input.request
          })
        });
      }
      const input = await checked(platformImageInput(request, env));
      return task.fetch('https://relay-task.internal/', {
        method: 'PUT',
        headers: {
          authorization: input.authorization,
          [relayTaskTokenHeader]: token,
          [relayResultBytesHeader]: String(relayTaskLimits.resultBytes),
          'content-type': 'application/json'
        },
        body: JSON.stringify({
          taskId,
          ownerId: userId,
          cost: input.cost,
          url: input.url,
          body: input.body,
          protocol: input.protocol,
          usage: input.usage
        })
      });
    }
    const forward = operations[operation](url, taskId);
    if (forward.write && !originAllowed(request, env)) reject(403, '仅允许同源操作。');
    const owner = env.MEDIA_PLATFORM_SSO ? (await member(request, env)).userId : undefined;
    return task.fetch(`https://relay-task.internal${forward.path}`, {
      method: forward.method,
      headers: {
        [relayTaskTokenHeader]: token,
        ...(owner ? { [relayTaskOwnerHeader]: owner } : {}),
        ...(forward.body ? { 'content-type': 'application/json' } : {})
      },
      ...(forward.body ? { body: forward.body } : {})
    });
  });
}
