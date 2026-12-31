import type { ImageAspectRatio, ImageResponseProtocol, RelayTaskView } from '@aiao-media/api-contracts';
import {
  isMiniMaxImageProvider,
  isRelayTaskToken,
  MediaAccessRefused,
  openRelayResult,
  relayResultKey,
  relayTaskTokenHeader
} from '@aiao-media/api-contracts';
import type { LocalMediaStore } from '../local-data';
import { LocalMediaError } from '../local-data/local-media-error';
import { apiEndpoint } from '../platform/local-backend';
import { bounded, ProviderFailure, responseImage } from './local-provider';
import type { ProductClient } from './product-client';

/** 设备私有令牌不进入任务、备份或同步；旧地址记录只用于恢复已有任务。 */
export type MediaRelayTicket = { token: string; accepted: boolean; kind: 'media' };
export type RelayTicket = { token: string; accepted: boolean } & (
  | { protocol: ImageResponseProtocol; baseUrl?: never; kind?: never }
  | { baseUrl: string; protocol?: never; kind?: never }
  | MediaRelayTicket
);
/** 接单只在当前页面持有平台会话，刷新续接只使用设备令牌。 */
export type RelayAuthorization = () => Promise<string>;
export interface RelayRun {
  authorize?: RelayAuthorization;
  /** 发请求用的 {@link ProductClient.send}。 */
  send: typeof fetch;
  id: string;
  ticket: RelayTicket;
  ratio: ImageAspectRatio;
  signal: AbortSignal;
  dispatch: {
    modelId: string;
    accessToken: string;
    prompt: string;
    size?: string;
    aspectRatio?: string;
    resolution?: string;
    quality?: string;
    complexity?: string;
    thinkingLevel?: string;
    referenceImage?: { mimeType: 'image/png' | 'image/jpeg'; data: string };
  } | null;
  accepted(): Promise<void>;
}
/** 结果仍可续接，不能将确认故障写成终态或删除服务端原图。 */
export class RelayContinuationFailure extends ProviderFailure {
  readonly resumable = true;
}
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const backoff = [1000, 2000, 4000, 8000, 15000];
/** 连不上时第几次重试前要等多久。 */
export const retryDelay = (attempt: number): number => backoff[Math.min(attempt, backoff.length - 1)];
const sealedLimit = 24 * 1024 * 1024 + 28;

