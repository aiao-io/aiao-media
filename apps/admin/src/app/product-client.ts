import type { CreditEntry } from '@aiao-media/api-contracts';
import {
  normalizeDisplayName,
  parseAccountIdentity,
  parseAdminProfile,
  type AdminAccountIdentity,
  type AdminProfile
} from './admin-profile';
import type { CapabilityCommand } from './platforms/admin-capability-editor';
import {
  InvalidReceipt,
  parseAccountState,
  parseCreditEntry,
  parseCredits,
  parseOperations,
  parseTasks,
  parseUsage,
  parseUsers,
  type ConsoleAccountChange,
  type ConsoleCreditChange,
  type ConsoleCredits,
  type ConsoleOperationQuery,
  type ConsoleOperations,
  type ConsolePage,
  type ConsolePageRequest,
  type ConsoleTask,
  type ConsoleTaskQuery,
  type ConsoleUsage,
  type ConsoleUser,
  type ConsoleUserQuery
} from './product-client-console';

export interface ProductAuthorization {
  config: { url: string; anonKey: string; mode?: 'platform-sso' };
  session: { access_token: string };
  userId: string;
}

export type ProductAuthorizer = () => Promise<ProductAuthorization>;

/** 携带 HTTP 状态的公开错误，允许界面区分撤权与可安全重试的失败。 */
export class ProductRequestError extends Error {
  readonly status: number;
  /** 数据库或 PostgREST 的错误码，只供代码区分原因，不显示给用户。 */
  readonly code: string | null;
  constructor(status: number, message: string, code: string | null = null) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

/** 整份替换的平台配置。留空（null）的那一份保持不变。 */
export interface PlatformCatalogs {
  readonly models: readonly unknown[] | null;
  readonly capabilities: readonly unknown[] | null;
}

/** 只携带经验证的当前会话，产品数据与管理调用使用各自固定入口。 */
export class ProductClient {
  constructor(private readonly authorize: ProductAuthorizer) {}

  authorization(): Promise<ProductAuthorization> {
    return this.authorize();
  }

  /** 普通产品资料使用当前 JWT 调用受保护 RPC。 */
  async adminProfile(): Promise<AdminProfile> {
    const access = await this.authorize();
    return parseAdminProfile(await this.rpc(access, 'media_admin_profile', {}), access.userId);
  }

  /** 修改自己的名称，版本和请求标识由数据库原子校验。 */
  async saveAdminProfile(name: string, revision: number, requestId: string): Promise<AdminProfile> {
    const displayName = normalizeDisplayName(name);
    const access = await this.authorize();
    const value = await this.rpc(access, 'media_admin_update_profile', {
      p_display_name: displayName,
      p_expected_revision: revision,
      p_request_id: requestId
    });
    const confirmed = parseAdminProfile(value, access.userId);
    if (confirmed.displayName !== displayName || confirmed.revision !== revision + 1)
      throw new Error('账户资料保存回执不匹配。');
    return confirmed;
  }

  /** 注册和登录时间在账号服务的私有表里，由数据库函数只返回本人的几个字段。 */
  async adminAccountIdentity(): Promise<AdminAccountIdentity> {
    const access = await this.authorize();
    return parseAccountIdentity(await this.rpc(access, `${consoleFunctions(access)}_account`, {}), access.userId);
  }

  consoleUsers(query: ConsoleUserQuery, page: ConsolePageRequest): Promise<ConsolePage<ConsoleUser>> {
    return this.console(
      'users',
      { p_query: query.search.trim(), ...pageParams(page), p_status: query.status || null },
      parseUsers,
      page.signal
    );
  }

  consoleCredits(target: string, page: ConsolePageRequest): Promise<ConsoleCredits> {
    return this.console('credit_read', { p_target: target, ...pageParams(page) }, parseCredits, page.signal);
  }

  /** 同一次调整重试时沿用请求标识，数据库据此返回原来的结果，不会重复入账。 */
  consoleAdjustCredits(actor: string, target: string, change: ConsoleCreditChange): Promise<CreditEntry> {
    return this.console(
      'credit_adjust',
      { p_target: target, p_delta: change.delta, p_reason: change.reason, p_request_id: change.requestId },
      value => parseCreditEntry(isRecordValue(value) ? value['entry'] : null),
      undefined,
      actor
    );
  }

