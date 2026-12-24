import type { GenerationOperation } from '@aiao-media/api-contracts';
import { z } from 'zod';
import { configuredEnvironment } from './configured-environment.ts';
import { backend } from './product-http.ts';
import type { WorkerEnv } from './worker-env.ts';

/** 任务台账显示的能力和模型，取自平台目录里公开的标识与名称，不是供应商的型号。 */
export interface RelayTaskUsage {
  operation: GenerationOperation;
  modelId: string;
  modelLabel: string;
}
/** 预占只保存标识、摘要和用途，不保存提示词、令牌或模型凭据。升级前接的任务没有记过用途，为空。 */
export interface RelayCreditInput {
  taskId: string;
  ownerId: string;
  cost: number;
  fingerprint: string;
  tokenHash: string;
  usage: RelayTaskUsage | null;
}
/** 任务可以预占、释放或完成一次扣减。 */
export type RelayCreditState = 'reserved' | 'released' | 'charged';
/** 持久任务通过同一账本预占与结清积分。 */
export interface RelayCredits {
  reserve(input: RelayCreditInput): Promise<RelayCreditState>;
  complete(taskId: string): Promise<RelayCreditState>;
  release(input: RelayCreditInput): Promise<RelayCreditState>;
}
const receiptSchema = z.object({ state: z.enum(['reserved', 'released', 'charged']) });
type LedgerOperation = Parameters<NonNullable<WorkerEnv['MEDIA_SSO_SERVICE']>['relay']>[0];

/** 两种服务端运行时都访问产品 PostgreSQL 账本。 */
export class BackendRelayCredits implements RelayCredits {
  private readonly env: WorkerEnv;
  constructor(env: WorkerEnv) {
    this.env = env;
  }
  async reserve(input: RelayCreditInput) {
    return this.call('media_reserve_task', this.parameters(input));
  }
  async complete(taskId: string) {
    return this.call('media_settle_credits', { p_task: taskId, p_received: true });
  }
  async release(input: RelayCreditInput) {
    return this.call('media_abort_task', this.parameters(input));
  }
  private parameters(input: RelayCreditInput) {
    return {
      p_owner: input.ownerId,
      p_task: input.taskId,
      p_cost: input.cost,
      p_fingerprint: input.fingerprint,
      p_token_hash: input.tokenHash,
      p_operation: input.usage?.operation ?? null,
      p_model_id: input.usage?.modelId ?? null,
      p_model_label: input.usage?.modelLabel ?? null
    };
  }
  private async call(name: LedgerOperation, payload: object): Promise<RelayCreditState> {
    const env = await configuredEnvironment(this.env);
    const receipt =
      env.MEDIA_PLATFORM_SSO ?
        await env.MEDIA_SSO_SERVICE?.relay(name, payload)
      : await backend(env).call(`/rest/v1/rpc/${name}`, { method: 'POST', payload });
    return receiptSchema.parse(receipt).state;
  }
}