/** 严格读取两种设备记录，不凭空修复损坏数据或重新发起生成。 */
export function relayTickets(payload: string | null): Record<string, RelayTicket> {
  const data: unknown = payload === null ? {} : JSON.parse(payload);
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('本机平台任务记录无效。');
  for (const [id, value] of Object.entries(data)) {
    const ticket =
      value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
    if (!ticket) throw new Error('本机平台任务记录无效。');
    const keys = Object.keys(ticket).sort().join();
    const validProtocol =
      keys === 'accepted,protocol,token' &&
      typeof ticket['protocol'] === 'string' &&
      ['openai', 'minimax', 'gemini'].includes(ticket['protocol']);
    const validLegacy =
      keys === 'accepted,baseUrl,token' &&
      typeof ticket['baseUrl'] === 'string' &&
      /^https:\/\//.test(ticket['baseUrl']);
    const validMedia = keys === 'accepted,kind,token' && ticket['kind'] === 'media';
    if (
      !uuid.test(id) ||
      !ticket ||
      !isRelayTaskToken(ticket['token']) ||
      typeof ticket['accepted'] !== 'boolean' ||
      !(validProtocol || validLegacy || validMedia)
    )
      throw new Error('本机平台任务记录无效。');
  }
  return data as Record<string, RelayTicket>;
}
export const relayOwnersKey = 'relay-owners-v1';
/** 独立部署的提交账号。那里只凭设备令牌就能接着取结果，和上面混在一起会变成要登录才能取；这份只用来判断结果没能确认的任务由谁核对。 */
export const relaySubmittersKey = 'relay-submitters-v1';
/** 任务是哪个账号提交的。单独存一份：令牌和任务的格式不能加字段，旧版本不读这份记录，备份、同步和用量上报也不含它。 */
export function relayOwners(payload: string | null): Record<string, string> {
  const data: unknown = payload === null ? {} : JSON.parse(payload);
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('本机平台任务记录无效。');
  if (Object.entries(data).some(([id, owner]) => !uuid.test(id) || !owner || typeof owner !== 'string'))
    throw new Error('本机平台任务记录无效。');
  return data as Record<string, string>;
}
/** 记下新任务的账号，和任务、令牌在同一次写入里保存；已经没有令牌的任务顺便去掉。 */
export function relayOwnerChange(
  saved: { payload: string; revision: number } | null,
  tickets: Record<string, RelayTicket>,
  id: string,
  owner: string,
  key = relayOwnersKey
) {
  const kept = Object.entries(relayOwners(saved?.payload ?? null)).filter(([known]) => known in tickets);
  return {
    key,
    payload: JSON.stringify({ ...Object.fromEntries(kept), [id]: owner }),
    revision: saved?.revision ?? null
  };
}
export const foreignTaskMessage = '这个任务由另一个账号提交，请用原账号登录后继续。';
/** 现在能不能继续这个任务。`required` 是联合部署，请求都要带账号；`account` 是已经核对完的当前账号。 */
export function relayAccess(
  owner: string | undefined,
  required: boolean,
  account: string | null
): 'ready' | 'waiting' | 'foreign' {
  if (!owner && !required) return 'ready';
  if (!account) return 'waiting';
  return !owner || owner === account ? 'ready' : 'foreign';
}
/** 每次请求重新取授权；中途换了账号就停下，不拿新账号的令牌去碰别人的任务。 */
export const relayAuthorization =
  (client: Pick<ProductClient, 'authorization'>, owner?: string): RelayAuthorization =>
  async () => {
    const { userId, session } = await client.authorization();
    if (owner && owner !== userId) throw new RelayContinuationFailure(foreignTaskMessage);
    return session.access_token;
  };
function pause(ms: number, signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    const abort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', abort);
      resolve();
    }, ms);
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) abort();
  });
}
async function settled(send: () => Promise<Response>, signal: AbortSignal): Promise<Response> {
  for (let attempt = 0; ; attempt++) {
    signal.throwIfAborted();
    const response = await send().catch((error: unknown) => {
      if (signal.aborted || error instanceof RelayContinuationFailure) throw error;
      return null;
    });
    if (response && (response.status < 500 || response.status === 503)) return response;
    await response?.body?.cancel();
    await pause(retryDelay(attempt), signal);
  }
}
function unlessAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
    if (signal.aborted) abort();
  });
}
/** 只有明确被拒绝才停下等重新登录；断网、超时和还在核对会话的照常抛出，由 settled 按原来的间隔重试。 */
async function bearer(authorize: RelayAuthorization, signal: AbortSignal): Promise<string> {
  try {
    return `Bearer ${await unlessAborted(authorize(), signal)}`;
  } catch (error) {
    throw error instanceof MediaAccessRefused ? reauthenticate() : error;
  }
}
async function send(
  { id, ticket, signal, send: request }: Pick<RelayRun, 'id' | 'ticket' | 'signal' | 'send'>,
  path: string,
  init: { method?: string; headers?: Record<string, string>; body?: string } = {},
  authorize?: RelayAuthorization
) {
  const authorization: Record<string, string> = authorize ? { authorization: await bearer(authorize, signal) } : {};
  return request(apiEndpoint(`/api/relay/tasks/${id}${path}`), {
    cache: 'no-store',
    credentials: 'omit',
    redirect: 'error',
    referrerPolicy: 'no-referrer',
    signal,
    ...init,
    headers: { [relayTaskTokenHeader]: ticket.token, ...init.headers, ...authorization }
  });
}
const accessRevoked = (status: number, authorize?: RelayAuthorization) => !!authorize && [401, 403].includes(status);
const reauthenticate = () => new RelayContinuationFailure('请重新登录并恢复媒体权限后继续原任务。');
const uncertain = (message: string, status?: number) =>
  new ProviderFailure(`${message}请核对平台任务，系统不会自动重发。`, false, status);
