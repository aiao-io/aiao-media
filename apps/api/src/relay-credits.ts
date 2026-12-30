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
  /** 图片已经生成好：让出账号的名额，不动积分。 */
  finish(taskId: string): Promise<RelayCreditState>;
  complete(taskId: string): Promise<RelayCreditState>;
  release(input: RelayCreditInput): Promise<RelayCreditState>;
}
const receiptSchema = z.object({ state: z.enum(['reserved', 'released', 'charged']) });
const limitsSchema = z.object({ imageLimit: z.number().int().min(1).max(10) });
type LedgerOperation = Parameters<NonNullable<WorkerEnv['MEDIA_SSO_SERVICE']>['relay']>[0];

async function callLedger(source: WorkerEnv, name: LedgerOperation, payload: object): Promise<unknown> {
  const env = await configuredEnvironment(source);
  return env.MEDIA_PLATFORM_SSO ?
      env.MEDIA_SSO_SERVICE?.relay(name, payload)
    : backend(env).call(`/rest/v1/rpc/${name}`, { method: 'POST', payload });
}

/** 每个账号最多同时生成几张图片。 */
export const concurrentImages = async (env: WorkerEnv) =>
  limitsSchema.parse(await callLedger(env, 'media_generation_limits', {})).imageLimit;

/** 两种服务端运行时都访问产品 PostgreSQL 账本。 */
export class BackendRelayCredits implements RelayCredits {
  private readonly env: WorkerEnv;
  constructor(env: WorkerEnv) {
    this.env = env;
  }
  async reserve(input: RelayCreditInput) {
    return this.call('media_reserve_generation', this.parameters(input));
  }
  async finish(taskId: string) {
    return this.call('media_finish_generation', { p_task: taskId });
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
    return receiptSchema.parse(await callLedger(this.env, name, payload)).state;
  }
}
