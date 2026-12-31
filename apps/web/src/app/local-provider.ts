import type { ImageAspectRatio, ImageResponseProtocol } from '@aiao-media/api-contracts';
import {
  ImageFormatError,
  ImageResponseError,
  imageResponseSource,
  shapedImage,
  validateImageBlob
} from '@aiao-media/api-contracts';

export interface LocalProvider {
  id: string;
  name: string;
  baseUrl: string;
  model: string;
  mode: 'direct' | 'proxy';
  rememberKey: boolean;
}
export function publicProvider(value: unknown): LocalProvider {
  const p = value as LocalProvider | null;
  if (
    !p ||
    typeof p.id !== 'string' ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(p.id) ||
    typeof p.name !== 'string' ||
    !p.name.trim() ||
    p.name.length > 80 ||
    typeof p.model !== 'string' ||
    !/^[a-zA-Z0-9._:-]{1,128}$/.test(p.model) ||
    !['direct', 'proxy'].includes(p.mode) ||
    typeof p.rememberKey !== 'boolean'
  )
    throw new Error('供应商配置无效，请检查名称、模型和请求通道。');
  return {
    id: p.id,
    name: p.name.trim(),
    model: p.model,
    baseUrl: providerBase(p.baseUrl),
    mode: p.mode,
    rememberKey: p.rememberKey
  };
}
export function providerBase(value: string): string {
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    throw new Error('Base URL 需要使用有效的 HTTPS 地址。');
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash)
    throw new Error('Base URL 需要使用 HTTPS，且不能包含账号、查询参数或片段。');
  return url.href.replace(/\/+$/, '');
}
export class ProviderFailure extends Error {
  constructor(
    message: string,
    readonly rejected = false,
    /** 平台接口答复的 HTTP 状态。 */
    readonly status?: number
  ) {
    super(message);
  }
}
export async function bounded(response: Response, limit: number): Promise<Uint8Array<ArrayBuffer>> {
  if (!response.body) throw new ProviderFailure('供应商响应为空，请核对供应商记录。');
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > limit) throw new ProviderFailure('供应商响应过大，请核对供应商记录。');
      chunks.push(value);
    }
  } catch (e) {
    await reader.cancel().catch(() => undefined);
    throw e;
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  return bytes;
}
/** 按公开协议读取任务响应，在本机验证原图格式、尺寸和可解码性。 */
export async function responseImage(
  protocol: ImageResponseProtocol,
  json: Uint8Array<ArrayBuffer>,
  ratio: ImageAspectRatio,
  signal: AbortSignal
): Promise<Blob> {
  try {
    const source = imageResponseSource(protocol, json);
    const bytes = 'url' in source ? await linkedImage(source.url, signal) : source.bytes;
    const blob = new Blob([bytes], { type: shapedImage(bytes, ratio).mimeType });
    await validateImageBlob(blob);
    return blob;
  } catch (error) {
    if (error instanceof ImageResponseError) throw new ProviderFailure(error.message, error.rejected);
    if (error instanceof ImageFormatError) throw new ProviderFailure(error.message);
    throw error;
  }
}
/** 旧版服务端会把供应商给的链接原样交过来，由页面下载；现在的服务端已经换成图片本身。 */
async function linkedImage(url: string, signal: AbortSignal): Promise<Uint8Array<ArrayBuffer>> {
  // No Authorization header is ever forwarded to an image download host.
  const image = await fetch(new URL(url), {
    mode: 'cors',
    credentials: 'omit',
    redirect: 'error',
    cache: 'no-store',
    referrerPolicy: 'no-referrer',
    signal
  });
  if (!image.ok) throw new ProviderFailure('图片读取失败，请核对供应商结果。');
  return bounded(image, 16 * 1024 * 1024);
}