const platformFailure = (status: number) =>
  new ProviderFailure(
    status === 401 ? '平台账号会话已失效，请重新登录；本次未扣积分。'
    : status === 402 ? '可用积分不足，请查看当前余额；本次未调用模型。'
    : status === 403 ? '账号、模型或画幅已停用，请联系平台管理员；本次未扣积分。'
    : status === 503 ? '平台生图服务尚未就绪，请稍后重试；本次未扣积分。'
    : `平台拒绝本次接单（HTTP ${status}），请核对参数；本次未扣积分。`,
    true
  );
async function taskView(response: Response): Promise<RelayTaskView> {
  try {
    const value: RelayTaskView = await response.json();
    if (
      !value ||
      !['dispatched', 'received', 'rejected', 'needs_review'].includes(value.status) ||
      !(value.upstreamStatus === null || Number.isInteger(value.upstreamStatus)) ||
      typeof value.updatedAt !== 'string' ||
      (value.providerRequestId !== undefined && !/^[a-zA-Z0-9_-]{1,128}$/.test(value.providerRequestId))
    )
      throw new Error();
    return value;
  } catch {
    throw new RelayContinuationFailure('平台任务回执暂不可读，请刷新继续原任务；系统不会重复生成。');
  }
}
async function accept(run: RelayRun, dispatch: NonNullable<RelayRun['dispatch']>): Promise<RelayTaskView> {
  const dimensions =
    dispatch.size ?
      { size: dispatch.size }
    : {
        aspectRatio: dispatch.aspectRatio ?? { square: '1:1', landscape: '3:2', portrait: '2:3' }[run.ratio]
      };
  let unconfirmed = false;
  const response = await settled(async () => {
    try {
      const receipt = await send(run, '', {
        method: 'PUT',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${dispatch.accessToken}` },
        body: JSON.stringify({
          model: dispatch.modelId,
          prompt: dispatch.prompt,
          n: 1,
          ...dimensions,
          ...(dispatch.resolution ? { resolution: dispatch.resolution } : {}),
          ...(dispatch.quality ? { quality: dispatch.quality } : {}),
          ...(dispatch.complexity ? { complexity: dispatch.complexity } : {}),
          ...(dispatch.thinkingLevel ? { thinkingLevel: dispatch.thinkingLevel } : {}),
          ...(dispatch.referenceImage ? { referenceImage: dispatch.referenceImage } : {})
        })
      });
      if (receipt.status >= 500 && receipt.status !== 503) unconfirmed = true;
      return receipt;
    } catch (error) {
      unconfirmed = true;
      throw error;
    }
  }, run.signal);
  if (response.ok) return taskView(response);
  await response.body?.cancel();
  if (unconfirmed) {
    const previous = await abandon(run);
    if (previous) return previous;
  }
  throw platformFailure(response.status);
}
async function abandon(run: RelayRun): Promise<RelayTaskView | null> {
  const response = await settled(() => send(run, '/abandon', { method: 'POST' }, run.authorize), run.signal);
  if (response.ok) return taskView(response);
  await response.body?.cancel();
  if (response.status === 404) return null;
  throw new RelayContinuationFailure(`平台暂时无法确认接单状态（HTTP ${response.status}）。请刷新继续原任务。`);
}
async function outcome(run: RelayRun): Promise<RelayTaskView> {
  for (;;) {
    const response = await settled(() => send(run, '?wait=25', {}, run.authorize), run.signal);
    if (!response.ok) {
      await response.body?.cancel();
      if (accessRevoked(response.status, run.authorize)) throw reauthenticate();
      if (response.status === 503) throw new RelayContinuationFailure('平台任务暂不可读，请刷新继续原任务。');
      throw uncertain(`平台任务已过期或不可读（HTTP ${response.status}）。`);
    }
    const view = await taskView(response);
    if (view.status !== 'dispatched') return view;
  }
}
/** 取回结果的全部字节并解密。取走就已经扣费，传到一半断了要接着重取，不能当成坏文件放弃。 */
async function openedResult(
  run: Pick<RelayRun, 'id' | 'ticket' | 'signal' | 'send' | 'authorize'>,
  limit: number,
  refused: (status: number) => Error
): Promise<Uint8Array<ArrayBuffer>> {
  for (let attempt = 0; ; attempt++) {
    const response = await settled(() => send(run, '/result', {}, run.authorize), run.signal);
    if (!response.ok) {
      await response.body?.cancel();
      throw accessRevoked(response.status, run.authorize) ? reauthenticate() : refused(response.status);
    }
    let sealed: Uint8Array<ArrayBuffer>;
    try {
      sealed = await bounded(response, limit);
    } catch (error) {
      if (run.signal.aborted || error instanceof ProviderFailure) throw error;
      await pause(retryDelay(attempt), run.signal);
      continue;
    }
    return openRelayResult(await relayResultKey(run.ticket.token, run.id, 'decrypt'), sealed);
  }
}
const result = (run: RelayRun) =>
  openedResult(run, sealedLimit, status =>
    status === 503 ?
      new RelayContinuationFailure('图片暂不可读取，请刷新继续原任务。')
    : uncertain(`暂存结果已过期或不可读（HTTP ${status}）。`)
  );
/** 向平台确认或放弃。返回放弃有没有退回预占：结果一取走就扣费，放弃会被拒绝，只有旧版服务端还会退。 */
async function settlement(run: RelayRun, action: 'confirm' | 'discard'): Promise<boolean> {
  const response = await settled(() => send(run, `/${action}`, { method: 'POST' }, run.authorize), run.signal);
  await response.body?.cancel();
  if (response.ok || (action === 'discard' && response.status === 404)) return true;
  if (action === 'discard' && response.status === 409) return false;
  if (accessRevoked(response.status, run.authorize)) throw reauthenticate();
  if (response.status === 503)
    throw new RelayContinuationFailure('平台结算暂不可确认，原图与任务保留；请刷新续接，系统不会重复扣费。');
  throw uncertain(`平台结算尚未确认（HTTP ${response.status}）。`);
}
/** 只恢复原任务；取回图片时平台就扣费，在本机通过验证并确认以后，才进入本机保存流程。 */
export async function runRelayTask(run: RelayRun): Promise<Blob> {
  if (!run.ticket.accepted) {
    const receipt = run.dispatch ? await accept(run, run.dispatch) : await abandon(run);
    if (!receipt) throw new ProviderFailure('请求尚未接单，原标识已封存；本次未扣积分，可以重新生成。', true);
    await run.accepted();
  }
  const view = await outcome(run);
  if (view.status === 'rejected') throw new ProviderFailure('平台模型拒绝本次任务，预占积分将释放。', true);
  if (view.status === 'needs_review') throw uncertain('平台没有拿到确定结果，本次不扣积分。');
  let blob: Blob;
  try {
    if (run.ticket.kind === 'media') throw new ProviderFailure('图片任务令牌类型无效。');
    const protocol: ImageResponseProtocol =
      'protocol' in run.ticket && run.ticket.protocol ? run.ticket.protocol
      : 'baseUrl' in run.ticket && isMiniMaxImageProvider(run.ticket.baseUrl) ? 'minimax'
      : 'openai';
    blob = await responseImage(protocol, await result(run), run.ratio, run.signal);
  } catch (error) {
    if (run.signal.aborted || error instanceof RelayContinuationFailure) throw error;
    throw uncertain(
      (await settlement(run, 'discard')) ? '返回图片无法通过本机验证，已释放预占积分。' : (
        '图片已取回并扣了积分，但在本机打不开；积分问题请联系平台管理员。'
      )
    );
  }
  await settlement(run, 'confirm');
  return blob;
}
/** 改本机记着的设备令牌。创作页和媒体页会同时来清：写冲突时照最新的再改一次，已经是要的样子就不写。 */
export async function changeRelayTickets(
  store: Pick<LocalMediaStore, 'preference' | 'savePreference'>,
  update: (tickets: Record<string, RelayTicket>) => Record<string, RelayTicket>
): Promise<void> {
  for (;;) {
    const row = await store.preference('relay-tasks-v1');
    const current = relayTickets(row?.payload ?? null);
    const next = update(current);
    if (JSON.stringify(next) === JSON.stringify(current)) return;
    try {
      await store.savePreference('relay-tasks-v1', JSON.stringify(next), row?.revision ?? null);
      return;
    } catch (error) {
      if (!(error instanceof LocalMediaError && error.code === 'conflict')) throw error;
    }
  }
}
/** 服务端删除成功或已不存在后，才允许移除设备令牌。返回平台上原来有没有这个任务。 */
export async function deleteRelayTask(
  id: string,
  ticket: RelayTicket,
  signal: AbortSignal,
  request: typeof fetch,
  authorize?: RelayAuthorization
): Promise<boolean> {
  const run = { id, ticket, signal, send: request };
  const response = await settled(() => send(run, '', { method: 'DELETE' }, authorize), signal);
  await response.body?.cancel();
  if (!response.ok && response.status !== 404)
    throw new Error(`Relay task removal failed with HTTP ${response.status}`);
  return response.ok;
}

import {
  validateAudioResultMetadata,
  validateTranscriptResult,
  validateVideoResultMetadata,
  type AsrJobRequest,
  type AudioJobRequest,
  type AudioResultMetadata,
  type MusicJobRequest,
  type TranscriptResult,
  type VideoJobRequest,
  type VideoResultMetadata
} from '@aiao-media/api-contracts';

export type MediaRelayRequest = AudioJobRequest | AsrJobRequest | MusicJobRequest | VideoJobRequest;
export interface MediaRelayRun {
  authorize?: RelayAuthorization;
  /** 发请求用的 {@link ProductClient.send}。 */
  send: typeof fetch;
  id: string;
  ticket: MediaRelayTicket;
  request: MediaRelayRequest | null;
  accessToken?: string;
  signal: AbortSignal;
  accepted(): Promise<void>;
}
interface MediaRelaySettlement {
  confirm(): Promise<void>;
  discard(): Promise<void>;
}
type MediaRelayPayload = { providerRequestId?: string } & (
  | { kind: 'audio'; blob: Blob; manifest: AudioResultMetadata }
  | { kind: 'video'; blob: Blob; manifest: VideoResultMetadata }
  | { kind: 'transcript'; blob: Blob; manifest: TranscriptResult }
);
export type MediaRelayResult = MediaRelayPayload & MediaRelaySettlement;
const mediaSealedLimit = 64 * 1024 * 1024 + 28;
async function acceptMedia(run: MediaRelayRun): Promise<RelayTaskView> {
  if (!run.request || !run.accessToken) throw new ProviderFailure('媒体任务缺少当前账号会话，本次未发送请求。', true);
  let unconfirmed = false;
  const response = await settled(async () => {
    try {
      const receipt = await send(run, '', {
        method: 'PUT',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${run.accessToken}` },
        body: JSON.stringify(run.request)
      });
      if (receipt.status >= 500 && receipt.status !== 503) unconfirmed = true;
      return receipt;
    } catch (error) {
      unconfirmed = true;
      throw error;
    }
  }, run.signal);
  if (response.ok) return taskView(response);
  await response.body?.cancel();
  if (unconfirmed) {
    const previous = await abandonMedia(run);
    if (previous) return previous;
  }
  throw platformFailure(response.status);
}
async function abandonMedia(run: MediaRelayRun): Promise<RelayTaskView | null> {
  const response = await settled(() => send(run, '/abandon', { method: 'POST' }, run.authorize), run.signal);
  if (response.ok) return taskView(response);
  await response.body?.cancel();
  if (response.status === 404) return null;
  throw new RelayContinuationFailure(`平台暂时无法确认媒体任务接单状态（HTTP ${response.status}）。请刷新继续原任务。`);
}
async function mediaOutcome(run: MediaRelayRun): Promise<RelayTaskView> {
  for (;;) {
    const response = await settled(() => send(run, '?wait=25', {}, run.authorize), run.signal);
    if (!response.ok) {
      await response.body?.cancel();
      if (accessRevoked(response.status, run.authorize)) throw reauthenticate();
      if (response.status === 503) throw new RelayContinuationFailure('平台媒体任务暂不可读，请刷新继续原任务。');
      throw uncertain(`平台媒体任务已过期或不可读（HTTP ${response.status}）。`);
    }
    const view = await taskView(response);
    if (view.status !== 'dispatched') return view;
  }
}
const mediaResult = (run: MediaRelayRun) =>
  openedResult(run, mediaSealedLimit, status =>
    status === 503 ?
      new RelayContinuationFailure('媒体结果暂不可读取，请刷新继续原任务。')
    : uncertain(`暂存媒体结果已过期或不可读（HTTP ${status}）。`)
  );