  consoleSetAccount(
    actor: string,
    target: string,
    change: ConsoleAccountChange
  ): Promise<{ disabled: boolean; revision: number }> {
    return this.console(
      'set_account',
      {
        p_target: target,
        p_disabled: change.disabled,
        p_revision: change.revision,
        p_request_id: change.requestId,
        p_reason: change.reason
      },
      parseAccountState,
      undefined,
      actor
    ).catch((error: unknown) => {
      // 这里的检查约束只用来保护管理员和操作者自己，不是版本冲突，重试也没用。
      if (error instanceof ProductRequestError && error.code === '23514')
        throw new ProductRequestError(
          400,
          '不能停用管理员账号，也不能停用自己。请先撤掉对方的管理员角色。',
          error.code
        );
      throw error;
    });
  }

  consoleOperations(query: ConsoleOperationQuery, page: ConsolePageRequest): Promise<ConsoleOperations> {
    return this.console(
      'audit',
      {
        ...pageParams(page),
        p_action: query.action || null,
        p_query: query.search.trim(),
        p_from: query.from,
        p_to: query.to
      },
      parseOperations,
      page.signal
    );
  }

  consoleTasks(query: ConsoleTaskQuery, page: ConsolePageRequest): Promise<ConsolePage<ConsoleTask>> {
    return this.console('tasks', { ...taskParams(query), ...pageParams(page) }, parseTasks, page.signal);
  }

  /** 按天归组要知道浏览器所在的时区，数据库自己的时区是 UTC。 */
  consoleUsage(query: ConsoleTaskQuery, timezone: string, signal?: AbortSignal): Promise<ConsoleUsage> {
    return this.console('usage', { ...taskParams(query), p_timezone: timezone }, parseUsage, signal);
  }

  /** 测试账本只走本机同源入口，避免转发到桌面配置的远端 API。 */
  async billing(identity: string, path: 'admin' | 'admin/price' | 'admin/refund', payload?: unknown): Promise<unknown> {
    const access = await this.authorize();
    if (access.userId !== identity) throw new Error('当前账号已切换，请重新确认。');
    return this.request(`/api/platform/${path}`, {
      method: payload === undefined ? 'GET' : 'POST',
      headers: { authorization: `Bearer ${access.session.access_token}`, 'content-type': 'application/json' },
      ...(payload === undefined ? {} : { body: JSON.stringify(payload) })
    });
  }

  async platformConfiguration(): Promise<unknown> {
    return this.rpc(await this.authorize(), 'media_admin_platform_configuration_self_read', {});
  }

  /** 新增、修改或删除一条能力。重试时沿用请求标识，数据库据此返回原来的结果。 */
  async savePlatformCapability(revision: number, requestId: string, change: CapabilityCommand): Promise<unknown> {
    return this.rpc(await this.authorize(), 'media_admin_platform_configuration_self_write', {
      p_revision: revision,
      p_request_id: requestId,
      p_change: change
    });
  }

  async savePlatformCatalog(revision: number, requestId: string, catalogs: PlatformCatalogs): Promise<unknown> {
    return this.rpc(await this.authorize(), 'media_admin_platform_configuration_self_write', {
      p_revision: revision,
      p_request_id: requestId,
      p_models: catalogs.models,
      p_capabilities: catalogs.capabilities
    });
  }

  /**
   * 运营页面的数据库函数。
   *
   * @param actor 写入时传入确认那一刻的账号，换了账号就不再发出。
   */
  private async console<T>(
    action: string,
    params: object,
    parse: (value: unknown) => T,
    signal?: AbortSignal,
    actor?: string
  ): Promise<T> {
    const access = await this.authorize();
    if (actor !== undefined && access.userId !== actor) throw new Error('当前账号已切换，请重新确认。');
    if (isJoint(access) && (action === 'tasks' || action === 'usage'))
      throw new ProductRequestError(501, '联合部署暂不提供。', JOINT_DEPLOYMENT);
    const value = await this.rpc(access, `${consoleFunctions(access)}_${action}`, params, signal);
    try {
      return parse(value);
    } catch (error) {
      if (!(error instanceof InvalidReceipt)) throw error;
      throw new ProductRequestError(502, '服务返回的数据不完整，请重试。', 'INVALID_RECEIPT');
    }
  }

