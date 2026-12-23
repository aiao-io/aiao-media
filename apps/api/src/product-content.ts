import { validatePublishedTemplate } from '@aiao-media/api-contracts';
import type { BackendClient } from './product-http.ts';
import { backend, body, fields, reject, uuid } from './product-http.ts';
import type { WorkerEnv } from './worker-env.ts';

function validateTemplate(payload: unknown) {
  try {
    return validatePublishedTemplate(payload);
  } catch {
    return reject(400, '内容校验失败；未保存或发布。');
  }
}
/**
 * 旧版后台的模板保存、发布和撤下，带修订号和幂等标识。
 *
 * 供应商运行策略已经没有作用，但旧版后台还会请求它的地址：说明已停用，不当成地址写错。
 */
export async function manageContent(request: Request, client: BackendClient, actorId: string, path: string) {
  if (path.startsWith('content/provider-policy/'))
    reject(410, '供应商运行策略已停用，这次操作没有保存。模型和供应商请在「媒体平台」里调整。');
  const match = /^content\/template\/([a-z][a-z0-9-]{0,59})(?:\/(publish|withdraw))?$/.exec(path);
  if (!match) reject(404, '内容管理接口不存在。');
  const [, key, operation] = match;
  const action = operation ?? 'save';
  if (request.method !== (action === 'save' ? 'PUT' : 'POST')) reject(405, '内容操作方法无效。');
  const value = fields<{ revision: number; requestId: string; payload?: unknown }>(
    await body(request),
    action === 'save' ? ['revision', 'requestId', 'payload'] : ['revision', 'requestId']
  );
  if (!Number.isSafeInteger(value.revision) || value.revision < 0 || !uuid(value.requestId))
    reject(400, '内容版本无效。');
  let payload = null;
  if (action === 'save') payload = validateTemplate(value.payload);
  if (payload && payload.id !== key) reject(400, '模板标识不匹配。');
  if (action === 'publish') {
    const [draft] = await client.call<{ payload: unknown; revision: number }[]>(
      `/rest/v1/media_content_drafts?kind=eq.template&key=eq.${key}&select=payload,revision`
    );
    if (!draft || draft.revision !== value.revision) reject(409, '草稿版本已变化。');
    validateTemplate(draft.payload);
  }
  const result = await client.call('/rest/v1/rpc/media_admin_content', {
    method: 'POST',
    payload: {
      p_actor: actorId,
      p_kind: 'template',
      p_key: key,
      p_action: action,
      p_revision: value.revision,
      p_request_id: value.requestId,
      p_payload: payload
    }
  });
  return {
    content: result,
    state:
      action === 'publish' ? 'active'
      : action === 'withdraw' ? 'withdrawn'
      : 'draft'
  };
}
/**
 * 读取并校验已发布模板。
 *
 * 没有配置数据库地址或读取失败时一律回 503。回空目录的话，用户端会当成模板全部撤下，把浏览器里存着的那一份也覆盖掉。
 */
export async function publishedTemplates(env: WorkerEnv) {
  const client = backend(env);
  try {
    const rows = await client.call<{ payload: unknown; revision: number }[]>(
      '/rest/v1/media_public_content?kind=eq.template&select=payload,revision&order=key&limit=200',
      { privileged: false }
    );
    return {
      templates: rows.map(row => ({ template: validatePublishedTemplate(row.payload), revision: row.revision }))
    };
  } catch {
    return reject(503, '灵感目录暂时读不到，请稍后重试。');
  }
}