async function mediaSettlement(run: MediaRelayRun, action: 'confirm' | 'discard'): Promise<boolean> {
  const response = await settled(() => send(run, `/${action}`, { method: 'POST' }, run.authorize), run.signal);
  await response.body?.cancel();
  if (response.ok || (action === 'discard' && response.status === 404)) return true;
  if (action === 'discard' && response.status === 409) return false;
  if (accessRevoked(response.status, run.authorize)) throw reauthenticate();
  if (response.status === 503)
    throw new RelayContinuationFailure('平台媒体结算暂不可确认，结果与任务保留；请刷新续接，系统不会重复扣费。');
  throw uncertain(`平台媒体结算尚未确认（HTTP ${response.status}）。`, response.status);
}
/** 恢复或提交一项媒体任务。取回结果时平台就扣费，在本机存好以后再确认。 */
export async function runMediaRelayTask(run: MediaRelayRun): Promise<MediaRelayResult> {
  if (!run.ticket.accepted) {
    const receipt = run.request ? await acceptMedia(run) : await abandonMedia(run);
    if (!receipt) throw new ProviderFailure('请求尚未接单，原标识已封存；本次未扣积分，可以重新生成。', true);
    await run.accepted();
  }
  const view = await mediaOutcome(run);
  if (view.status === 'rejected') throw new ProviderFailure('平台拒绝本次媒体任务，预占积分将释放。', true);
  if (view.status === 'needs_review') throw uncertain('平台没有拿到确定媒体结果，本次不扣积分。');
  const opened = await mediaResult(run);
  try {
    if (!view.operation || !view.resultMimeType || view.result === undefined) throw new Error('missing manifest');
    let result: MediaRelayPayload;
    if (view.operation === 'speech-to-text') {
      const manifest = validateTranscriptResult(JSON.parse(new TextDecoder().decode(opened)));
      result = { kind: 'transcript', blob: new Blob([opened], { type: 'application/json' }), manifest };
    } else if (view.operation === 'text-to-video') {
      const manifest = validateVideoResultMetadata(view.result);
      result = { kind: 'video', blob: new Blob([opened], { type: manifest.mediaType }), manifest };
    } else {
      const manifest = validateAudioResultMetadata(view.result);
      result = { kind: 'audio', blob: new Blob([opened], { type: manifest.mediaType }), manifest };
    }
    let settlement: 'pending' | 'confirmed' | 'discarded' = 'pending';
    return {
      ...result,
      ...(view.providerRequestId ? { providerRequestId: view.providerRequestId } : {}),
      confirm: async () => {
        if (settlement === 'pending') {
          await mediaSettlement(run, 'confirm');
          settlement = 'confirmed';
        }
      },
      discard: async () => {
        if (settlement === 'pending') {
          await mediaSettlement(run, 'discard');
          settlement = 'discarded';
        }
      }
    };
  } catch (error) {
    if (run.signal.aborted || error instanceof RelayContinuationFailure) throw error;
    throw uncertain(
      (await mediaSettlement(run, 'discard')) ? '返回媒体无法通过本机验证，已释放预占积分。' : (
        '媒体已取回并扣了积分，但在本机打不开；积分问题请联系平台管理员。'
      )
    );
  }
}