  private rpc(access: ProductAuthorization, name: string, params: object, signal?: AbortSignal): Promise<unknown> {
    return this.request(`${access.config.url}/rest/v1/rpc/${name}`, {
      signal,
      method: 'POST',
      headers: {
        apikey: access.config.anonKey,
        authorization: `Bearer ${access.session.access_token}`,
        'content-type': 'application/json'
      },
      body: JSON.stringify(params)
    });
  }

  private async request(url: string, options: RequestInit): Promise<unknown> {
    const timeout = AbortSignal.timeout(15000);
    const result = await fetch(url, {
      ...options,
      cache: 'no-store',
      credentials: 'omit',
      redirect: 'error',
      referrerPolicy: 'no-referrer',
      signal: options.signal ? AbortSignal.any([options.signal, timeout]) : timeout
    }).catch(unreachable);
    if (!result.ok) {
      // PostgREST 把 40001 等冲突映射成 5xx；按数据库错误码归为版本冲突，与 Worker 的 product-http 同一口径。
      const code = await errorCode(result);
      if (code === MISSING_FUNCTION)
        throw new ProductRequestError(result.status, '数据库版本低于当前后台，请先升级数据库。');
      const status = CONFLICT_CODES.has(code) ? 409 : result.status;
      throw new ProductRequestError(status, this.errorMessage(status), code);
    }
    const body = await result.text().catch(unreachable);
    return body ? (JSON.parse(body) as unknown) : null;
  }

  private errorMessage(status: number): string {
    return (
      status === 401 || status === 403 ? '账号或权限已失效，远程操作已暂停。'
      : status === 404 ? '要操作的对象不存在，可能已被删除。'
      : status === 402 ? '可用积分不足，请查看当前余额。'
      : status === 409 ? '数据版本已变化，请重试。'
      : status === 405 ? '当前操作不被支持。'
      : status === 400 ? '请求被拒绝：内容无效，或当前状态不允许该操作。'
      : '产品服务暂不可用，原数据保留。'
    );
  }
}

/** 联合部署没有任务与用量的数据，页面据此显示说明而不是报错。 */
export const JOINT_DEPLOYMENT = 'JOINT_DEPLOYMENT';

const isJoint = (access: ProductAuthorization) => access.config.mode === 'platform-sso';
/** 联合部署与其他应用共用账号库，用只限本组织的另一组函数。 */
const consoleFunctions = (access: ProductAuthorization) => (isJoint(access) ? 'media_sso_admin' : 'media_console');

const pageParams = ({ page, limit }: ConsolePageRequest) => ({ p_page: page, p_limit: limit });
const taskParams = (query: ConsoleTaskQuery) => ({
  p_from: query.from,
  p_to: query.to,
  p_operation: query.operation || null,
  p_model: query.model || null,
  p_state: query.state || null,
  p_query: query.search.trim()
});

/** 请求没有得到回应。状态记为 0：写入可能已经生效，调用方不能当成失败。 */
function unreachable(error: unknown): never {
  const name = isRecordValue(error) ? error['name'] : undefined;
  if (name === 'AbortError') throw error;
  throw new ProductRequestError(
    0,
    name === 'TimeoutError' ? '服务没有及时响应，请重试。' : '连接不上服务，请检查网络后重试。'
  );
}

/** PostgREST 找不到要调用的函数：后台已经更新，数据库还停在旧版本。 */
const MISSING_FUNCTION = 'PGRST202';

/** 数据库返回的版本冲突类错误码：序列化冲突、唯一约束、检查约束与自定义 409。 */
const CONFLICT_CODES: ReadonlySet<string | null> = new Set(['40001', '23505', '23514', 'PT409']);

/** 读取 PostgREST 错误体里的 SQLSTATE；非 JSON 或缺字段时没有错误码。 */
async function errorCode(response: Response): Promise<string | null> {
  const text = await response.text().catch(unreachable);
  try {
    const body = JSON.parse(text) as unknown;
    return isRecordValue(body) && typeof body['code'] === 'string' ? body['code'] : null;
  } catch {
    return null;
  }
}

function isRecordValue(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}
